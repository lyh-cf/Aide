import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openMaterials } from '../apps/server/src/modules/materials/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'
import { openResources } from '../apps/server/src/modules/resources/index.js'
import { openResearch } from '../apps/server/src/modules/research/index.js'
import { openHistory, sessionSearch } from '../apps/server/src/modules/history/index.js'
import {
  estimateTextTokens,
  extractExactAnchors,
  openChat,
  parseCheckpointSections,
  PROMPT_CACHE_TTL_MS,
} from '../apps/server/src/modules/chat/index.js'

type Step =
  | { tool: string; args: Record<string, unknown> }
  | {
      answer: (results: string[], messages: { role: string; content: unknown }[]) => string
      usage?: {
        prompt_tokens: number
        completion_tokens: number
        total_tokens?: number
        prompt_tokens_details?: { cached_tokens?: number }
      }
    }

type CapturedStreamRequest = {
  rawTools: unknown[]
  tools: string[]
  messages: { role: string; content: unknown }[]
}

async function createCompactionFixture(options: {
  compactionBudget?: number
  compactionTailTokens?: number
  script: (question: string, results: string[], messages: { role: string; content: unknown }[]) => Step
  compactionLlmSummary?: (prompt: string) => string | null
}) {
  const requests: CapturedStreamRequest[] = []
  let compactionCalls = 0

  const server = createServer(async (req, res) => {
    req.setEncoding('utf8')
    let raw = ''
    for await (const chunk of req) raw += chunk
    const input = JSON.parse(raw)

    if (!input.stream) {
      const sys = String(input.messages?.[0]?.content ?? '')
      const userPrompt = String(input.messages?.[1]?.content ?? '')
      if (sys.includes('检查点压缩器')) {
        compactionCalls++
        const custom = options.compactionLlmSummary?.(userPrompt) ?? null
        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: custom ?? 'OK' } }],
          }),
        )
        return
      }
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      return
    }

    requests.push({
      rawTools: input.tools ?? [],
      tools: (input.tools ?? []).map((t: { function: { name: string } }) => t.function.name),
      messages: input.messages,
    })

    const lastUserIndex = input.messages.map((m: { role: string }) => m.role).lastIndexOf('user')
    const question = String(lastUserIndex >= 0 ? input.messages[lastUserIndex]?.content ?? '' : '')
    const toolResults =
      lastUserIndex >= 0
        ? input.messages
            .slice(lastUserIndex)
            .filter((m: { role: string }) => m.role === 'tool')
            .map((m: { content: string }) => String(m.content))
        : []

    const step = options.script(question, toolResults, input.messages)
    res.writeHead(200, { 'content-type': 'text/event-stream' })

    if ('tool' in step) {
      const chunk = {
        id: `cmpl-${requests.length}`,
        object: 'chat.completion.chunk',
        created: 1,
        model: 'sample',
        choices: [
          {
            index: 0,
            delta: {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: `call_${toolResults.length}`,
                  type: 'function',
                  function: {
                    name: step.tool,
                    arguments: JSON.stringify(step.args),
                  },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }
      res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
      return
    }

    const answerText = step.answer(toolResults, input.messages)
    const contentChunk = {
      id: `cmpl-${requests.length}`,
      object: 'chat.completion.chunk',
      created: 1,
      model: 'sample',
      choices: [
        {
          index: 0,
          delta: { role: 'assistant', content: answerText },
          finish_reason: 'stop',
        },
      ],
      ...(step.usage
        ? {
            usage: {
              prompt_tokens: step.usage.prompt_tokens,
              completion_tokens: step.usage.completion_tokens,
              total_tokens:
                step.usage.total_tokens ??
                step.usage.prompt_tokens + step.usage.completion_tokens,
              ...(step.usage.prompt_tokens_details
                ? { prompt_tokens_details: step.usage.prompt_tokens_details }
                : {}),
            },
          }
        : {}),
    }
    res.end(`data: ${JSON.stringify(contentChunk)}\n\ndata: [DONE]\n\n`)
  })

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('failed to bind mock server')

  const home = mkdtempSync(join(tmpdir(), 'aide-invisible-compaction-'))
  const db = openDatabase(home)
  writeFileSync(
    join(home, 'model.secret'),
    JSON.stringify({
      base: `http://127.0.0.1:${address.port}/v1`,
      model: 'sample',
      key: 'sk-test',
    }),
    { mode: 0o600 },
  )

  const account = openAccount(home, db)
  const delegations = openDelegations(db)
  const resources = openResources(db, home, account.model.info)
  const research = openResearch(db, resources, account.model, delegations)
  const materials = openMaterials(db, home)
  const memory = openMemory(db, materials.isAvailable)
  const history = openHistory(db, { delegations, materials, research, memory })
  const chat = openChat(db, account.model, delegations, memory, history, () => account.profile(), {
    home,
    compactionBudget: options.compactionBudget,
    compactionTailTokens: options.compactionTailTokens,
    materials: {
      list: () => materials.forModel(),
      read: (id) => materials.readForModel(id),
      withheld: () => materials.withheld(),
    },
  })

  async function say(
    question: string,
    extra: { topic?: number; memoryDisabled?: boolean } = {},
  ) {
    const id = randomUUID()
    const status = chat.ask({
      id,
      question,
      ...(extra.topic ? { topic: extra.topic } : {}),
      ...(extra.memoryDisabled !== undefined ? { memoryDisabled: extra.memoryDisabled } : {}),
    })
    expect(status).toBe(202)
    for (let i = 0; i < 400 && chat.get(id)?.state === 'writing'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const turn = chat.get(id)!
    expect(turn.state).toBe('done')
    await chat.waitForCompaction(extra.topic ?? 1)
    return turn
  }

  return {
    db,
    chat,
    memory,
    materials,
    history,
    requests,
    compactionCalls: () => compactionCalls,
    say,
    async close() {
      await chat.waitForCompaction()
      db.close()
      rmSync(home, { recursive: true, force: true })
      server.closeAllConnections()
      server.close()
    },
  }
}

test('真实 prompt_tokens 锚点（含缓存命中部分）结合高密中文增量估算，且会话内 System Prompt 与工具 Schema 字节级稳定', async () => {
  const cjkSample = '杭州西湖冬季差旅酒店与交通预算深度对比表'.repeat(50)
  const asciiSample = 'Hangzhou Westlake winter hotel travel budget '.repeat(22)
  expect(cjkSample.length).toBe(1000)
  expect(asciiSample.length).toBe(990)
  const cjkTokens = estimateTextTokens(cjkSample)
  const asciiTokens = estimateTextTokens(asciiSample)
  expect(cjkTokens).toBeGreaterThanOrEqual(1000)
  expect(cjkTokens).toBeGreaterThan(asciiTokens * 3)

  let callCount = 0
  const app = await createCompactionFixture({
    script: (_question) => {
      callCount++
      if (callCount === 1) {
        return {
          answer: () => '已建立首轮差旅基线。',
          usage: {
            prompt_tokens: 2450,
            completion_tokens: 320,
            total_tokens: 2770,
            prompt_tokens_details: { cached_tokens: 1800 },
          },
        }
      }
      return {
        answer: () => '第二轮回复，未上报流式 usage 以验证锚点叠加本地中文增量。',
      }
    },
  })

  try {
    app.memory.consider({
      text: '常驻城市为上海，偏好高铁出行',
      quote: '我以后常驻上海，平时偏好高铁出行',
      source: 'user',
      scope: 'global',
    })

    const turn1 = await app.say('帮我规划下周杭州两日出差行程')
    const turn1Row = app.db
      .prepare(
        'SELECT prompt_tokens, completion_tokens, total_tokens, estimated_tokens FROM turns WHERE id = ?',
      )
      .get(turn1.id) as {
      prompt_tokens: number
      completion_tokens: number
      total_tokens: number
      estimated_tokens: number
    }
    expect(turn1Row).toMatchObject({
      prompt_tokens: 2450,
      completion_tokens: 320,
      total_tokens: 2770,
    })
    expect(turn1Row.estimated_tokens).toBeGreaterThan(20)

    const statusAfterTurn1 = app.chat.topicStatus(1)!
    expect(statusAfterTurn1.anchorTurnId).toBe(turn1.id)
    expect(statusAfterTurn1.anchorPromptTokens).toBe(2450)
    expect(statusAfterTurn1.estimatedTokens).toBe(2450 + 320)

    const denseChineseFollowup = '请补充对比西湖国宾馆、柳莺里与城中香格里拉的会议室、早餐时段、高铁接驳路线及发票开具细则。'.repeat(
      6,
    )
    await app.say(denseChineseFollowup)

    const statusAfterTurn2 = app.chat.topicStatus(1)!
    expect(statusAfterTurn2.anchorTurnId).toBe(turn1.id)
    expect(statusAfterTurn2.anchorPromptTokens).toBe(2450)
    expect(statusAfterTurn2.estimatedTokens).toBeGreaterThanOrEqual(
      2770 + estimateTextTokens(denseChineseFollowup),
    )

    expect(app.requests).toHaveLength(2)
    const sys1 = String(app.requests[0]!.messages[0]!.content)
    const sys2 = String(app.requests[1]!.messages[0]!.content)
    expect(Buffer.compare(Buffer.from(sys1, 'utf8'), Buffer.from(sys2, 'utf8'))).toBe(0)
    expect(JSON.stringify(app.requests[0]!.rawTools)).toBe(
      JSON.stringify(app.requests[1]!.rawTools),
    )
  } finally {
    await app.close()
  }
})

test('第一级零 LLM 旧内容卸载感知 Prompt Cache 5 分钟 TTL：缓存温热期保持前缀不动，过期或超 70% 水位后仅折叠早期长附件与工具大输出并保留对话原文', async () => {
  const app = await createCompactionFixture({
    compactionBudget: 12_000,
    compactionTailTokens: 2_200,
    script: () => ({ answer: () => '收到。' }),
  })

  try {
    const matId = app.materials.create({
      name: '差旅报销制度全文',
      text: '差旅报销细则条款内容。'.repeat(320),
    })
    const versionId = app.materials.list().find((m) => m.id === matId)!.current!.id

    const now = Date.now()
    const toolTurnId = randomUUID()
    const docTurnId = randomUUID()

    app.db
      .prepare(
        `INSERT INTO turns(id, question, answer, state, kind, topic, created, activity)
         VALUES (?, ?, ?, 'done', 'chat', 1, ?, ?)`,
      )
      .run(
        docTurnId,
        `[附件文档：差旅报销制度全文.md（资料 id=${versionId}）]\n请严格遵守我的核心要求：差旅标准只看一线城市条款`,
        '已核对一线城市差旅条款。',
        now - 60_000,
        '[]',
      )

    const longToolOutput =
      '核心结论：已完成三条高铁班次比对，建议优先选择 G7303 次列车。\n```text\n' +
      '时刻表与票价明细原始抓取记录行 '.repeat(150) +
      '\n```\n以上班次均可改签一次。'

    app.db
      .prepare(
        `INSERT INTO turns(id, question, answer, state, kind, topic, created, activity)
         VALUES (?, ?, ?, 'done', 'chat', 1, ?, ?)`,
      )
      .run(
        toolTurnId,
        '帮我抓取上海虹桥到杭州东早高峰全部班次时刻表',
        longToolOutput,
        now - 50_000,
        JSON.stringify([{ tool: 'fetch_page', label: '读取网页', status: 'done' }]),
      )

    for (let i = 0; i < 4; i++) {
      app.db
        .prepare(
          `INSERT INTO turns(id, question, answer, state, kind, topic, created, activity)
           VALUES (?, ?, ?, 'done', 'chat', 1, ?, '[]')`,
        )
        .run(
          randomUUID(),
          `近期第${i + 1}轮确认细节`,
          `近期第${i + 1}轮简短答复`,
          now - (4 - i) * 5_000,
        )
    }

    app.db
      .prepare(
        'UPDATE chat_topics SET anchor_turn_id = ?, anchor_prompt_tokens = 4500, estimated_tokens = 7400 WHERE id = 1',
      )
      .run(toolTurnId)

    await app.say('缓存温热期内继续追问第一点')
    const warmHistory = JSON.stringify(app.requests.at(-1)!.messages.slice(1, -1))
    expect(warmHistory).toContain('差旅报销细则条款内容。')
    expect(warmHistory).toContain('时刻表与票价明细原始抓取记录行')
    expect(warmHistory).not.toContain('历史附件文档已折叠')

    const expiredAt = Date.now() - PROMPT_CACHE_TTL_MS - 30_000
    app.db.prepare('UPDATE turns SET created = ? WHERE topic = 1').run(expiredAt)
    app.db
      .prepare(
        'UPDATE chat_topics SET anchor_turn_id = ?, anchor_prompt_tokens = 4500, estimated_tokens = 7400 WHERE id = 1',
      )
      .run(toolTurnId)

    await app.say('空闲超过五分钟缓存过期后再追问')
    const prunedMessages = app.requests.at(-1)!.messages.slice(1, -1)
    const prunedText = prunedMessages.map((m) => String(m.content)).join('\n')
    expect(prunedText).toContain('历史附件文档已折叠：《差旅报销制度全文.md》')
    expect(prunedText).toContain(`read_material(id="${versionId}")`)
    expect(prunedText).toContain('请严格遵守我的核心要求：差旅标准只看一线城市条款')
    expect(prunedText).toContain('早期代码块/工具输出已折叠')
    expect(prunedText).toContain(`session_search(around_turn_id="${toolTurnId}")`)
    expect(prunedText).toContain('核心结论：已完成三条高铁班次比对，建议优先选择 G7303 次列车。')
    expect(prunedText).toContain('近期第4轮确认细节')
    expect(app.compactionCalls()).toBe(0)
    expect(app.chat.get(toolTurnId)!.answer).toBe(longToolOutput)
  } finally {
    await app.close()
  }
})

test('单话题连续触发 3 次自动压缩：会话 ID 与时间线完整不变、静默刷入长期记忆、精确锚点零丢失，且 session_search 降权巡检任务并找回首轮逐字原文', async () => {
  let discoveredTurn1Id = ''

  const app = await createCompactionFixture({
    compactionBudget: 3_600,
    compactionTailTokens: 900,
    compactionLlmSummary: () =>
      [
        '## 1. 当前目标与待办',
        '- 推进杭州冬季峰会四天三晚差旅食宿与会务统筹',
        '## 2. 已确认结论与约束',
        '- 已确认全程酒店住宿方案与交通衔接安排',
        '## 3. 精确锚点',
        '- 峰会城市：杭州',
        '## 4. 关键用户原话',
        '- 「推进杭州冬季峰会差旅统筹」',
      ].join('\n'),
    script: (question, results) => {
      if (question.includes('最早第一轮确认的协议暗号和礼宾部分机号')) {
        if (results.length === 0) {
          return {
            tool: 'session_search',
            args: { query: '西湖国宾馆 协议暗号 礼宾', scope: 'topic' },
          }
        }
        if (results.length === 1) {
          const match = /turn_id=([0-9a-f-]{36})/.exec(results[0]!)
          discoveredTurn1Id = match?.[1] ?? ''
          return {
            tool: 'session_search',
            args: { around_turn_id: discoveredTurn1Id, window: 1 },
          }
        }
        return {
          answer: (res) =>
            `根据首轮原文回查结果：\n${res[1]}\n同时遵守早期锚点预算 $1,280 / ¥3,500 与硬性约束：绝对不要推荐民宿，只住酒店。`,
        }
      }
      return {
        answer: () =>
          '已记录本轮会务议程、茶歇场地、车辆调度与时间节点安排，各项时间线衔接顺畅，随时可以继续细化下一阶段方案。'.repeat(
            5,
          ),
      }
    },
  })

  try {
    const turn1Question = [
      '我长期常驻上海，平时对花生和海鲜过敏。',
      '帮我筹备下个月杭州冬季技术峰会行程，参考官方手册 https://summit.example.com/hz-2026/guide?tier=VIP88 与仓库规范 docs/travel/policy-v2.4.1.md（基线版本 v2.4.1，差旅单号 ORD-20261220-88）。',
      '海外嘉宾机酒上限 $1,280，国内住宿总预算 ¥3,500。',
      '记住一条铁律：以后出差绝对不要推荐民宿，只住酒店。',
    ].join('')

    const turn1 = await app.say(turn1Question)
    const turn1VerbatimAnswer =
      '已按差旅单 ORD-20261220-88 登记。西湖国宾馆八号楼冬季协议暗号为「松风桂雨-7749」，礼宾部直线分机 8302，凭此暗号可免押金延迟至 16:00 退房。'
    app.db.transaction(() => {
      app.db.prepare('UPDATE turns SET answer = ? WHERE id = ?').run(turn1VerbatimAnswer, turn1.id)
    })()

    const incognitoTurn = await app.say(
      '我长期住在南极科考站，平时只喝冰川水。这轮是无痕测试。',
      { memoryDisabled: true },
    )
    expect(incognitoTurn.memoryDisabled).toBe(true)

    const recordedTurnIds: string[] = [turn1.id, incognitoTurn.id]

    for (let round = 2; round <= 19; round++) {
      const fillerQuestion = `第${round}轮会务细化：请安排第${round}分会场的投影设备、同传耳机、签到台动线以及嘉宾接驳车时刻表，确保各环节留出二十分钟缓冲并核对备用电源方案。`.repeat(
        2,
      )
      const t = await app.say(fillerQuestion)
      recordedTurnIds.push(t.id)
    }

    const status = app.chat.topicStatus(1)!
    expect(status.topicId).toBe(1)
    expect(status.compactionCount).toBeGreaterThanOrEqual(3)
    expect(status.compactedTurns).toBeGreaterThanOrEqual(12)
    expect(status.activeTurns).toBeGreaterThanOrEqual(4)

    const topics = app.chat.listTopics()
    expect(topics[0]!.id).toBe(1)
    const fullTimeline = app.chat.timeline(1)
    expect(fullTimeline.map((t) => t.id)).toEqual(recordedTurnIds)
    expect(fullTimeline[0]!.answer).toBe(turn1VerbatimAnswer)
    const firstPage = app.chat.page({ topic: 1, start: 0, limit: 25 })!
    expect(firstPage.total).toBe(recordedTurnIds.length)
    expect(firstPage.entries[0]!.turn.id).toBe(turn1.id)
    expect(firstPage.entries[0]!.turn.answer).toBe(turn1VerbatimAnswer)

    const activeMemories = app.memory
      .list()
      .filter((m) => m.status === 'active' && m.scope === 'global')
    const memoryTexts = activeMemories.map((m) => m.text).join('\n')
    expect(memoryTexts).toContain('常驻上海')
    expect(memoryTexts).toContain('花生和海鲜过敏')
    expect(memoryTexts).toContain('绝对不要推荐民宿，只住酒店')
    expect(memoryTexts).not.toContain('南极科考站')

    const checkpoint = status.checkpointSummary
    expect(checkpoint).toContain('## 1. 当前目标与待办')
    expect(checkpoint).toContain('## 2. 已确认结论与约束')
    expect(checkpoint).toContain('## 3. 精确锚点')
    expect(checkpoint).toContain('## 4. 关键用户原话')
    expect(checkpoint).toContain('session_search')

    const parsedSections = parseCheckpointSections(checkpoint)
    expect(parsedSections.goals.length).toBeGreaterThan(0)
    expect(parsedSections.constraints.join('\n')).toContain('绝对不要推荐民宿，只住酒店')
    const anchorsText = parsedSections.anchorLines.join('\n')
    expect(anchorsText).toContain('https://summit.example.com/hz-2026/guide?tier=VIP88')
    expect(anchorsText).toContain('docs/travel/policy-v2.4.1.md')
    expect(anchorsText).toContain('v2.4.1')
    expect(anchorsText).toContain('$1,280')
    expect(anchorsText).toContain('¥3,500')
    expect(anchorsText).toContain('ORD-20261220-88')

    const extracted = extractExactAnchors([checkpoint])
    expect(extracted.urls).toContain('https://summit.example.com/hz-2026/guide?tier=VIP88')
    expect(extracted.versions).toContain('v2.4.1')

    for (let cronIdx = 0; cronIdx < 12; cronIdx++) {
      app.db
        .prepare(
          `INSERT INTO turns(id, question, answer, state, kind, topic, compacted, created)
           VALUES (?, ?, ?, 'done', 'task', 1, 1, ?)`,
        )
        .run(
          randomUUID(),
          '委托「每日西湖酒店价格巡检」',
          `巡检简报 #${cronIdx + 1}：西湖国宾馆与周边酒店协议房价平稳，礼宾部与延迟退房政策无异常变化。`,
          Date.now() + cronIdx,
        )
    }

    const ranked = sessionSearch(app.db, {
      query: '西湖国宾馆 礼宾 退房',
      scope: 'topic',
      currentTopic: 1,
      limit: 6,
    })
    expect(ranked.hits.length).toBeGreaterThan(0)
    expect(ranked.hits[0]!.turnId).toBe(turn1.id)
    expect(ranked.hits[0]!.kind).toBe('chat')
    expect(ranked.hits[0]!.compacted).toBe(true)
    const taskHitsInTop = ranked.hits.filter((h) => h.kind === 'task')
    expect(taskHitsInTop.length).toBeLessThanOrEqual(2)
    for (const taskHit of taskHitsInTop) {
      expect(ranked.hits[0]!.score).toBeGreaterThan(taskHit.score)
    }

    const preRecallPrompt = JSON.stringify(app.requests.at(-1)!.messages)
    expect(preRecallPrompt).not.toContain('松风桂雨-7749')
    expect(preRecallPrompt).toContain('历史对话压缩检查点')
    expect(preRecallPrompt).toContain('https://summit.example.com/hz-2026/guide?tier=VIP88')
    expect(preRecallPrompt).toContain('绝对不要推荐民宿，只住酒店')

    const recallTurn = await app.say(
      '请帮我查一下最早第一轮确认的协议暗号和礼宾部分机号原话是什么？',
    )
    expect(discoveredTurn1Id).toBe(turn1.id)
    expect(recallTurn.answer).toContain('松风桂雨-7749')
    expect(recallTurn.answer).toContain('8302')
    expect(recallTurn.answer).toContain('绝对不要推荐民宿，只住酒店')
    expect(recallTurn.activity.map((a) => a.tool)).toEqual(['session_search', 'session_search'])

    const editableTurn = await app.say('临时记录一个旧代号 OLD_TOKEN_9182')
    expect(
      sessionSearch(app.db, { query: 'OLD_TOKEN_9182', scope: 'all' }).hits.some(
        (h) => h.turnId === editableTurn.id,
      ),
    ).toBe(true)
    expect(app.chat.edit(editableTurn.id, '已更正为新代号 NEW_TOKEN_7364')).toBe(202)
    for (let i = 0; i < 400 && app.chat.get(editableTurn.id)?.state === 'writing'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(
      sessionSearch(app.db, { query: 'OLD_TOKEN_9182', scope: 'all' }).hits.some(
        (h) => h.turnId === editableTurn.id,
      ),
    ).toBe(false)
    expect(
      sessionSearch(app.db, { query: 'NEW_TOKEN_7364', scope: 'all' }).hits.some(
        (h) => h.turnId === editableTurn.id,
      ),
    ).toBe(true)
  } finally {
    await app.close()
  }
})
