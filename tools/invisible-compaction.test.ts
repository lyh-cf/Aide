import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'
import { sessionSearch } from '../apps/server/src/modules/history/index.js'
import {
  estimateTextTokens,
  extractDurableMemories,
  extractExactAnchors,
  openChat,
  parseCheckpointSections,
  PROMPT_CACHE_TTL_MS,
} from '../apps/server/src/modules/chat/index.js'
import { buildRollingCheckpoint } from '../apps/server/src/modules/chat/compaction.js'

const auxiliaryModel = { base: 'https://model.invalid/v1', model: 'reasoning', key: 'test' }

function auxiliaryReply(text: string) {
  const chunks = [{ reasoning_content: '检查输入' }, { content: text }].map((delta, index) =>
    'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: index ? 'stop' : null }] }) + '\n\n')
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    new Response(chunks.join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }))
  onTestFinished(() => { transport.mockRestore() })
  return () => JSON.parse(String(transport.mock.calls[0]?.[1]?.body))
}

test('长摘要的推理输出有独立余量，输入保留最靠近活跃窗口的完整归档轮次', async () => {
  const request = auxiliaryReply('## 1. 当前目标与待办\n- 合并整理\n## 2. 已确认结论与约束\n- 保留原件')
  const turns = Array.from({ length: 65 }, (_, i) => ({
    id: randomUUID(), kind: 'chat' as const, question: '编号 ' + i, answer: '记录🌊'.repeat(110) + '结尾 ' + i,
  }))
  turns.at(-1)!.question += '🌊'.repeat(510) + '末尾约束要保留'
  const summary = await buildRollingCheckpoint({
    budgetTokens: 4000, anchors: [], priorSummary: '上一代摘要', turnsToCompact: turns, modelConfig: auxiliaryModel,
  })
  const payload = request()
  expect(payload.max_tokens ?? payload.max_completion_tokens).toBe(16_384)
  expect(payload.tools).toBeUndefined()
  expect(payload.messages).toHaveLength(2)
  expect(payload.messages[0].content).toContain('检查点压缩器')
  const prompt = payload.messages[1].content
  expect(prompt).toContain('上一代摘要')
  expect(prompt).toMatch(/待合并归档的新一轮历史对话：\n\[轮次 /)
  expect(prompt).toContain(turns.at(-1)!.id)
  expect(prompt).toContain('末尾约束要保留')
  expect(prompt).not.toMatch(/[\uD800-\uDFFF]/u)
  expect(prompt).toContain('结尾 64')
  // Stratified head + mid + tail digest preserves earliest turn and drops excess middle noise
  expect(prompt).toContain(turns[0]!.id)
  expect(prompt).not.toContain(turns[15]!.id)
  expect(summary).toContain('合并整理')
})

test('静默刷记忆保留规范化主题键与核验通过的原话，仍拒绝伪造事实和受污来源', async () => {
  const quote = '我对花生过敏'
  const turn = { id: randomUUID(), question: quote, kind: 'chat', memoryDisabled: 0, tainted: 0 }
  const other = { ...turn, id: randomUUID(), tainted: 1 }
  const request = auxiliaryReply(JSON.stringify({ memories: [
    { turnId: turn.id, quote, text: quote, topicKey: 'food:peanut' },
    { turnId: turn.id, quote: '我喜欢花生', text: '我喜欢花生', topicKey: 'food' },
    { turnId: other.id, quote, text: quote },
  ] }))
  const items = await extractDurableMemories(auxiliaryModel, [turn, other])
  expect(request().max_tokens ?? request().max_completion_tokens).toBe(4096)
  expect(items).toEqual([{ quote, text: quote, sourceTurn: turn.id, tier: 'core', scope: 'global', source: 'user', origin: 'owner', topicKey: 'food:peanut' }])
})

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

function messageText(content: unknown) {
  return Array.isArray(content) ? content.map(part => part.type === 'text' ? part.text : '').join('') : String(content ?? '')
}

async function createCompactionFixture(options: {
  compactionBudget?: number
  compactionTailTokens?: number
  script: (question: string, results: string[], messages: { role: string; content: unknown }[]) => Step
  summaryFinish?: 'length' | 'stop'
  rejectFork?: boolean
  compactionLlmSummary?: (prompt: string) => string | null
}) {
  const requests: CapturedStreamRequest[] = []
  const forks: { parent: CapturedStreamRequest; request: CapturedStreamRequest }[] = []
  let compactionCalls = 0
  const flushBatches: string[][] = []
  const summaryPaths: string[] = []

  const server = createServer(async (req, res) => {
    req.setEncoding('utf8')
    let raw = ''
    for await (const chunk of req) raw += chunk
    const input = JSON.parse(raw)

    const system = messageText(input.messages?.[0]?.content)
    const last = input.messages?.at(-1)
    const prompt = messageText(last?.content)
    const isFork = last?.role === 'user' && prompt.startsWith('[Aide 滚动检查点]')
    const isSummary = isFork || system.includes('检查点压缩器')
    const captured = {
      rawTools: input.tools ?? [],
      tools: (input.tools ?? []).map((t: { function: { name: string } }) => t.function.name),
      messages: input.messages,
    }
    if (isSummary || system.includes('静默记忆提取器')) {
      let content = ''
      if (isSummary) {
        if (isFork) forks.push({ parent: requests.at(-1)!, request: captured })
        compactionCalls++
        summaryPaths.push(req.url ?? '')
        if (isFork && options.rejectFork) {
          res.writeHead(400, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'context length exceeded' } }))
          return
        }
        content = options.compactionLlmSummary?.(prompt) ?? 'OK'
      } else {
        const parsedPrompt = JSON.parse(prompt) as
          | { turnId: string; question: string }[]
          | { turns: { turnId: string; question: string }[] }
        const batch = Array.isArray(parsedPrompt) ? parsedPrompt : parsedPrompt.turns
        flushBatches.push(batch.map((source) => source.turnId))
        expect(prompt).not.toContain('南极科考站')
        const memories = batch.flatMap(({ turnId, question }) =>
          ['我长期常驻上海', '平时对花生和海鲜过敏', '以后出差绝对不要推荐民宿，只住酒店']
            .filter((quote) => question.includes(quote))
            .map((quote) => ({ turnId, quote, text: quote })),
        )
        content = JSON.stringify({ memories })
      }
      const finish = isSummary ? (options.summaryFinish ?? 'stop') : 'stop'
      const chunk = { choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: finish }] }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n')
      return
    }
    if (!input.stream) {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      return
    }

    requests.push(captured)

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
  const attachments = openAttachments(db, home)
  const memory = openMemory(db)
  const chat = openChat(db, account.model, delegations, memory, () => account.profile(), {
    home,
    compactionBudget: options.compactionBudget,
    compactionTailTokens: options.compactionTailTokens,
    attachments,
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
    attachments,
    requests,
    forks,
    compactionCalls: () => compactionCalls,
    flushBatches,
    summaryPaths,
    switchGateway(name: string) {
      writeFileSync(
        join(home, 'model.secret'),
        JSON.stringify({ base: 'http://127.0.0.1:' + address.port + '/' + name + '/v1', model: name, key: 'local-' + name }),
        { mode: 0o600 },
      )
    },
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

test('缓存过期后仍保持历史对话原文逐字节不变，文件仅传指针', async () => {
  const app = await createCompactionFixture({
    compactionBudget: 12_000,
    compactionTailTokens: 2_200,
    script: () => ({ answer: () => '收到。' }),
  })

  try {
    const doc = await app.attachments.createNote({
      title: '差旅报销制度全文', content: '差旅报销细则条款内容。'.repeat(320), note: '',
    })
    if (typeof doc === 'string') throw Error(doc)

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
        `请严格遵守我的核心要求：差旅标准只看一线城市条款`,
        '已核对一线城市差旅条款。',
        now - 60_000,
        '[]',
      )

    app.db.prepare('UPDATE turns SET files=? WHERE id=?').run(
      JSON.stringify([{ id: doc.id, name: doc.name, mime: doc.type, size: doc.bytes }]), docTurnId,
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
    expect(warmHistory).toContain(`attachment_id=${doc.id}`)
    expect(warmHistory).not.toContain('差旅报销细则条款内容。')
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
    expect(prunedText).toContain('差旅报销制度全文.md')
    expect(prunedText).toContain(`attachment_id=${doc.id}`)
    expect(prunedText).toContain('请严格遵守我的核心要求：差旅标准只看一线城市条款')
    expect(prunedText).toContain(longToolOutput)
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
    expect(app.forks.length).toBeGreaterThanOrEqual(3)
    for (const { parent, request } of app.forks) {
      expect(JSON.stringify(request.rawTools)).toBe(JSON.stringify(parent.rawTools))
      expect(JSON.stringify(request.messages.slice(0, parent.messages.length))).toBe(JSON.stringify(parent.messages))
      expect(request.messages.at(-1)?.content).toContain('禁止调用任何工具')
    }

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
    expect(preRecallPrompt).toContain('松风桂雨-7749')
    expect(preRecallPrompt).not.toContain('凭此暗号可免押金延迟至')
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

test('手动压缩遇到 HTTP 400 后只请求一次独立摘要，仍能回查精确锚点', async () => {
  const app = await createCompactionFixture({
    compactionTailTokens: 100,
    script: () => ({ answer: () => '已核对' }),
    rejectFork: true,
    compactionLlmSummary: () => '## 1. 当前目标与待办\n- 合并发票\n## 2. 已确认结论与约束\n- 会议行程不变',
  })
  try {
    const first = await app.say('订单 ORD-20261228-55，预算 ¥1,220，绝不改期。')
    for (let i = 0; i < 4; i++) await app.say('核对行程 ' + i)
    const result = await app.chat.compactTopic()
    expect(app.compactionCalls()).toBe(2)
    expect(app.forks).toHaveLength(1)
    const { request, parent } = app.forks[0]!
    expect(JSON.stringify(request.rawTools)).toBe(JSON.stringify(parent.rawTools))
    expect(JSON.stringify(request.messages.slice(0, parent.messages.length))).toBe(JSON.stringify(parent.messages))
    for (const text of ['合并发票', 'ORD-20261228-55', '¥1,220', '绝不改期'])
      expect(result?.checkpointSummary).toContain(text)
    expect(sessionSearch(app.db, { aroundTurnId: first.id }).windowTurns[0])
      .toMatchObject({ question: first.question, compacted: true })
  } finally {
    await app.close()
  }
})

test('压缩网关截断时保留锚点，提取排除污染与无痕轮次，压缩期间抵达的飞书消息仍在活动窗口', async () => {
  const incoming = randomUUID()
  const app = await createCompactionFixture({
    compactionTailTokens: 100,
    summaryFinish: 'length',
    script: () => ({ answer: () => '收到' }),
    compactionLlmSummary: () => {
      app.db
        .prepare(
          "INSERT INTO turns(id,topic,state,question,answer,sourceChannel) VALUES(?,1,'done','并发飞书原话','最新回答','feishu')",
        )
        .run(incoming)
      return '## 1. 当前目标与待办\n- 不应采用的半截摘要\n## 2. 已确认结论与约束\n- 未完成'
    },
  })
  try {
    const insert = app.db.prepare(
      "INSERT INTO turns(id,topic,state,question,answer,tainted,memoryDisabled) VALUES(?,1,'done',?,?,?,?)",
    )
    const anchors = [
      'CNF-2026-9931',
      'src/alpha.ts:142',
      'https://example.org/t/77',
      '¥3,480',
      '$99.50',
      '绝不安排排队餐厅',
      '避开周末',
      '不能碰花生',
    ]
    insert.run(randomUUID(), '确认码 ' + anchors.join('；'), '已读', 0, 0)
    insert.run(randomUUID(), '我长期常驻上海', '已读', 1, 0)
    insert.run(randomUUID(), '平时对花生和海鲜过敏', '已读', 0, 1)
    for (let i = 0; i < 6; i++) insert.run(randomUUID(), '记录 ' + i, '合成材料'.repeat(80), 0, 0)
    const checkpoint = await app.chat.compactTopic()
    expect(checkpoint?.checkpointSummary).not.toContain('不应采用的半截摘要')
    for (const anchor of anchors) expect(checkpoint?.checkpointSummary).toContain(anchor)
    expect(app.memory.list()).toEqual([])
    expect(app.db.prepare('SELECT compacted FROM turns WHERE id=?').pluck().get(incoming)).toBe(0)
    await app.say('再读一次')
    const messages = JSON.stringify(app.requests.at(-1)?.messages)
    expect(messages).toContain('并发飞书原话')
    expect(messages).toContain('最新回答')
  } finally {
    await app.close()
  }
})

test('切换三个网关路径后，空输出、拒答与正常摘要均保留首轮结构化锚点', async () => {
  const replies = ['', '抱歉，无法完成摘要', '## 1. 当前目标与待办\n- 新目标\n## 2. 已确认结论与约束\n- 无']
  const app = await createCompactionFixture({
    compactionTailTokens: 100,
    compactionLlmSummary: () => replies.shift()!,
    script: () => ({ answer: () => '收到' }),
  })
  try {
    const anchors = [
      'CNF-2026-9931',
      'apps/server/src/main.ts:142',
      'https://example.org/booking/alpha-77',
      '¥3,480',
      '绝不安排网红打卡排队餐厅',
    ]
    const insert = app.db.prepare("INSERT INTO turns(id,topic,state,question,answer) VALUES(?,1,'done',?,?)")
    insert.run(randomUUID(), '确认码 ' + anchors.join('；'), '已读')
    for (const provider of ['provider-a', 'provider-b', 'provider-c']) {
      app.switchGateway(provider)
      for (let i = 0; i < 6; i++) insert.run(randomUUID(), '合成内容 ' + i, '占位'.repeat(100))
      const checkpoint = await app.chat.compactTopic()
      expect(checkpoint?.checkpointSummary).not.toContain('无法完成摘要')
      for (const anchor of anchors) expect(checkpoint?.checkpointSummary).toContain(anchor)
      expect(app.summaryPaths.at(-1)).toContain('/' + provider + '/v1/')
    }
    expect(app.summaryPaths).toHaveLength(3)
    await app.say('重述原有约束')
    const received = JSON.stringify(app.requests.at(-1)!.messages)
    for (const anchor of anchors) expect(received).toContain(anchor)
  } finally {
    await app.close()
  }
})

test('归档上百轮只从最近 64 轮提取两批记忆，未选中的原文仍保留', async () => {
  const app = await createCompactionFixture({
    compactionTailTokens: 100,
    script: () => ({ answer: () => '已读取' }),
  })
  try {
    const insert = app.db.prepare("INSERT INTO turns(id,topic,state,question,answer) VALUES(?,1,'done',?,?)")
    for (let i = 0; i < 130; i++) insert.run(randomUUID(), '合成记录 ' + i, '记录'.repeat(120))
    await app.chat.compactTopic()
    const archived = app.db.prepare('SELECT id FROM turns WHERE topic=1 AND compacted=1 ORDER BY rowid').pluck().all()
    expect(archived.length).toBeGreaterThan(100)
    expect(app.flushBatches).toEqual([archived.slice(-64, -32), archived.slice(-32)])
    expect(app.db.prepare('SELECT question FROM turns ORDER BY rowid LIMIT 1').pluck().get()).toBe('合成记录 0')
  } finally {
    await app.close()
  }
})
