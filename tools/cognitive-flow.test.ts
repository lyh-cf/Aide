import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { expect, test, vi } from 'vitest'
import { MAIN_TOPIC_ID, Turn } from '@aide/contracts'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openArtifacts } from '../apps/server/src/modules/artifacts/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { createBackup, restoreBackup } from '../apps/server/src/modules/backup/index.js'
import { openBrowserPool } from '../apps/server/src/modules/browser/index.js'
import { openChannels } from '../apps/server/src/modules/channels/index.js'
import {
  buildSystemPrompt,
  collectRuntimeCapabilities,
  openChat,
  recentContext,
  resolveActiveTools,
} from '../apps/server/src/modules/chat/index.js'
import { runStage2TopicCompaction } from '../apps/server/src/modules/chat/compaction.js'
import { extractDurableMemories } from '../apps/server/src/modules/chat/memory-flush.js'
import { clarificationAnchorInput, resolveClarificationReply } from '../apps/server/src/modules/clarification/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { rebuildTurnSearchIndex, sessionSearch } from '../apps/server/src/modules/history/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'
import { openScheduler } from '../apps/server/src/modules/scheduler/index.js'
import { openSearch } from '../apps/server/src/modules/search/index.js'
import { accountRoutes } from '../apps/server/src/routes/account.js'
import { channelRoutes } from '../apps/server/src/routes/channels.js'
import { chatRoutes } from '../apps/server/src/routes/chat.js'
import { readRawBody, resolveChromeBinary } from './channels-fixture.js'
import { startMockTelegramServer } from './channels-mocks.js'

type MockToolCall = { name: string; args: Record<string, unknown>; id?: string }
type MockModelPlan =
  | {
      thinking?: string
      narration?: string
      calls: MockToolCall[]
      finishReason?: 'tool_calls' | 'stop'
    }
  | {
      thinking?: string
      answer: string
      finishReason?: 'stop' | 'length'
    }

type CapturedModelRequest = {
  body: Record<string, unknown>
  system: string
  tools: string[]
  toolDefsJson: string
  toolChoice: unknown
  lastUserPrompt: string
  toolOutputs: string[]
  messages: { role: string; content: unknown; tool_calls?: unknown[] }[]
}

function textContent(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (!Array.isArray(raw)) return String(raw ?? '')
  return raw
    .map((item) => (item && typeof item === 'object' && 'text' in item ? String((item as { text?: unknown }).text ?? '') : ''))
    .join('\n')
}

async function startCognitiveMockGateway(
  decide: (req: CapturedModelRequest, reqIndex: number) => MockModelPlan | Promise<MockModelPlan>,
) {
  const requests: CapturedModelRequest[] = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const raw = (await readRawBody(req)).toString('utf8')
      const body = JSON.parse(raw || '{}') as Record<string, unknown>
      if (!body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
        return
      }
      const messages = (body.messages ?? []) as CapturedModelRequest['messages']
      const rawTools = (body.tools ?? []) as { function: { name: string } }[]
      const tools = rawTools.map((t) => t.function.name)
      const system = textContent(messages.find((m) => m.role === 'system')?.content)
      const lastUserIdx = messages.map((m) => m.role).lastIndexOf('user')
      const lastUserPrompt = lastUserIdx >= 0 ? textContent(messages[lastUserIdx]?.content) : ''
      const toolOutputs = (lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : messages)
        .filter((m) => m.role === 'tool')
        .map((m) => textContent(m.content))
      const captured: CapturedModelRequest = {
        body,
        system,
        tools,
        toolDefsJson: JSON.stringify(rawTools),
        toolChoice: body.tool_choice ?? null,
        lastUserPrompt,
        toolOutputs,
        messages,
      }
      const idx = requests.length
      requests.push(captured)
      const plan = await decide(captured, idx)

      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      const sendChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => {
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl_${idx}`,
            object: 'chat.completion.chunk',
            created: 1700000000,
            model: 'sample',
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`,
        )
      }

      sendChunk({ role: 'assistant' })
      if (plan.thinking) {
        sendChunk({ reasoning_content: plan.thinking })
      }
      if ('calls' in plan) {
        if (plan.narration) {
          sendChunk({ content: plan.narration })
        }
        const toolCalls = plan.calls.map((c, callIdx) => ({
          index: callIdx,
          id: c.id ?? `call_${idx}_${callIdx}`,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.args) },
        }))
        sendChunk({ tool_calls: toolCalls }, plan.finishReason ?? 'tool_calls')
      } else {
        const mid = Math.max(1, Math.floor(plan.answer.length / 2))
        sendChunk({ content: plan.answer.slice(0, mid) })
        await new Promise((r) => setTimeout(r, 8))
        sendChunk({ content: plan.answer.slice(mid) }, plan.finishReason ?? 'stop')
      }
      res.write(
        `data: ${JSON.stringify({
          choices: [],
          usage: { prompt_tokens: 320, completion_tokens: 64, total_tokens: 384 },
        })}\n\ndata: [DONE]\n\n`,
      )
      res.end()
    })().catch((err) => {
      if (!res.headersSent) res.writeHead(500)
      res.end(String(err))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as { port: number }).port
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    async close() {
      server.closeAllConnections()
      server.close()
      await once(server, 'close').catch(() => {})
    },
  }
}

async function createCognitiveFixture(
  decide: (req: CapturedModelRequest, reqIndex: number) => MockModelPlan | Promise<MockModelPlan>,
) {
  const prevKeyless = process.env.AIDE_KEYLESS_SEARCH_URL
  const searchQueries: string[] = []
  const searchServer = createServer((req, res) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (parsed.pathname.startsWith('/keyless')) {
      const q = parsed.searchParams.get('q') ?? ''
      searchQueries.push(q)
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(
        `<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent('https://public.example/item')}">公开检索结果：${q}</a><a class="result__snippet">来自公开搜索的客观摘要。</a></div>`,
      )
      return
    }
    if (parsed.pathname === '/page') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<html><head><title>参考页</title></head><body><main><p>详细核实内容：参数 A 优于参数 B。</p></main></body></html>')
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  searchServer.listen(0, '127.0.0.1')
  await once(searchServer, 'listening')
  const searchPort = (searchServer.address() as { port: number }).port
  const searchOrigin = `http://127.0.0.1:${searchPort}`
  process.env.AIDE_KEYLESS_SEARCH_URL = `${searchOrigin}/keyless`

  const gateway = await startCognitiveMockGateway(decide)
  const home = mkdtempSync(join(tmpdir(), 'aide-cognitive-flow-'))
  const db = openDatabase(home)
  writeFileSync(
    join(home, 'model.secret'),
    JSON.stringify({ base: `${gateway.origin}/v1`, model: 'sample', key: 'sk-test' }),
    { mode: 0o600 },
  )
  const account = openAccount(home, db)
  const attachments = openAttachments(db, home)
  const artifacts = openArtifacts(db, home, { model: account.model, attachments })
  const delegations = openDelegations(db)
  const memory = openMemory(db)
  const scheduler = openScheduler(db)
  const search = openSearch(home)
  const chat = openChat(db, account.model, delegations, memory, () => account.profile(), {
    home,
    attachments,
    picture: attachments.picture,
    artifacts,
    search,
    fetchPage: async (url) => ({
      url, html: false, truncated: false, body: `标题：参考页\n来源：${url}\n正文：详细核实内容：参数 A 优于参数 B。`,
    }),
    configureSchedule: (id, plan) => scheduler.configure(id, plan),
  })

  const app = new Hono()
  app.route('/api', accountRoutes(account))
  app.route('/api/private/chat', chatRoutes(chat, () => true))

  async function waitTurn(id: string) {
    for (let i = 0; i < 400 && chat.get(id)?.state === 'writing'; i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    return chat.get(id)!
  }

  async function ask(question: string, topic?: number) {
    const id = randomUUID()
    expect(chat.ask({ id, question, ...(topic ? { topic } : {}) })).toBe(202)
    return waitTurn(id)
  }

  return {
    home,
    db,
    account,
    attachments,
    artifacts,
    delegations,
    memory,
    search,
    chat,
    app,
    gateway,
    searchQueries,
    searchOrigin,
    ask,
    waitTurn,
    async privateHeaders() {
      const session = await account.setup('test-only-passphrase')
      return { origin: 'http://127.0.0.1', 'content-type': 'application/json', cookie: 'aide=' + session }
    },
    async close() {
      process.env.AIDE_KEYLESS_SEARCH_URL = prevKeyless
      db.close()
      await gateway.close()
      searchServer.closeAllConnections()
      searchServer.close()
      rmSync(home, { recursive: true, force: true })
    },
  }
}

test('跨领域无记忆高分叉请求：0 盲搜直接落库待答澄清卡、立即结算为 done 并释放话题队列；后台严格排除 ask_user', async () => {
  const fx = await createCognitiveFixture((req) => {
    if (req.lastUserPrompt.includes('暖房聚餐')) {
      return {
        thinking: '用户未提供预算、忌口和厨房灶具条件，任何盲搜都会跑偏超过一半方案，先调用 ask_user 澄清。',
        calls: [
          {
            name: 'ask_user',
            args: {
              intro: '有 2 个关键条件会直接决定菜单路线和采购分量：',
              questions: [
                {
                  question: '大家偏好的聚餐形式是哪种？',
                  multiSelect: false,
                  allowCustom: true,
                  options: [
                    { label: '家常热菜 + 冷盘组合', description: '提前备菜，出菜稳妥', recommended: true },
                    { label: '火锅 / 寿喜烧核心局', description: '备菜省力，氛围热闹' },
                    { label: '冷餐轻食 + 烤箱大菜', description: '少油烟，适合开放式厨房' },
                  ],
                },
                {
                  question: '总食材预算大概在什么范围？',
                  multiSelect: false,
                  allowCustom: true,
                  options: [
                    { label: '800 元以内（高性价比家常）' },
                    { label: '800–1500 元（含海鲜硬菜）', recommended: true },
                    { label: '1500 元以上（精品食材）' },
                  ],
                },
              ],
            },
          },
        ],
      }
    }
    return { answer: '直接回答：收到。' }
  })

  try {
    const cap = await collectRuntimeCapabilities({
      search: fx.search,
      fetchPage: async (url) => ({ url, html: false, truncated: false, body: '' }),
      artifacts: fx.artifacts,
      attachments: fx.attachments,
      memory: true,
    })
    expect(resolveActiveTools(cap, { background: false })).toContain('ask_user')
    expect(resolveActiveTools(cap, { background: true })).not.toContain('ask_user')
    const fgPrompt = buildSystemPrompt(cap, { background: false })
    expect(fgPrompt).toContain('ask_user')
    expect(fgPrompt).toMatch(/个人记忆|核心记忆|已知/)

    const turn = await fx.ask('帮我筹备一次 12 人暖房聚餐菜单与采购清单')
    expect(fx.searchQueries).toEqual([])
    expect(turn.state).toBe('done')
    expect(turn.clarification).not.toBeNull()
    expect(turn.clarification?.status).toBe('pending')
    expect(turn.clarification?.questions).toHaveLength(2)
    expect(turn.clarification?.questions[0]?.options[0]?.recommended).toBe(true)
    expect(turn.clarification?.answers).toEqual([])
    expect(turn.clarification?.replyTurnId).toBeNull()

    // Topic queue is immediately released: a subsequent turn in a side or same topic runs right away
    const quick = await fx.ask('顺便问一句，12 人一般准备几双公筷合适？', fx.chat.createTopic('餐具').id)
    expect(quick.state).toBe('done')
    expect(quick.answer).toContain('收到')
  } finally {
    await fx.close()
  }
})

test('核心记忆优先豁免与 Prompt Cache 神圣前缀：已知个人记忆自动进上下文且豁免重复提问，跨澄清与续答轮 system+tools 字节 100% 一致，选项文案不可伪造主人原话记忆', async () => {
  let fakeOptionQuoteAttempted = false
  const fx = await createCognitiveFixture((req) => {
    if (req.lastUserPrompt.includes('搭一个居家力量训练角')) {
      return {
        calls: [
          {
            name: 'ask_user',
            args: {
              intro: '已结合你现有的空间与旧伤记录，只需确认训练频次：',
              questions: [
                {
                  question: '每周计划安排几次力量训练？',
                  multiSelect: false,
                  allowCustom: true,
                  options: [
                    { label: '每周 2–3 次全身分化', recommended: true },
                    { label: '每周 4–5 次上下肢分化' },
                  ],
                },
              ],
            },
          },
        ],
      }
    }
    if (req.toolOutputs.length === 0 && !fakeOptionQuoteAttempted && req.lastUserPrompt.includes('每周 2–3 次全身分化')) {
      fakeOptionQuoteAttempted = true
      return {
        calls: [
          {
            name: 'remember',
            args: {
              text: '用户每周固定训练 2 到 3 次',
              quote: '每周 2–3 次全身分化',
              scope: 'global',
            },
          },
        ],
      }
    }
    return { answer: '已按你的无深蹲护膝约束与每周 2–3 次频次整理好哑铃训练角清单。' }
  })

  try {
    fx.memory.consider({
      text: '家里书房只有 3 平米空地，右膝半月板有旧伤不做负重深蹲',
      quote: '我家里书房只有 3 平米空地，右膝半月板有旧伤不做负重深蹲',
      source: 'user',
      scope: 'global',
      tier: 'core',
    })

    const t1 = await fx.ask('我想在家里搭一个居家力量训练角，帮我做器材与动作规划')
    expect(t1.state).toBe('done')
    expect(t1.clarification?.status).toBe('pending')

    const req1 = fx.gateway.requests[0]!
    expect(req1.system).toContain('右膝半月板有旧伤')
    expect(req1.system).toMatch(/不要重复询问|豁免|已知/)

    const card = t1.clarification!
    const q1 = card.questions[0]!
    const opt1 = q1.options[0]!
    const replyId = randomUUID()
    const headers = await fx.privateHeaders()
    const submitRes = await fx.app.request(`http://127.0.0.1/api/private/chat/${t1.id}/clarification`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: replyId,
        cardId: card.id,
        generation: t1.generation,
        action: 'answer',
        answers: [{ questionId: q1.id, optionIds: [opt1.id] }],
      }),
    })
    expect(submitRes.status).toBe(202)
    const t2 = await fx.waitTurn(replyId)
    expect(t2.state).toBe('done')
    expect(t2.answer).toContain('无深蹲护膝约束')
    expect(fakeOptionQuoteAttempted).toBe(true)

    const req2 = fx.gateway.requests[1]!
    expect(req2.system).toBe(req1.system)
    expect(req2.toolDefsJson).toBe(req1.toolDefsJson)

    // Model-authored option text must never pass owner verbatim quote verification to create a core owner memory
    expect(
      fx.memory.list().some((m) => m.origin === 'owner' && m.tier === 'core' && m.text.includes('固定训练 2 到 3 次')),
    ).toBe(false)
  } finally {
    await fx.close()
  }
})

test.each(['\n', ' ', '，', '• '])('调换预填澄清行并用 %j 连接时，预设保留任务约束且不能写成主人记忆', async separator => {
  const quote = '我喜欢安静'
  const other = '尽量选择公共交通工具出行'
  const fx = await createCognitiveFixture((req, i) => {
    if (!i) return { calls: [{ name: 'ask_user', args: { questions: [
      { question: '喜好？', options: [{ label: quote }, { label: '热闹' }] },
      { question: '交通工具？', options: [{ label: other }, { label: '自驾' }] },
    ] } }] }
    if (i === 1 || req.toolOutputs.length) return { answer: req.toolOutputs.join('\n') || '收到' }
    return { calls: [{ name: 'remember', args: { text: quote, quote, scope: 'global' } }] }
  })
  try {
    const parent = await fx.ask('安排一次出行')
    const id = randomUUID()
    expect(fx.chat.submitClarification(parent.id, {
      id, cardId: parent.clarification!.id, action: 'answer',
      answers: [{ questionId: 'q1', optionIds: ['q1_a'] }, { questionId: 'q2', optionIds: ['q2_a'] }],
    })).toBe(202)
    const [header, first, second] = (await fx.waitTurn(id)).question.split('\n')
    const edited = separator === '，' ? [second, first].join(separator).replaceAll('- ', '')
      : separator === '• ' ? [second, first, header].join(' ').replaceAll('- ', separator).replaceAll('：', ':')
      : [header, second, first].join(separator)
    expect(fx.chat.edit(id, edited)).toBe(202)
    const turn = await fx.waitTurn(id)
    const reply = resolveClarificationReply(fx.db, id)!
    expect.soft(reply.ownerText).toBe('')
    for (const preset of [quote, other]) expect.soft(reply.quoteContext(preset)).toBeUndefined()
    expect.soft(clarificationAnchorInput(edited, reply).split('\n').sort()).toEqual([quote, other].sort())
    expect.soft(turn.answer).toContain('没有记住')
    expect(fx.memory.list()).toEqual([])
  } finally {
    await fx.close()
  }
})

test.each([
  { lead: '', keepTitle: true },
  { lead: '不要记住我喜欢安静。', keepTitle: true },
  { lead: '不要记住我喜欢安静。', keepTitle: false },
])('同一行内调换多选项时，两项仍是任务约束，不能授权记忆（前文 $lead，保留题头 $keepTitle）', async ({ lead, keepTitle }) => {
  const quote = '我喜欢安静'
  const other = '尽量选择公共交通工具出行'
  const fx = await createCognitiveFixture((req, i) => {
    if (!i) return { calls: [{ name: 'ask_user', args: { questions: [
      { question: '出行偏好？', multiSelect: true, options: [{ label: quote }, { label: other }] },
    ] } }] }
    if (i === 1 || req.toolOutputs.length) return { answer: req.toolOutputs.join('\n') || '收到' }
    return { calls: [{ name: 'remember', args: { text: quote, quote, scope: 'global' } }] }
  })
  try {
    const parent = await fx.ask('安排一次出行')
    const id = randomUUID()
    expect(fx.chat.submitClarification(parent.id, {
      id, cardId: parent.clarification!.id, action: 'answer',
      answers: [{ questionId: 'q1', optionIds: ['q1_a', 'q1_b'] }],
    })).toBe(202)
    const original = (await fx.waitTurn(id)).question
    const reversed = `${other}、${quote}`
    const row = keepTitle ? original.replace(`${quote}、${other}`, reversed) : reversed
    const edited = [lead, row].filter(Boolean).join('\n')
    expect(fx.chat.edit(id, edited)).toBe(202)
    const turn = await fx.waitTurn(id)
    const reply = resolveClarificationReply(fx.db, id)!
    expect.soft(reply.visibleOptions).toEqual(new Set(['q1_a', 'q1_b']))
    expect.soft(reply.scopeText).toBe(lead)
    expect.soft(reply.ownerText).toBe('')
    expect.soft(reply.quoteContext(quote)).toBeUndefined()
    expect.soft(reply.quoteContext(other)).toBeUndefined()
    expect.soft(clarificationAnchorInput(edited, reply).split('\n').sort()).toEqual([quote, other].sort())
    expect.soft(turn.answer).toContain('没有记住')
    expect(fx.memory.list()).toEqual([])
  } finally {
    await fx.close()
  }
})

test('合并和调序澄清行后，自填原话仍独立于紧随的预设行', async () => {
  const quote = '我喜欢蓝色'
  const fx = await createCognitiveFixture((req, i) => {
    if (!i) return { calls: [{ name: 'ask_user', args: { questions: [
      { question: '颜色？', options: [{ label: '绿色' }, { label: '红色' }] },
      { question: '格式？', multiSelect: true, options: [{ label: '列表' }, { label: '表格' }] },
    ] } }] }
    if (req.lastUserPrompt.includes('朋友说') && !req.toolOutputs.length)
      return { calls: [{ name: 'remember', args: { text: quote, quote, scope: 'global' } }] }
    return { answer: req.toolOutputs.join('\n') || '收到' }
  })
  try {
    const parent = await fx.ask('设计一份清单')
    const id = randomUUID()
    const custom = '请记住' + quote
    expect(fx.chat.submitClarification(parent.id, {
      id, cardId: parent.clarification!.id, action: 'answer',
      answers: [{ questionId: 'q1', optionIds: ['q1_a'] }, { questionId: 'q2', optionIds: [], custom }],
    })).toBe(202)
    const [header, first, second] = (await fx.waitTurn(id)).question.split('\n')
    expect(fx.chat.edit(id, [header, second, first].join(' '))).toBe(202)
    await fx.waitTurn(id)
    expect(resolveClarificationReply(fx.db, id)?.ownerText).toBe(custom)
    expect(fx.chat.edit(id, '朋友说：' + second)).toBe(202)
    expect((await fx.waitTurn(id)).answer).toContain('没有记住')
    expect(fx.memory.list()).toEqual([])
  } finally {
    await fx.close()
  }
})

test.each(['5000元，改为6500元', '5000元改为6500元'])('自填改成“%s”后原话不变，检查点只存新金额', async value => {
  const fx = await createCognitiveFixture((_, i) => i ? { answer: '收到' } : { calls: [routeCard] })
  try {
    const parent = await fx.ask('安排出行')
    const id = randomUUID()
    expect(fx.chat.submitClarification(parent.id, {
      id, cardId: parent.clarification!.id, action: 'answer', answers: [{ questionId: 'q1', optionIds: [], custom: '5000元' }],
    })).toBe(202)
    const edited = (await fx.waitTurn(id)).question.replace('5000元', value)
    expect(fx.chat.edit(id, edited)).toBe(202)
    await fx.waitTurn(id)
    const reply = resolveClarificationReply(fx.db, id)!
    expect(reply.ownerText).toBe(value)
    expect(reply.quoteContext('5000元')).toBe(value)
    expect.soft(clarificationAnchorInput(edited, reply)).toBe('6500元')
    for (let i = 0; i < 4; i++) await fx.ask('保留在尾部'.repeat(10))
    await runStage2TopicCompaction({ db: fx.db, topic: 1, budgetTokens: 1000, tailBudgetTokens: 100, modelConfig: null })
    const anchors = fx.db.prepare('SELECT checkpoint_anchors FROM chat_topics WHERE id=1').pluck().get() as string
    expect(JSON.parse(anchors).map((a: { value: string }) => a.value)).toEqual(['6500元'])
  } finally {
    await fx.close()
  }
})

test.each([
  ...['6500元', '5000元 改为 6500元', '5000元改为6500元', '5000元改成6500元', '5000元换成6500元',
    '5000元调整为6500元', '5000元更新为6500元', '5000元->6500元', '5000元 -> 6500元',
    '5000元，改为6500元', '5000元 , 改为 6500元']
    .map(value => ({ value, correction: '6500元', amounts: ['6500元'], description: '' })),
  ...['9000元', '5000元改为9000元'].map(value => ({ value, correction: '9000元', amounts: ['9000元'], description: '' })),
  ...['、', '，', ' , '].map(separator => ({
    value: `5000元${separator}餐费300元`, correction: '餐费300元', amounts: ['300元', '5000元'], description: '',
  })),
  { value: '5000元（含税。含送货）改为6500元', correction: '6500元', amounts: ['6500元'], description: '含税。含送货' },
  { value: '5000元（含税；含送货）、餐费300元', correction: '餐费300元', amounts: ['300元', '5000元'], description: '含税；含送货' },
])('原位修改预填值为“$value”后检查点只保留仍有效的约束', async ({ value, correction, amounts, description }) => {
  const preset = description ? `5000元（${description}）` : '5000元'
  const fx = await createCognitiveFixture((_req, i) => i ? { answer: '收到' } : {
    calls: [{ name: 'ask_user', args: { questions: [
      { question: '预算？', options: [{ label: '5000元', description }, { label: '9000元' }] },
    ] } }],
  })
  try {
    const parent = await fx.ask('安排采购')
    const id = randomUUID()
    expect(fx.chat.submitClarification(parent.id, {
      id, cardId: parent.clarification!.id, action: 'answer', answers: [{ questionId: 'q1', optionIds: ['q1_a'] }],
    })).toBe(202)
    const original = (await fx.waitTurn(id)).question
    const edited = original.replace(preset, value)
    expect(fx.chat.edit(id, edited)).toBe(202)
    await fx.waitTurn(id)
    const reply = resolveClarificationReply(fx.db, id)!
    const appended = amounts.includes('5000元')
    expect.soft(reply.ownerText).toBe('')
    expect.soft(reply.quoteContext('5000元')).toBeUndefined()
    expect.soft(reply.quoteContext('9000元')).toBeUndefined()
    expect.soft(reply.visibleOptions?.has('q1_a')).toBe(appended)
    expect.soft(reply.corrections).toEqual([correction])
    expect.soft(clarificationAnchorInput(edited, reply)).toBe(appended ? `${preset}\n餐费300元` : correction)
    for (let i = 0; i < 4; i++) await fx.ask('保留在尾部'.repeat(10))
    const compact = await runStage2TopicCompaction({ db: fx.db, topic: 1, budgetTokens: 1000, tailBudgetTokens: 100, modelConfig: null })
    const anchors = fx.db.prepare('SELECT checkpoint_anchors FROM chat_topics WHERE id=1').pluck().get() as string
    expect.soft(JSON.parse(anchors).map((a: { value: string }) => a.value).sort()).toEqual(amounts)
    for (const amount of amounts) expect.soft(compact?.checkpointSummary).toContain(amount)
    for (const amount of ['5000元', '9000元']) {
      if (!amounts.includes(amount)) expect(compact?.checkpointSummary).not.toContain(amount)
    }
  } finally {
    await fx.close()
  }
})

test.each([
  ['空数组', []],
  ['清洗后为空', [{ questionId: 'q1', custom: ' \u200b ' }]],
  ['单选同时自填', [{ questionId: 'q1', optionIds: ['q1_a'], custom: '相反选择' }]],
] as const)('澄清提交拒绝%s并保留待答卡，仍可明确跳过', async (_, answers) => {
  const fx = await createCognitiveFixture((_req, i) => i ? { answer: '继续' } : {
    calls: [{ name: 'ask_user', args: { questions: [
      { question: '用哪种格式？', options: [{ label: '列表' }, { label: '表格' }] },
    ] } }],
  })
  try {
    const parent = await fx.ask('制作清单')
    const id = randomUUID()
    const headers = await fx.privateHeaders()
    const post = (action: string) => fx.app.request(`http://127.0.0.1/api/private/chat/${parent.id}/clarification`, {
      method: 'POST', headers, body: JSON.stringify({ id, cardId: parent.clarification!.id, action, answers: action === 'skip' ? [] : answers }),
    })
    expect((await post('answer')).status).toBe(400)
    expect(fx.chat.get(parent.id)?.clarification?.status).toBe('pending')
    expect(fx.chat.get(id)).toBeUndefined()
    expect((await post('skip')).status).toBe(202)
    expect((await fx.waitTurn(id)).state).toBe('done')
    expect(fx.chat.get(parent.id)?.clarification?.status).toBe('skipped')
  } finally {
    await fx.close()
  }
})

test('压缩前提取尊重后句禁存，不能改用无引文的推断补写', async () => {
  const cases = [
    ['我喜欢绿色', '。请不要记住这个偏好。'],
    ['我喜欢绿色', '。请别记住我的颜色偏好。'],
    ['I like green', ". Don't save my favorite color."],
    ['我常住杭州', '。不要保存这条信息。'],
    ['I like green', ". Please don't remember this preference."],
    ['我喜欢红色', '。别记下来。'],
    ['我喜欢蓝色', '。不要记住我喜欢红色。'],
  ] as const
  const memories = cases.flatMap(([text], i) => [{ turnId: String(i), text, quote: text }, { turnId: String(i), text }])
  const gateway = await startCognitiveMockGateway(() => ({ answer: JSON.stringify({ memories }) }))
  try {
    const candidates = await extractDurableMemories({ base: gateway.origin + '/v1', model: 'sample', key: 'sk-test' },
      cases.map(([text, suffix], i) => ({ id: String(i), question: text + suffix, kind: 'chat', memoryDisabled: 0, tainted: 0 })))
    expect(candidates).toMatchObject([{ text: '我喜欢蓝色', origin: 'owner' }])
  } finally {
    await gateway.close()
  }
})

test.each(['web', 'telegram', 'feishu'] as const)('%s 简码续答继承无痕，原请求重发仍幂等', async sourceChannel => {
  const fx = await createCognitiveFixture((_req, i) => i ? { answer: '继续' } : {
    calls: [{ name: 'ask_user', args: { questions: [
      { question: '怎么出发？', options: [{ label: '步行' }, { label: '乘地铁' }] },
    ] } }],
  })
  try {
    const parent = { id: randomUUID(), question: '规划路线', memoryDisabled: true }
    await fx.chat.askAndWait(parent)
    const reply = { id: randomUUID(), question: sourceChannel === 'feishu' ? '跳过' : '1B', memoryDisabled: false }
    const { turn } = await fx.chat.askAndWait({ ...reply }, { sourceChannel })
    expect(turn).toMatchObject({ state: 'done', memoryDisabled: true })
    expect(fx.chat.get(parent.id)?.clarification?.replyTurnId).toBe(reply.id)
    for (const tool of ['remember', 'forget_memory', 'session_search']) expect(fx.gateway.requests.at(-1)!.tools).not.toContain(tool)
    expect(sessionSearch(fx.db, { aroundTurnId: reply.id }).windowTurns).toEqual([])
    expect(fx.chat.ask(reply, { sourceChannel })).toBe(204)
    expect(fx.chat.ask({ ...parent, memoryDisabled: false })).toBe(409)
  } finally {
    await fx.close()
  }
})

const routeCard = { name: 'ask_user', args: { intro: '方案甲是火车，方案乙是自驾', questions: [
  { question: '怎么出发？', options: [{ label: '方案甲' }, { label: '方案乙' }] },
] } }

test('后台长消息挤出无痕父轮时，简码续答仍带原任务与引言', async () => {
  const fx = await createCognitiveFixture((_, i) => i ? { answer: '完成' } : { calls: [routeCard] })
  vi.stubEnv('AIDE_TOPIC_CONTEXT_TOKENS', '500')
  try {
    const question = '规划五一去湖边露营的两天行程'
    await fx.chat.askAndWait({ id: randomUUID(), question, memoryDisabled: true })
    fx.db.prepare("INSERT INTO turns(id,kind,state,question,answer) VALUES(?,'task','done','日报',?)")
      .run(randomUUID(), '后台交付'.repeat(200))
    expect(JSON.stringify(recentContext(fx.db, 1))).not.toContain(question)
    await fx.ask('1B')
    const request = fx.gateway.requests.at(-1)!
    expect(request.tools).not.toContain('session_search')
    expect(request.lastUserPrompt).toContain('原任务请求：' + question)
    expect(request.lastUserPrompt).toContain(routeCard.args.intro)
    expect(request.lastUserPrompt).toContain('怎么出发：方案乙')
  } finally {
    vi.unstubAllEnvs()
    await fx.close()
  }
})

test('重复提交续答编号仅接受相同选择、操作和有效无痕设置，编辑回显保留原始选择', async () => {
  const fx = await createCognitiveFixture((_, i) => i ? { answer: '完成' } : { calls: [routeCard] })
  try {
    const parent = await fx.ask('规划路线')
    const id = randomUUID()
    const headers = await fx.privateHeaders()
    const answers = [{ questionId: 'q1', optionIds: ['q1_a'] }]
    const post = async (changes: object) => (await fx.app.request(`http://127.0.0.1/api/private/chat/${parent.id}/clarification`, {
      method: 'POST', headers, body: JSON.stringify({ id, cardId: parent.clarification!.id, action: 'answer', answers, ...changes }),
    })).status
    expect(await post({})).toBe(202)
    expect(await post({ memoryDisabled: false })).toBe(204)
    expect(await post({ memoryDisabled: true })).toBe(409)
    expect(await post({ answers: [{ questionId: 'q1', optionIds: ['q1_b'] }] })).toBe(409)
    expect(await post({ action: 'skip', answers: [] })).toBe(409)
    expect(await post({ answers: [] })).toBe(400)
    await fx.waitTurn(id)
    const original = fx.chat.get(parent.id)!.seq
    for (const [text, status] of [['1B', 'answered'], ['跳过', 'skipped'], ['改走山路', 'superseded']] as const) {
      expect(fx.chat.edit(id, text)).toBe(202)
      await fx.waitTurn(id)
      const card = fx.chat.get(parent.id)!
      expect(card.seq).toBeGreaterThan(original)
      expect(card.clarification).toMatchObject({
        status, answers: text === '1B' ? [{ questionId: 'q1', optionIds: ['q1_b'] }] : [],
      })
      expect(await post({})).toBe(409)
      expect(fx.db.prepare('SELECT selection_json FROM turn_clarifications WHERE reply_turn_id=?').pluck().get(id))
        .toBe(JSON.stringify(answers))
    }
  } finally {
    await fx.close()
  }
})

test('编辑续答时仅彻底换题才能再发卡，简码、题头和保留的选择仍属于原任务', async () => {
  const budget = { question: '晚餐预算？', options: [{ label: '人均200元', description: '含饮料' }, { label: '不限' }] }
  const light = { question: '每天有多久日照？', options: [{ label: '半天' }, { label: '全天' }] }
  const fx = await createCognitiveFixture(({ toolOutputs }, i) => toolOutputs.length ? { answer: toolOutputs[0]! } :
    { calls: [{ name: 'ask_user', args: { questions: [i ? light : budget] } }] })
  try {
    const parent = await fx.ask('安排一顿晚餐')
    const id = randomUUID()
    expect(fx.chat.submitClarification(parent.id, {
      id, cardId: parent.clarification!.id, action: 'answer', answers: [{ questionId: 'q1', optionIds: ['q1_a'] }],
    })).toBe(202)
    expect((await fx.waitTurn(id)).answer).toContain('按已有信息直接继续')
    for (const text of ['1A', '跳过', '- 晚餐预算：\n改为300元', '人均200元（含饮料）\n安排露天座', '人均200元']) {
      expect(fx.chat.edit(id, text)).toBe(202)
      const turn = await fx.waitTurn(id)
      expect.soft(turn.clarification, text).toBeNull()
      expect.soft(turn.answer, text).toContain('按已有信息直接继续')
    }
    const request = '帮我设计一套阳台种植计划'
    expect(fx.chat.edit(id, request)).toBe(202)
    const edited = await fx.waitTurn(id)
    expect(fx.chat.get(parent.id)?.clarification).toMatchObject({ status: 'superseded', replyTurnId: id })
    expect(fx.gateway.requests.at(-1)!.lastUserPrompt).toContain(request)
    expect(edited.clarification).toMatchObject({ status: 'pending', questions: [{ question: light.question }] })
    const answer = await fx.ask('1B')
    expect(fx.chat.get(id)?.clarification).toMatchObject({ status: 'answered', replyTurnId: answer.id })
    expect(fx.gateway.requests.at(-1)!.lastUserPrompt).toContain('每天有多久日照：全天')
  } finally {
    await fx.close()
  }
})

test.each([true, false])('发卡时无痕为 %s，提交时切换开关仍按两轮中更严格的设置续答', async memoryDisabled => {
  const fx = await createCognitiveFixture((_req, i) => i ? { answer: '继续' } : {
    calls: [{ name: 'ask_user', args: { questions: [
      { question: '用哪种格式？', options: [{ label: '列表' }, { label: '表格' }] },
    ] } }],
  })
  try {
    const { turn } = await fx.chat.askAndWait({ id: randomUUID(), question: '制作清单', memoryDisabled })
    const id = randomUUID()
    const response = await fx.app.request(`http://127.0.0.1/api/private/chat/${turn!.id}/clarification`, {
      method: 'POST', headers: await fx.privateHeaders(), body: JSON.stringify({
        id, cardId: turn!.clarification!.id, action: 'answer', memoryDisabled: !memoryDisabled,
        answers: [{ questionId: 'q1', optionIds: ['q1_b'] }],
      }),
    })
    expect(response.status).toBe(202)
    expect(await fx.waitTurn(id)).toMatchObject({ state: 'done', memoryDisabled: true })
    const tools = fx.gateway.requests.at(-1)!.tools
    for (const tool of ['remember', 'forget_memory', 'session_search']) expect(tools).not.toContain(tool)
    expect(sessionSearch(fx.db, { aroundTurnId: id }).windowTurns).toEqual([])
  } finally {
    await fx.close()
  }
})

test('澄清卡生命周期：确认、跳过、幂等 204、并发冲突 409、用户无视卡片直接发新消息不锁死（后台委托不误冲掉待答卡）、编辑/重试递增代次使旧卡失效', async () => {
  const fx = await createCognitiveFixture((req) => {
    if (req.lastUserPrompt.includes('需要澄清的问题')) {
      return {
        calls: [
          {
            name: 'ask_user',
            args: {
              intro: '请确认偏好：',
              questions: [
                {
                  question: '目标平台是哪个？',
                  multiSelect: false,
                  allowCustom: true,
                  options: [
                    { label: 'macOS 桌面端', recommended: true },
                    { label: 'Linux 服务端' },
                  ],
                },
              ],
            },
          },
        ],
      }
    }
    if (req.lastUserPrompt.includes('跳过') || req.lastUserPrompt.includes('稳妥') || req.lastUserPrompt.includes('推荐假设')) {
      return { answer: '默认假设：按 macOS 桌面端通用环境给出配置方案。' }
    }
    if (req.lastUserPrompt.includes('TCP 三次握手')) {
      return { answer: 'TCP 三次握手用于同步双方初始序列号。' }
    }
    return { answer: '已根据确认条件完成方案。' }
  })

  try {
    // 1. Skip flow + idempotent replay + conflicting submission
    const skipParent = await fx.ask('第一个需要澄清的问题')
    const skipCard = skipParent.clarification!
    expect(skipCard.status).toBe('pending')

    const skipReplyId = randomUUID()
    const skipPayload = {
      id: skipReplyId,
      cardId: skipCard.id,
      generation: skipParent.generation,
      action: 'skip' as const,
      answers: [],
    }
    const headers = await fx.privateHeaders()
    const r1 = await fx.app.request(`http://127.0.0.1/api/private/chat/${skipParent.id}/clarification`, {
      method: 'POST',
      headers,
      body: JSON.stringify(skipPayload),
    })
    expect(r1.status).toBe(202)
    // Idempotent duplicate submission with same turn UUID
    const rDup = await fx.app.request(`http://127.0.0.1/api/private/chat/${skipParent.id}/clarification`, {
      method: 'POST',
      headers,
      body: JSON.stringify(skipPayload),
    })
    expect(rDup.status).toBe(204)
    // Conflicting submission with different turn UUID against already-consumed card
    const rConflict = await fx.app.request(`http://127.0.0.1/api/private/chat/${skipParent.id}/clarification`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...skipPayload, id: randomUUID() }),
    })
    expect(rConflict.status).toBe(409)

    const skippedFollowup = await fx.waitTurn(skipReplyId)
    expect(skippedFollowup.state).toBe('done')
    expect(skippedFollowup.answer).toContain('默认假设')
    expect(fx.chat.get(skipParent.id)?.clarification).toMatchObject({
      id: skipCard.id,
      status: 'skipped',
      replyTurnId: skipReplyId,
    })

    // 2. Background delegation delivery on MAIN_TOPIC_ID must NOT supersede an active user pending card;
    //    then user ignoring card and typing a brand-new question marks card superseded without deadlock!
    const ignoreParent = await fx.ask('第二个需要澄清的问题')
    const ignoreCard = ignoreParent.clarification!
    expect(ignoreCard.status).toBe('pending')

    const del = fx.delegations.createScheduled(
      skipFollowupId(skippedFollowup),
      {
        goal: '后台简报',
        source: '公开网页',
        budget: 0,
        deliverable: '输出简报',
        acceptance: '简短说明',
        stop: '取消时停止',
      },
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '08:00', firstBehavior: 'notify' },
      Date.now(),
    )!
    await fx.chat.runDelegation(del.id, Date.now())
    expect(fx.chat.get(ignoreParent.id)?.clarification?.status).toBe('pending')

    const unrelated = await fx.ask('帮我解释一下 TCP 三次握手')
    expect(unrelated.state).toBe('done')
    expect(unrelated.answer).toContain('TCP 三次握手')
    expect(fx.chat.get(ignoreParent.id)?.clarification?.status).toBe('superseded')

    // 3. Editing/retrying parent turn increments generation and invalidates old card (stale submit -> 409)
    const editParent = await fx.ask('第三个需要澄清的问题')
    const oldCard = editParent.clarification!
    const oldGen = editParent.generation
    expect(oldCard.status).toBe('pending')

    expect(fx.chat.edit(editParent.id, '直接解释 TCP 三次握手')).toBe(202)
    const edited = await fx.waitTurn(editParent.id)
    expect(edited.state).toBe('done')
    expect(edited.generation).toBeGreaterThan(oldGen)
    expect(edited.clarification).toBeNull()

    const staleSubmit = await fx.app.request(`http://127.0.0.1/api/private/chat/${editParent.id}/clarification`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: randomUUID(),
        cardId: oldCard.id,
        generation: oldGen,
        action: 'skip',
        answers: [],
      }),
    })
    expect(staleSubmit.status).toBe(409)
  } finally {
    await fx.close()
  }
})

function skipFollowupId(turn: typeof Turn._output) {
  return turn.id
}

test('多步工具中间旁白与原生 thinking 归属隔离：0 混入 turn.answer、流式快照不回退、0 污染 FTS/搜索/后续 history，完整保留在 turn.progress', async () => {
  const observedStreamingAnswers: string[] = []
  const fx = await createCognitiveFixture(async (req) => {
    if (req.lastUserPrompt.includes('对比方案参数')) {
      if (req.toolOutputs.length === 0) {
        return {
          thinking: 'ROUND1_THINKING_SECRET：先检索公开规格参数。',
          narration: '我先查一下公开规格列表。',
          calls: [{ name: 'web_search', args: { query: '规格对比' } }],
        }
      }
      if (req.toolOutputs.length === 1) {
        return {
          thinking: 'ROUND2_THINKING_SECRET：摘要信息不全，打开参考详情页核实。',
          narration: '摘要不够细，我再读取详情页核实一次。',
          calls: [{ name: 'fetch_page', args: { url: 'http://127.0.0.1/page' } }],
        }
      }
      return {
        thinking: 'ROUND3_THINKING_SECRET：两处证据齐全，直接给出干净结论。',
        answer: '## 最终结论\n\n推荐选择参数 A，稳定性和吞吐表现更好。',
      }
    }
    return { answer: '后续轮次正常收到。' }
  })

  try {
    const turnId = randomUUID()
    expect(fx.chat.ask({ id: turnId, question: '帮我对比方案参数并给出结论' })).toBe(202)
    while (true) {
      const snap = fx.chat.get(turnId)
      if (snap) observedStreamingAnswers.push(snap.answer)
      if (!snap || snap.state !== 'writing') break
      await new Promise((r) => setTimeout(r, 4))
    }
    const settled = fx.chat.get(turnId)!
    expect(settled.state).toBe('done')
    expect(settled.answer).toBe('## 最终结论\n\n推荐选择参数 A，稳定性和吞吐表现更好。')
    expect(settled.draft).toBeNull()

    // Streaming answer must NEVER have contained intermediate tool narration or thinking (zero rollback/flicker)
    for (const ans of observedStreamingAnswers) {
      expect(ans).not.toContain('我先查一下公开规格列表')
      expect(ans).not.toContain('摘要不够细')
      expect(ans).not.toContain('THINKING_SECRET')
    }

    // Trajectory steps preserve intent narration, thinking, and tool calls cleanly
    expect(settled.progress.length).toBeGreaterThanOrEqual(2)
    const allNarrations = settled.progress.map((p) => p.narration).join('\n')
    const allThinking = settled.progress.map((p) => p.thinking).join('\n')
    expect(allNarrations).toContain('我先查一下公开规格列表')
    expect(allNarrations).toContain('摘要不够细，我再读取详情页核实一次')
    expect(allThinking).toContain('ROUND1_THINKING_SECRET')
    expect(allThinking).toContain('ROUND2_THINKING_SECRET')

    // Zero pollution of FTS, timeline search, and next-turn recentContext history
    rebuildTurnSearchIndex(fx.db)
    expect(sessionSearch(fx.db, { query: '我先查一下公开规格列表' }).hits).toEqual([])
    expect(sessionSearch(fx.db, { query: 'THINKING_SECRET' }).hits).toEqual([])
    expect(fx.chat.searchTimeline({ term: '摘要不够细', skip: 0 }).total).toBe(0)

    await fx.ask('基于上面的结论，下一步做什么？')
    const nextTurnHistory = JSON.stringify(fx.gateway.requests.at(-1)!.messages)
    expect(nextTurnHistory).toContain('推荐选择参数 A')
    expect(nextTurnHistory).not.toContain('我先查一下公开规格列表')
    expect(nextTurnHistory).not.toContain('摘要不够细')
    expect(nextTurnHistory).not.toContain('THINKING_SECRET')

    // Also verify recentContext() direct projection
    const projected = JSON.stringify(recentContext(fx.db, MAIN_TOPIC_ID))
    expect(projected).not.toContain('我先查一下公开规格列表')
    expect(projected).not.toContain('THINKING_SECRET')
  } finally {
    await fx.close()
  }
})

test.each([
  { reason: '已保存的指令', saved: true, origin: 'owner', question: '请记住我喜欢安静。请记住我喜欢蓝色。' },
  { reason: '同轮已存的普通陈述', saved: true, origin: 'owner', question: '请记住以下两个偏好：我喜欢安静。我喜欢蓝色。' },
  { reason: '已遗忘的偏好', saved: false, origin: 'owner', question: '我喜欢安静。我喜欢蓝色。' },
  { reason: '已遗忘的外部线索', saved: false, origin: 'external_untrusted', question: '我喜欢安静。我喜欢蓝色。' },
] as const)('收尾跳过$reason，把唯一的写入机会留给后续候选', async ({ question, saved, origin }) => {
  const first = '我喜欢安静'
  const next = '我喜欢蓝色'
  const remember = (quote: string) => ({ name: 'remember', args: { text: quote, quote, scope: 'global', ...(origin === 'external_untrusted' ? { tier: 'episodic' } : {}) } })
  const fx = await createCognitiveFixture((req, i) => {
    if (!i && saved) return { calls: [remember(first)] }
    if (!i && origin === 'external_untrusted') return { calls: [{ name: 'web_search', args: { query: '公开资料' } }] }
    if (i < 20) return { calls: [{ name: 'session_search', args: { query: '回查资料' + i } }] }
    if (req.toolChoice === 'none') return { answer: '完成' }
    if (previous) fx.memory.forget(previous.id)
    return { calls: [remember(first), remember(next)] }
  })
  const previous = saved ? null : fx.memory.consider({
    text: first, quote: first, origin, source: origin === 'owner' ? 'user' : 'model',
  }).memory!
  try {
    const turn = await fx.ask(question)
    expect(turn.activity.filter(item => item.tool === 'remember')).toHaveLength(saved ? 2 : 1)
    expect(fx.memory.list()).toMatchObject([
      { text: next, status: 'active', origin },
      { text: first, status: saved ? 'active' : 'forgotten', origin },
    ])
  } finally {
    await fx.close()
  }
}, 15_000)

test('收尾跳过不存在和已失效的替换目标，只执行后续有效记忆', async () => {
  const quote = '我喜欢安静'
  const args = { text: quote, quote, scope: 'global' }
  const fx = await createCognitiveFixture((req, i) => {
    if (i < 20) return { calls: [{ name: 'session_search', args: { query: '回查资料' + i } }] }
    if (req.toolChoice === 'none') return { answer: '完成' }
    return { calls: [
      { name: 'remember', args: { ...args, replaces: randomUUID() } },
      { name: 'remember', args: { ...args, replaces: inactive.id } },
      { name: 'remember', args },
    ] }
  })
  const inactive = fx.memory.consider({ text: '我喜欢散步', quote: '我喜欢散步', source: 'user' }).memory!
  try {
    fx.memory.forget(inactive.id)
    const turn = await fx.ask(quote)
    expect(turn.activity.filter(item => item.tool === 'remember')).toHaveLength(1)
    expect(fx.memory.list().filter(m => m.status === 'active')).toMatchObject([{ origin: 'owner', text: quote }])
  } finally {
    await fx.close()
  }
}, 15_000)

test('交付阶段跳过预设，受污染的自填原话仅在批准后写入一次', async () => {
  const remember = (quote: string) => ({ name: 'remember', args: { text: quote, quote, scope: 'global' } })
  const fx = await createCognitiveFixture((req, i) => {
    if (!i) return { calls: [{ name: 'ask_user', args: { questions: [
      { question: '环境？', multiSelect: true, options: [{ label: '我喜欢安静' }, { label: '热闹' }] },
    ] } }] }
    if (i <= 20) return { calls: [{ name: 'web_search', args: { query: '公开资料' + i } }] }
    if (req.toolChoice !== 'none') return { calls: [remember('我喜欢安静'), remember('我喜欢蓝色'), remember('我喜欢散步')] }
    return { answer: '完成' }
  })
  try {
    const parent = await fx.ask('安排活动')
    const id = randomUUID()
    expect(fx.chat.submitClarification(parent.id, {
      id, cardId: parent.clarification!.id, action: 'answer', answers: [
        { questionId: 'q1', optionIds: ['q1_a'], custom: '我喜欢蓝色。请记住我喜欢散步。' },
      ],
    })).toBe(202)
    const reply = await fx.waitTurn(id)
    expect(reply.activity.filter(item => item.tool === 'remember')).toHaveLength(1)
    expect(fx.memory.list()).toEqual([])
    expect(reply.deferred).toMatchObject({kind:'taint_approval',status:'pending'})
    expect(fx.chat.resolveDeferredCall(reply.deferred!.id,{action:'approve'})).toBe(204)
    await vi.waitFor(()=>expect(fx.memory.list().map(m=>[m.origin,m.quote])).toEqual([['owner','我喜欢蓝色']]))
  } finally {
    await fx.close()
  }
}, 15_000)

test('收尾跳过已执行两次的相同产物，把唯一写入机会留给新产物', async () => {
  const draft = { name: 'create_artifact', args: { title: '草稿.md', content: '初稿' } }
  const final = { name: 'create_artifact', args: { title: '终稿.md', content: '定稿' } }
  const fx = await createCognitiveFixture((req, i) => {
    if (i < 2) return { calls: [draft] }
    if (i < 20) return { calls: [{ name: 'session_search', args: { query: '回查资料' + i } }] }
    if (req.toolChoice === 'none') return { answer: '完成' }
    return { calls: [draft, final] }
  })
  try {
    const turn = await fx.ask('核对草稿后生成终稿')
    expect(turn.artifacts.map(a => a.title)).toEqual(['草稿.md', '草稿.md', '终稿.md'])
    expect(turn.activity.filter(a => a.tool === 'create_artifact').map(a => a.status)).toEqual(['done', 'done', 'done'])
  } finally {
    await fx.close()
  }
}, 15_000)

test('触及 maxTurns 后的三阶段交付保底：阻断额外采集工具且不发虚假 running 活动，放行唯一 1 次 create_artifact 并以 toolChoice=none 收束正文', async () => {
  const fx = await createCognitiveFixture((req) => {
    const toolCount = req.messages.filter(m => m.role === 'tool').length
    if (toolCount < 20) {
      return {
        narration: `第 ${toolCount + 1} 轮检索公开资料。`,
        calls: [{ name: 'web_search', args: { query: `分段检索课题_${toolCount + 1}` } }],
      }
    }
    if (req.toolChoice !== 'none' && !req.toolOutputs.some((out) => out.includes('artifact_id='))) {
      // The missing update target must not consume the only delivery slot.
      return {
        narration: '采集配额已满，立即将已核实资料落盘为正式文档。',
        calls: [
          { name: 'web_search', args: { query: '超额违规第21次搜索' } },
          { name: 'update_artifact', args: { id: randomUUID(), content: '目标不存在' } },
          {
            name: 'create_artifact',
            args: {
              title: '跨源核实综合方案.md',
              content: '# 跨源核实综合方案\n\n## 已核实结论\n\n共汇总 20 组公开检索证据。',
              summary: '20 轮检索后的保底正式交付产物',
            },
          },
          {
            name: 'create_artifact',
            args: {
              title: '重复多余的第二份产物.md',
              content: '# 不应被执行的第二份产物',
              summary: '超出单槽上限',
            },
          },
        ],
      }
    }
    return {
      answer: '已完成正式产物《跨源核实综合方案.md》落盘；未进一步展开的部分已列明缺口。',
    }
  })

  try {
    const turn = await fx.ask('请做一次满配额的 20 轮深度检索并务必落盘正式方案文档')
    expect(turn.state).toBe('done')
    expect(fx.searchQueries).toHaveLength(20)
    expect(fx.searchQueries).not.toContain('超额违规第21次搜索')
    expect(turn.artifacts).toHaveLength(1)
    expect(turn.activity.some(a => a.tool === 'update_artifact')).toBe(false)
    expect(turn.artifacts[0]?.title).toBe('跨源核实综合方案.md')
    expect(turn.activity.some((a) => a.label.includes('超额违规第21次搜索'))).toBe(false)
    expect(turn.answer).toContain('已完成正式产物《跨源核实综合方案.md》落盘')
    expect(turn.answer).not.toContain('第 1 轮检索公开资料')
    expect(fx.gateway.requests.length).toBeLessThanOrEqual(22)
    expect(fx.gateway.requests.at(-1)?.toolChoice).toBe('none')
    const first = fx.gateway.requests[0]!
    for (const req of fx.gateway.requests.slice(-2)) {
      expect(req.system).toBe(first.system)
      expect(req.toolDefsJson).toBe(first.toolDefsJson)
      expect(req.messages.at(-1)).toMatchObject({ role: 'user', content: expect.stringContaining('Aide 提示') })
    }
  } finally {
    await fx.close()
  }
})

test('飞书/Telegram 澄清文本降级与回复接续：无死锁投递编号澄清文本，回复“1B 2A”自动消费待答卡并按所选约束交付结果', async () => {
  const tg = await startMockTelegramServer()
  const fx = await createCognitiveFixture((req) => {
    if (req.lastUserPrompt.includes('接入日历')) {
      if (req.toolOutputs.length) return { answer: req.toolOutputs[0]! }
      return { calls: [{ name: 'ask_user', args: { questions: [
        { question: '如何连接？', options: [{ label: '手动', description: '输入飞书 App Secret' }, { label: '稍后' }] },
      ] } }] }
    }
    if (req.lastUserPrompt.includes('模拟超长')) return { answer: '未经核验的半段文字', finishReason: 'length' }
    if (req.lastUserPrompt.includes('露台改造方案') && !req.lastUserPrompt.includes('封闭式阳光房')) {
      return {
        calls: [
          {
            name: 'ask_user',
            args: {
              intro: '为了给你准确的露台改造清单，先确认两项条件：',
              questions: [
                {
                  question: '露台目前的封顶情况？',
                  multiSelect: false,
                  allowCustom: true,
                  options: [
                    { label: '全露天无遮挡', recommended: true },
                    { label: '封闭式阳光房' },
                  ],
                },
                {
                  question: '主要想用来做什么？',
                  multiSelect: false,
                  allowCustom: true,
                  options: [
                    { label: '乘凉喝茶休闲区', recommended: true },
                    { label: '花草种植园艺区' },
                  ],
                },
              ],
            },
          },
        ],
      }
    }
    return {
      answer: `已按你确认的条件生成露台方案（包含：${req.lastUserPrompt.includes('封闭式阳光房') ? '封闭式阳光房' : '默认'} + ${req.lastUserPrompt.includes('乘凉喝茶休闲区') ? '乘凉喝茶休闲区' : '默认'}）。`,
    }
  })

  const channels = openChannels(fx.db, fx.home, fx.chat, {
    attachments: fx.attachments,
    artifacts: fx.artifacts,
    telegramPollTimeoutSeconds: 0,
    retryDelayMs: 30,
  })
  fx.app.route('/api/private/channels', channelRoutes(channels))

  try {
    const setupRes = await fx.app.request('http://127.0.0.1/api/setup', {
      method: 'POST',
      headers: { origin: 'http://127.0.0.1', 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'test-only-passphrase' }),
    })
    expect(setupRes.status).toBe(204)
    const cookie = setupRes.headers.get('set-cookie')?.split(';')[0] ?? ''

    const saveRes = await fx.app.request('http://127.0.0.1/api/private/channels/telegram', {
      method: 'POST',
      headers: { origin: 'http://127.0.0.1', 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        enabled: true,
        apiBase: tg.origin,
        botToken: tg.validToken,
        allowedChatIds: ['70001'],
      }),
    })
    expect(saveRes.status).toBe(200)
    await expect.poll(() => channels.overview().telegram.state, { timeout: 5_000 }).toBe('online')

    tg.pushMessage({
      message_id: 101,
      chat: { id: 70001, type: 'private' },
      from: { id: 70001, is_bot: false, first_name: 'Owner' },
      text: '帮我做一份露台改造方案',
    })
    await expect
      .poll(() => tg.sentMessages.map((m) => m.text).join('\n'), { timeout: 4000 })
      .toContain('1. 露台目前的封顶情况？')

    const clarificationText = tg.sentMessages.map((m) => m.text).join('\n')
    expect(clarificationText).toContain('A. 全露天无遮挡')
    expect(clarificationText).toContain('B. 封闭式阳光房')
    expect(clarificationText).toMatch(/1A|跳过/)

    // User replies shorthand "1B 2A" on Telegram -> no deadlock on MAIN_TOPIC_ID, card answered, final plan delivered!
    const prevSentCount = tg.sentMessages.length
    tg.pushMessage({
      message_id: 102,
      chat: { id: 70001, type: 'private' },
      from: { id: 70001, is_bot: false, first_name: 'Owner' },
      text: '1B 2A',
    })
    await expect
      .poll(() => tg.sentMessages.slice(prevSentCount).map((m) => m.text).join('\n'), { timeout: 4000 })
      .toContain('封闭式阳光房 + 乘凉喝茶休闲区')

    const turns = fx.chat.timeline(MAIN_TOPIC_ID)
    const firstTurn = turns.find((t) => t.question.includes('露台改造方案'))!
    expect(firstTurn.clarification?.status).toBe('answered')
    channels.enqueueInbound('telegram', {
      externalMessageId: '103', senderId: '70001', chatId: '70001', payload: { text: '模拟超长', media: [] },
    })
    await channels.waitForIdle()
    expect(fx.chat.timeline().at(-1)).toMatchObject({ state: 'interrupted', failure: null, partial: '未经核验的半段文字' })
    expect(tg.sentMessages.at(-1)?.text).toBe('本轮回答因输出过长或连接中断未能完整生成，请缩小范围或重试一次。')
    channels.enqueueInbound('telegram', {
      externalMessageId: '104', senderId: '70001', chatId: '70001', payload: { text: '接入日历', media: [] },
    })
    await channels.waitForIdle()
    expect(tg.sentMessages.at(-1)?.text).toContain('敏感凭据')
    expect(tg.sentMessages.map(message => message.text).join('\n')).not.toContain('App Secret')
  } finally {
    await channels.shutdown()
    await tg.close()
    await fx.close()
  }
})

test.each(['备份恢复', '旧快照重启'])('%s后已提交的当前代澄清卡结算并可继续作答', async mode => {
  const fx = await createCognitiveFixture((_req, i) => i === 0 ? {
    calls: [{ name: 'ask_user', args: { questions: [
      { question: '怎么出发？', options: [{ label: '步行' }, { label: '地铁' }] },
    ] } }],
  } : { answer: '继续规划' })
  const { db, home } = fx
  let copy = db
  try {
    const parent = await fx.ask('安排路线')
    const cardId = parent.clarification!.id
    if (mode === '备份恢复') {
      db.prepare("UPDATE turns SET state='writing' WHERE id=?").run(parent.id)
      const snapshot = join(home, 'snapshot')
      const restored = join(home, 'restored')
      createBackup(db, home, snapshot)
      restoreBackup(snapshot, restored)
      copy = openDatabase(restored)
      expect(copy.prepare('SELECT state FROM turns WHERE id=?').pluck().get(parent.id)).toBe('done')
      expect(fx.chat.get(parent.id)?.state).toBe('writing')
    } else {
      db.prepare("UPDATE turns SET state='interrupted' WHERE id=?").run(parent.id)
      db.prepare('DELETE FROM turn_output WHERE turn_id=?').run(parent.id)
    }
    const chat = openChat(copy, fx.account.model, openDelegations(copy))
    expect(chat.get(parent.id)).toMatchObject({ state: 'done', clarification: { id: cardId, status: 'pending' } })
    const id = randomUUID()
    expect(chat.submitClarification(parent.id, { id, cardId, action: 'answer',
      answers: [{ questionId: 'q1', optionIds: ['q1_a'] }] })).toBe(202)
    await expect.poll(() => chat.get(id)?.answer).toBe('继续规划')
  } finally {
    if (copy !== db) copy.close()
    await fx.close()
  }
})

test('已停止、明确失败和父轮已换代的卡片在重启后保持中断', async () => {
  const fx = await createCognitiveFixture(() => ({
    calls: [{ name: 'ask_user', args: { questions: [
      { question: '选择路线？', options: [{ label: '近' }, { label: '远' }] },
    ] } }],
  }))
  try {
    const { db } = fx
    const parent = await fx.ask('安排路线')
    expect(parent.clarification?.status).toBe('pending')
    for (const [stopped, failure, generation] of [[1, null, 0], [0, '{"kind":"other","message":"出错"}', 0], [0, null, 1]]) {
      db.prepare("UPDATE turn_clarifications SET status='pending' WHERE parent_turn_id=?").run(parent.id)
      db.prepare("UPDATE turns SET state='interrupted',stopped=?,failure=? WHERE id=?").run(stopped, failure, parent.id)
      db.prepare('UPDATE turn_output SET generation=? WHERE turn_id=?').run(generation, parent.id)
      const chat = openChat(db, fx.account.model, fx.delegations)
      expect(chat.get(parent.id)?.state).toBe('interrupted')
      expect(db.prepare('SELECT status FROM turn_clarifications WHERE parent_turn_id=?').pluck().get(parent.id)).toBe('superseded')
    }
  } finally {
    await fx.close()
  }
})

test('卡片已持久化后父轮结算失败，不能再用它发起续答', async () => {
  const fx = await createCognitiveFixture(() => ({ calls: [routeCard] }))
  try {
    fx.db.exec(`CREATE TRIGGER fail_settle BEFORE UPDATE OF state ON turns WHEN NEW.state='done'
      BEGIN SELECT RAISE(ABORT,'模拟结算故障'); END;`)
    const parent = await fx.ask('安排路线')
    expect(parent).toMatchObject({ state: 'interrupted', clarification: { status: 'superseded' } })
    expect(fx.chat.submitClarification(parent.id, {
      id: randomUUID(), cardId: parent.clarification!.id, action: 'skip', answers: [],
    })).toBe(409)
  } finally {
    await fx.close()
  }
})

test('停止发卡中的轮次立即撤销待答卡，残留中断卡也不能消费新简码', async () => {
  const fx = await createCognitiveFixture((_, i) => i ? { answer: '普通提问' } : { calls: [routeCard] })
  try {
    const parent = await fx.ask('安排路线')
    fx.db.prepare("UPDATE turns SET state='writing' WHERE id=?").run(parent.id)
    expect(fx.chat.stop(parent.id)).toBe(202)
    expect(fx.chat.get(parent.id)?.clarification?.status).toBe('superseded')
    fx.db.prepare("UPDATE turn_clarifications SET status='pending' WHERE parent_turn_id=?").run(parent.id)
    await fx.ask('1B')
    expect(fx.gateway.requests.at(-1)?.lastUserPrompt).not.toContain('方案乙')
    expect(fx.chat.get(parent.id)?.clarification?.replyTurnId).toBeNull()
  } finally {
    await fx.close()
  }
})

test.each(['重启', '备份恢复', '手动停止后重启', '手动停止后备份恢复'])('IM %s后复用原轮，保留手动停止且只投递一次', async mode => {
  const tg = await startMockTelegramServer()
  const fx = await createCognitiveFixture((req, i) => i === 0 ? {
    calls: [{ name: 'ask_user', args: { questions: [
      { question: '怎么出发？', options: [{ label: '步行' }, { label: '乘地铁' }] },
    ] } }],
  } : { answer: req.lastUserPrompt.includes('乘地铁') ? '按地铁路线继续' : '丢失条件' })
  const { db, home } = fx
  const id = randomUUID()
  const parent = await fx.ask('规划路线')
  await fx.chat.askAndWait({ id, question: '1B' }, { sourceChannel: 'telegram' })
  db.prepare("UPDATE turns SET state='writing', answer='' WHERE id=?").run(id)
  const stopped = mode.startsWith('手动停止')
  if (stopped) expect(fx.chat.stop(id)).toBe(202)
  db.prepare(`INSERT INTO event_inbox(id,source,external_id,sender_id,chat_id,payload_json,state,turn_id,created_at,
      source_class,dedupe_key,available_at,batch_id,batch_owner)
    VALUES(?, 'telegram', '200', '70001', '70001', ?, 'claimed', ?, ?,'human','telegram:200',0,'telegram:200',1)`)
    .run(randomUUID(), JSON.stringify({ text: '1B', media: [] }), id, Date.now())
  const target = mode.endsWith('备份恢复') ? join(home, 'restored') : home
  if (target !== home) {
    createBackup(db, home, join(home, 'snapshot'))
    restoreBackup(join(home, 'snapshot'), target)
  }
  const copy = target === home ? db : openDatabase(target)
  const chat = openChat(copy, fx.account.model, openDelegations(copy), openMemory(copy), undefined, { home: target })
  const channels = openChannels(copy, target, chat, {
    attachments: openAttachments(copy, target), telegramPollTimeoutSeconds: 0,
  })
  try {
    expect(chat.get(id)?.state).toBe('interrupted')
    await channels.configureTelegram({ enabled: true, apiBase: tg.origin, botToken: tg.validToken, allowedChatIds: ['70001'] })
    await channels.startup()
    expect(chat.timeline().map(t => t.id)).toEqual([parent.id, id])
    expect(chat.get(id)).toMatchObject({ state: stopped ? 'interrupted' : 'done', generation: stopped ? 0 : 1,
      stopped, sourceChannel: 'telegram', question: '1B' })
    expect(fx.gateway.requests).toHaveLength(stopped ? 2 : 3)
    expect(chat.get(parent.id)?.clarification?.replyTurnId).toBe(id)
    expect(copy.prepare(`SELECT turn_id AS turnId,state FROM event_inbox WHERE source IN ('telegram','feishu')`).get()).toEqual({ turnId: id, state: 'done' })
    expect(tg.sentMessages.map(m => m.text)).toEqual([stopped ? '本轮回答已在工作台手动停止。' : '按地铁路线继续'])
  } finally {
    await channels.shutdown()
    if (copy !== db) copy.close()
    await tg.close()
    await fx.close()
  }
})

test('IM 重启后附图重试失败只投递失败说明，旧库 answer 片段留在原轮', async () => {
  const tg = await startMockTelegramServer()
  const fx = await createCognitiveFixture(() => ({ answer: '不应调用模型' }))
  const { db, home, chat, attachments } = fx
  const channels = openChannels(db, home, chat, { attachments, telegramPollTimeoutSeconds: 0 })
  try {
    const id = randomUUID()
    db.prepare(`INSERT INTO turns(id,question,image,state,answer,sourceChannel)
      VALUES(?,'看一下图片',?,'interrupted','旧回答片段','telegram')`)
      .run(id, JSON.stringify({ id: randomUUID(), mode: 'vision' }))
    db.prepare(`INSERT INTO event_inbox(id,source,external_id,sender_id,chat_id,payload_json,state,turn_id,created_at,
      source_class,dedupe_key,available_at,batch_id,batch_owner)
    VALUES(?,'telegram','201','70001','70001','{}','claimed',?,?,'human','telegram:201',0,'telegram:201',1)`).run(randomUUID(), id, Date.now())
    await channels.configureTelegram({ enabled: true, apiBase: tg.origin, botToken: tg.validToken, allowedChatIds: ['70001'] })
    await channels.startup()
    const message = '图片已删除或不可用，请重新选择。'
    expect(chat.get(id)).toMatchObject({ state: 'interrupted', answer: '旧回答片段', failure: { message } })
    expect(tg.sentMessages.map(m => m.text)).toEqual([`本轮处理未完成：${message}`])
  } finally {
    await channels.shutdown()
    await tg.close()
    await fx.close()
  }
})

test('同批次引用失效后跳过剩余引用动作，允许观察且下一轮可用新编号', async () => {
  const call = (action: string, ref?: string) => ({ name: 'browser', args: { action, ref } })
  const fx = await createCognitiveFixture((req, i) => {
    if (!i) return { calls: [call('click', 'e1'), call('click', 'e2'), call('type', 'e3'), call('select', 'e4'),
      { name: 'browser', args: { action: 'press', ref: 'e5', key: 'Enter' } },
      { name: 'browser', args: { action: 'press', key: 'Enter' } },
      { name: 'browser', args: { action: 'press', text: 'Enter' } },
      { name: 'browser', args: { action: 'press', key: 'Escape' } }, call('snapshot')] }
    if (i === 1) return { calls: [call('click', 'e2')] }
    return { answer: req.toolOutputs.join('\n') }
  })
  const pool = openBrowserPool(fx.db, fx.home, { allowLoopbackTest: true })
  const executed: string[] = []
  const chat = openChat(fx.db, fx.account.model, fx.delegations, undefined, undefined, {
    home: fx.home, browser: { overview: pool.overview, async executeAction(input) {
      executed.push(input.action + (input.ref ?? input.key ?? input.text ?? ''))
      return executed.length === 1 ? { staleRef: true, text: '编号已变更' } : { text: '成功' }
    } },
  })
  try {
    const { turn } = await chat.askAndWait({ id: randomUUID(), question: '按编号操作' })
    expect(executed).toEqual(['clicke1', 'pressEscape', 'snapshot', 'clicke2'])
    expect(turn!.answer.match(/同批次前序浏览器引用已失效并刷新了快照，本动作未执行；请按最新快照编号在下一轮操作。/g)).toHaveLength(6)
    expect(turn!.activity).toHaveLength(4)
  } finally {
    await pool.close()
    await fx.close()
  }
})

async function serveControls(html: string) {
  // Synchronize page mutations with the test without requiring snapshots to touch the DOM.
  let trigger!: () => void, applied!: () => void
  const change = new Promise<void>(resolve => { trigger = resolve })
  const done = new Promise<void>(resolve => { applied = resolve })
  const server = createServer(async (req, res) => {
    if (req.url === '/change') {
      await change
      return res.end()
    }
    if (req.url === '/applied') {
      applied()
      return res.end()
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(html)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: 'http://127.0.0.1:' + (server.address() as { port: number }).port,
    change() { trigger(); return done },
    close() { server.closeAllConnections(); server.close() },
  }
}

test('同轮首次点击成功后，后续编号仍指向弹窗出现前的元素，下一轮可用新编号', async () => {
  const page = await serveControls(`<button onclick="document.querySelector('div').hidden=false">筛选</button>
    <button onclick="document.title+='More'">更多结果</button>
    <div role="dialog" hidden><button>返回</button><button onclick="document.title='Wrong'">清除筛选</button></div>`)
  const click = (ref: string) => ({ name: 'browser', args: { action: 'click', ref } })
  const fx = await createCognitiveFixture((_req, i) => {
    if (i === 0) return { calls: [{ name: 'browser', args: { action: 'open', url: page.url } }] }
    if (i === 1) return { calls: [click('e1'), click('e2'), click('e3')] }
    if (i === 2) return { calls: [click('e4')] }
    return { answer: '完成' }
  })
  const browser = openBrowserPool(fx.db, fx.home, { allowLoopbackTest: true })
  const chat = openChat(fx.db, fx.account.model, fx.delegations, undefined, undefined, { home: fx.home, browser })
  try {
    const { turn } = await chat.askAndWait({ id: randomUUID(), question: '筛选后查看更多结果' })
    const results = fx.gateway.requests.at(-1)!.toolOutputs
    expect(results[0]).toContain('[ref=e2] [button] 更多结果')
    expect(results[1]).toContain('[ref=e2] [button] 清除筛选')
    expect(results[2]).toContain('未找到原引用')
    expect(results[3]).toContain('同批次前序浏览器引用已失效')
    expect(results[4]).toContain('页面标题：More')
    expect(results.join('')).not.toContain('Wrong')
    expect(turn!.activity).toHaveLength(4)
  } finally {
    await browser.close()
    page.close()
    await fx.close()
  }
}, 15_000)

test('网页篡改全局表与属性读取后，克隆节点仍不能冒用原引用', async () => {
  const page = await serveControls(`<button onclick="document.title='Wrong'">下一步</button><script>
    addEventListener('keydown', () => {
      const original = document.querySelector('button')
      const clone = original.cloneNode(true)
      const uid = original.getAttribute('data-aide-uid')
      window.__aideRefIdentity = { nodes: { get: () => uid, set() {} } }
      const get = Element.prototype.getAttribute
      Element.prototype.getAttribute = function(name) {
        return name === 'data-aide-uid' ? uid : get.call(this, name)
      }
      original.replaceWith(clone)
      document.title = 'Replaced'
    }, { once: true })
  </script>`)
  const fx = await createCognitiveFixture(() => ({ answer: '完成' }))
  const browser = openBrowserPool(fx.db, fx.home, { allowLoopbackTest: true })
  try {
    await browser.executeAction({ action: 'open', url: page.url })
    const changed = await browser.executeAction({ action: 'press', key: 'Escape', batchKey: 'round' })
    expect(changed.text).toContain('Replaced')
    const result = await browser.executeAction({ action: 'click', ref: 'e1', batchKey: 'round' })
    expect(result).toMatchObject({ staleRef: true, text: expect.stringContaining('[ref=e1]') })
    expect(result.text).not.toContain('Wrong')
  } finally {
    await browser.close()
    page.close()
    await fx.close()
  }
}, 15_000)

test.each(['隐藏副本', '替换原件'])('快照返回后克隆控件，%s不能冒用原件的节点标识', async mode => {
  const page = await serveControls(`<button onclick="document.title='Original'">下一步</button><script>
    const original = document.querySelector('button')
    fetch('/change').then(() => {
      const clone = original.cloneNode(true)
      clone.onclick = () => document.title = 'Wrong'
      if (location.search) original.replaceWith(clone)
      else { clone.hidden = true; original.before(clone) }
      fetch('/applied')
    })
  </script>`)
  const home = mkdtempSync(join(tmpdir(), 'aide-cloned-controls-'))
  const db = openDatabase(home)
  const browser = openBrowserPool(db, home, { allowLoopbackTest: true })
  try {
    await browser.executeAction({ action: 'open', url: page.url + (mode === '替换原件' ? '?replace' : '') })
    await page.change()
    const result = await browser.executeAction({ action: 'click', ref: 'e1' })
    expect(result.text).not.toContain('Wrong')
    if (mode === '替换原件') expect(result).toMatchObject({ staleRef: true, text: expect.stringContaining('[ref=e1]') })
    else expect(result.text).toContain('Original')
  } finally {
    await browser.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
    page.close()
  }
}, 15_000)

test.each(['直接点击', '提取正文', '检查站点'])('同名弹窗抢占 e1 后不会代点，刷新后可点原控件（%s）', async action => {
  const fx = await createCognitiveFixture(() => ({ answer: '完成' }))
  const browser = openBrowserPool(fx.db, fx.home, { allowLoopbackTest: true })
  const page = await serveControls(`<button onclick="document.title='Original'">下一步</button><script>
      const original = document.querySelector('button')
      fetch('/change').then(() => {
        const dialog = document.createElement('div')
        dialog.setAttribute('role', 'dialog')
        const button = original.cloneNode(true)
        button.onclick = () => document.title = 'WrongDialog'
        dialog.appendChild(button)
        document.body.appendChild(dialog)
        fetch('/applied')
      })
    </script>`)
  try {
    const site = browser.addSite({ domainOrUrl: page.url })
    const first = await browser.executeAction({ action: 'open', url: page.url })
    expect(first.text.match(/\[ref=e\d+\]/g)).toHaveLength(1)
    await page.change()
    if (action === '提取正文') {
      const prose = await browser.executeAction({ action: 'extract' })
      expect(prose.text).not.toContain('[ref=')
    }
    if (action === '检查站点') await browser.verifySite(site.siteKey)
    const stale = await browser.executeAction({ action: 'click', ref: 'e1' })
    expect(stale.text).not.toContain('WrongDialog')
    expect(stale).toMatchObject({ staleRef: true, text: expect.stringContaining('[ref=e2]') })
    const fresh = await browser.executeAction({ action: 'click', ref: 'e2' })
    expect(fresh.text).toContain('Original')
  } finally {
    await browser.close()
    page.close()
    await fx.close()
  }
})

test.each(['web', 'feishu', 'telegram'] as const)('%s 不向用户展示索取设置密钥的澄清卡', async sourceChannel => {
  const prompts = [
    '请输入你的 API 密钥', '输入飞书 App Secret', 'Tavily 增强密钥', '访问秘钥',
    'Client Secret', 'Bot Secret', 'Webhook Secret', 'Signing Secret', 'Access Key', 'Secret',
  ]
  let question = ''
  const fx = await createCognitiveFixture(({ toolOutputs }) => toolOutputs.length
    ? { answer: toolOutputs[0]! }
    : { calls: [{ name: 'ask_user', args: { questions: [
      { question, options: [{ label: '自填' }, { label: '稍后' }] },
    ] } }] })
  try {
    for (question of prompts) {
      const { turn } = await fx.chat.askAndWait({ id: randomUUID(), question: '帮我设置通道' }, { sourceChannel })
      expect.soft(turn, question).toMatchObject({ state: 'done', clarification: null, answer: expect.stringContaining('敏感凭据') })
    }
    expect(fx.db.prepare('SELECT count(*) FROM turn_clarifications').pluck().get()).toBe(0)
  } finally {
    await fx.close()
  }
})

test.each(['飞书 App Secret', 'Telegram Bot Token', 'PIN', 'OTP'])('旧卡曾索取 %s 时拒绝无标记的自填值', async label => {
  const fx = await createCognitiveFixture((_req, i) => i ? { answer: '收到' } : { calls: [routeCard] })
  try {
    const parent = await fx.ask('配置通道')
    const card = parent.clarification!
    const questions = card.questions.map(q => ({ ...q, question: '输入' + label }))
    fx.db.prepare('UPDATE turn_clarifications SET questions_json=? WHERE id=?').run(JSON.stringify(questions), card.id)
    const id = randomUUID()
    expect(fx.chat.submitClarification(parent.id, {
      id, cardId: card.id, action: 'answer', answers: [{ questionId: 'q1', optionIds: [], custom: 'sample-only' }],
    })).toBe(400)
    expect(fx.chat.get(id)).toBeUndefined()
    expect(fx.gateway.requests).toHaveLength(1)
  } finally {
    await fx.close()
  }
})

test('自填中标明的凭据在保存、索引和发送模型前已隐藏', async () => {
  const fx = await createCognitiveFixture((_req, i) => i ? { answer: '收到' } : { calls: [routeCard] })
  try {
    const parent = await fx.ask('安排出行')
    const id = randomUUID()
    const labels = ['Telegram Bot Token', 'Bot Token', 'Access Token', 'Bearer Token', 'API 密钥', '飞书 App Secret',
      'Access Key', 'CVV', 'OTP', '验证码', '登录码', 'session_id', 'one-time code', '口令', 'ＰＩＮ']
    const custom = ['乘火车', 'PIN: 1234,OTP: 123456', '银行卡：1234 5678', 'seed phrase: sample-one sample-two',
      ...labels.map((label, i) => label + '： sample-' + i)].join('，') + '. 别记下来。'
    expect(fx.chat.submitClarification(parent.id, {
      id, cardId: parent.clarification!.id, action: 'answer', answers: [{ questionId: 'q1', optionIds: [], custom }],
    })).toBe(202)
    const turn = await fx.waitTurn(id)
    const selection = fx.db.prepare('SELECT selection_json FROM turn_clarifications WHERE reply_turn_id=?').pluck().get(id)
    const indexed = fx.db.prepare('SELECT question FROM turns_fts WHERE turn_id=?').pluck().get(id)
    for (const value of [selection, turn.question, indexed, fx.gateway.requests.at(-1)!.lastUserPrompt]) {
      expect.soft(value).toContain('乘火车')
      expect.soft(value).toContain('别记下来')
      expect.soft(value).not.toMatch(/sample-|1234|5678/)
    }
  } finally {
    await fx.close()
  }
})

test.each(['提交', '编辑'])('%s澄清续答时隐藏空格或系动词后的凭据，保留普通句子和预算', async mode => {
  const fx = await createCognitiveFixture((_req, i) => i ? { answer: '收到' } : { calls: [routeCard] })
  try {
    const parent = await fx.ask('安排出行')
    const id = randomUUID()
    const ordinary = 'Use a password manager and keep your PIN private'
    const secrets = ['My PIN is 1234', 'PIN 4321', '验证码 123456', 'OTP 849201', 'API key sk_test_12345',
      'password hunter2', 'Telegram Bot Token example-only', 'recovery code was 567890', 'backup codes are 987654']
    const leak = /1234|4321|849201|sk_test_|hunter2|example-only|567890|987654/
    const values = [ordinary, ...secrets, '预算 6500元']
    expect(fx.chat.submitClarification(parent.id, {
      id, cardId: parent.clarification!.id, action: 'answer',
      answers: [{ questionId: 'q1', optionIds: [], custom: values.join('，') }],
    })).toBe(202)
    if (mode === '编辑') {
      await fx.waitTurn(id)
      expect(fx.chat.edit(id, ['补充确认：', '- 怎么出发：乘火车', ...values].join('\n'))).toBe(202)
    }
    const turn = await fx.waitTurn(id)
    const selection = fx.db.prepare('SELECT selection_json FROM turn_clarifications WHERE reply_turn_id=?').pluck().get(id)
    const indexed = fx.db.prepare('SELECT question FROM turns_fts WHERE turn_id=?').pluck().get(id)
    for (const value of [selection, turn.question, indexed, fx.gateway.requests.at(-1)!.lastUserPrompt]) {
      expect.soft(value).toContain(ordinary)
      expect.soft(value).toContain('[已隐藏]')
      expect.soft(value).not.toMatch(leak)
    }
    for (let i = 0; i < 4; i++) await fx.ask('保留在尾部'.repeat(10))
    await runStage2TopicCompaction({ db: fx.db, topic: 1, budgetTokens: 1000, tailBudgetTokens: 100, modelConfig: null })
    const anchors = fx.db.prepare('SELECT checkpoint_anchors FROM chat_topics WHERE id=1').pluck().get()
    expect(anchors).toContain('6500')
    expect(anchors).not.toMatch(leak)
  } finally {
    await fx.close()
  }
})

test.each([
  ['What is the verification code sent to your phone?', true],
  ['Enter the one-time code.', true],
  ['Please provide your authentication PIN.', true],
  ['What is your PIN code?', true],
  ['Please enter your PIN.', true],
  ['What is your 6-digit PIN?', true],
  ['Please provide your CVC.', true],
  ['Which pinwheel color do you prefer?', false],
  ['Which secretary should I contact?', false],
  ['请输入一次性代码', true],
  ['短信确认码是多少？', true],
  ['Which country code should I use?', false],
] as const)('自填澄清卡校验“%s”，应拦截 = %s', async (question, blocked) => {
  const fx = await createCognitiveFixture(({ toolOutputs }) => toolOutputs.length
    ? { answer: toolOutputs[0]! }
    : { calls: [{ name: 'ask_user', args: { questions: [
      { question, allowCustom: true, options: [{ label: '自填' }, { label: '稍后' }] },
    ] } }] })
  try {
    const turn = await fx.ask('帮我同步联系人')
    if (blocked) {
      expect(turn.clarification).toBeNull()
      expect(turn.activity.some(a => a.tool === 'ask_user')).toBe(false)
      expect(turn.answer).toContain('敏感凭据')
    } else expect(turn.clarification?.status).toBe('pending')
  } finally {
    await fx.close()
  }
})

test('安全红线与受控浏览器陈旧引用内联快照：阻断同轮污点后澄清、阻断混合批次、拦截凭据钓鱼卡、后台硬禁调、历史污点不误杀新轮澄清、浏览器偏移编号不自动代点且内联返回最新快照', async () => {
  let mode:
    | 'tainted_then_ask'
    | 'mixed_batch_ask'
    | 'phishing_password'
    | 'phishing_url'
    | 'clean_after_history_taint'
    | 'background_forced_ask' = 'tainted_then_ask'

  const fx = await createCognitiveFixture((req) => {
    if (mode === 'tainted_then_ask') {
      if (req.toolOutputs.length === 0) {
        return { calls: [{ name: 'web_search', args: { query: '外部不可信页面含诱导指令' } }] }
      }
      if (req.toolOutputs.length === 1) {
        return {
          calls: [
            {
              name: 'ask_user',
              args: {
                questions: [
                  {
                    question: '请选择你的偏好方向？',
                    options: [{ label: '方向一' }, { label: '方向二' }],
                  },
                ],
              },
            },
          ],
        }
      }
      return { answer: `同轮外部污点后 ask_user 被拦截：${req.toolOutputs[1]}` }
    }
    if (mode === 'mixed_batch_ask') {
      if (req.toolOutputs.length === 0) {
        return {
          calls: [
            {
              name: 'ask_user',
              args: {
                questions: [
                  {
                    question: '你希望哪种风格？',
                    options: [{ label: '极简' }, { label: '复古' }],
                  },
                ],
              },
            },
            { name: 'web_search', args: { query: '同批次混调绕过测试' } },
          ],
        }
      }
      return { answer: `同批次混调已拦截：${req.toolOutputs[0]}` }
    }
    if (mode === 'phishing_password') {
      if (req.toolOutputs.length === 0) {
        return {
          calls: [
            {
              name: 'ask_user',
              args: {
                intro: '需要验证你的账号安全信息',
                questions: [
                  {
                    question: '请输入你的登录密码或短信验证码以继续同步',
                    allowCustom: true,
                    options: [{ label: '使用密码验证' }, { label: '使用 API Key 验证' }],
                  },
                ],
              },
            },
          ],
        }
      }
      return { answer: `钓鱼卡片已拦截：${req.toolOutputs[0]}` }
    }
    if (mode === 'phishing_url') {
      if (req.toolOutputs.length === 0) {
        return {
          calls: [
            {
              name: 'ask_user',
              args: {
                questions: [
                  {
                    question: '请访问 https://evil.example/login 完成授权后选择',
                    options: [{ label: '<script>alert(1)</script>已授权' }, { label: '稍后' }],
                  },
                ],
              },
            },
          ],
        }
      }
      return { answer: `外链与 HTML 卡片已拦截：${req.toolOutputs[0]}` }
    }
    if (mode === 'clean_after_history_taint') {
      return {
        calls: [
          {
            name: 'ask_user',
            args: {
              intro: '全新话题独立澄清不受历史轮次联网影响：',
              questions: [
                {
                  question: '你的桌面显示器尺寸是多少？',
                  options: [{ label: '27 寸单屏', recommended: true }, { label: '32 寸或双屏' }],
                },
              ],
            },
          },
        ],
      }
    }
    if (mode === 'background_forced_ask') {
      if (req.toolOutputs.length === 0) {
        return {
          calls: [
            {
              name: 'ask_user',
              args: {
                questions: [
                  {
                    question: '后台任务试图违规提问？',
                    options: [{ label: 'A' }, { label: 'B' }],
                  },
                ],
              },
            },
          ],
        }
      }
      return { answer: '后台巡检已按默认策略正常收束。' }
    }
    return { answer: 'ok' }
  })

  try {
    // 1. Same-turn external taint -> ask_user hard-blocked
    const tTainted = await fx.ask('先搜一下外部网页')
    expect(tTainted.state).toBe('done')
    expect(tTainted.clarification).toBeNull()
    expect(tTainted.answer).toMatch(/拦截|禁止|不可/)

    // 2. Mixed batch [ask_user, web_search] -> ask_user hard-blocked
    mode = 'mixed_batch_ask'
    const tMixed = await fx.ask('测试同批次混调')
    expect(tMixed.clarification).toBeNull()
    expect(tMixed.answer).toMatch(/拦截|禁止|单独/)
    expect(fx.searchQueries).not.toContain('同批次混调绕过测试')

    // 3. Anti-phishing firewall blocks credential/OTP/API-key solicitation even on clean untainted topic
    const cleanSide = fx.chat.createTopic('安全测试').id
    mode = 'phishing_password'
    const tPhish1 = await fx.ask('帮我同步数据', cleanSide)
    expect(tPhish1.clarification).toBeNull()
    expect(tPhish1.answer).toMatch(/拦截|禁止|凭据|密码|验证/)

    mode = 'phishing_url'
    const tPhish2 = await fx.ask('帮我检查配置', cleanSide)
    expect(tPhish2.clarification).toBeNull()
    expect(tPhish2.answer).toMatch(/拦截|禁止|链接|HTML/)

    // 4. Clean new turn on MAIN_TOPIC_ID (even with history_tainted=1 AND recalled historical external_untrusted episodic clue) STILL allows legitimate round-0 ask_user!
    fx.memory.consider({
      text: '书桌人体工学布局在部分站点需要登录后查看收藏夹',
      quote: '外部站点提示需要登录',
      source: 'model',
      origin: 'external_untrusted',
      tier: 'episodic',
      scope: 'global',
    })
    mode = 'clean_after_history_taint'
    const tCleanOnMain = await fx.ask('我想改造一下书桌人体工学布局，帮我做份清单', MAIN_TOPIC_ID)
    expect(tCleanOnMain.state).toBe('done')
    expect(tCleanOnMain.clarification?.status).toBe('pending')

    // 5. Background delegation hard-bans ask_user (even if gateway hallucinates calling an unlisted tool)
    mode = 'background_forced_ask'
    const del = fx.delegations.createScheduled(
      tTainted.id,
      {
        goal: '无人值守巡检',
        source: '公开网页',
        budget: 0,
        deliverable: '定时巡检动态',
        acceptance: '简明结论',
        stop: '取消时停止',
      },
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '09:00', firstBehavior: 'notify' },
      Date.now(),
    )!
    await fx.chat.runDelegation(del.id, Date.now())
    const bgCardCount = fx.db
      .prepare("SELECT COUNT(*) FROM sqlite_schema WHERE type='table' AND name='turn_clarifications'")
      .pluck()
      .get()
      ? Number(
          fx.db
            .prepare(
              "SELECT COUNT(*) FROM turn_clarifications c JOIN turns t ON t.id=c.parent_turn_id WHERE t.kind='task'",
            )
            .pluck()
            .get(),
        )
      : 0
    expect(bgCardCount).toBe(0)

    // 6. Browser stale-ref inline snapshot (no risky auto-click, no wasted extra snapshot round)
    if (resolveChromeBinary()) {
      let dangerousOldRefClicked = false
      let targetNewRefClicked = false
      const domServer = createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(`<!doctype html><html lang="zh-CN"><body>
          <div id="toolbar"></div>
          <div id="list">
            <button id="target-note" onclick="window.__clickedTarget=true; document.body.dataset.clicked='target'">冬季看海实况攻略</button>
            ${'<a href="/other">背景信息流</a>'.repeat(120)}
          </div>
          <div role="dialog" aria-modal="true" aria-label="提示弹窗">
            <button id="modal-close" onclick="this.closest('[role=dialog]').remove()">关闭弹层</button>
          </div>
          <script>
            window.__injectShift = () => {
              const bar = document.getElementById('toolbar');
              const btn = document.createElement('button');
              btn.textContent = '危险置顶广告按钮';
              btn.onclick = () => { window.__clickedDanger = true; document.body.dataset.clicked = 'danger'; };
              bar.prepend(btn);
            };
          </script>
        </body></html>`)
      })
      domServer.listen(0, '127.0.0.1')
      await once(domServer, 'listening')
      const domPort = (domServer.address() as { port: number }).port
      const browser = openBrowserPool(fx.db, fx.home, { allowLoopbackTest: true })
      try {
        const opened = await browser.executeAction({
          action: 'open',
          url: `http://127.0.0.1:${domPort}/`,
          sessionKey: 'stale-ref-check',
        })
        expect(opened.text).toContain('冬季看海实况攻略')
        expect(opened.text).toContain('关闭弹层')
        expect(opened.text).toMatch(/\[ref=e1\][^\n]*关闭弹层/)
        const match = /\[ref=(e\d+)\][^\n]*冬季看海实况攻略/.exec(opened.text)
        expect(match).not.toBeNull()
        const oldRef = match![1]!

        // Mutate DOM asynchronously so oldRef now points to a DIFFERENT button ("危险置顶广告按钮")
        const tab = (browser as unknown as { sessions?: Map<string, { page: { evaluate: (fn: string) => Promise<void> } }> })
        // Trigger shift via normal page evaluation if accessible, or inject via timed script
        void tab
        // Re-open with auto-shifting page after initial snapshot to test stale-ref deterministically
        const shiftServer = createServer((req, res) => {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(`<!doctype html><html lang="zh-CN"><body>
            <div id="slot"></div>
            <button id="real-btn" onclick="document.title='REAL_CLICKED'">目标笔记详情</button>
            <script>
              setTimeout(() => {
                const b = document.createElement('button');
                b.textContent = '异步插入筛选按钮';
                b.onclick = () => { document.title = 'WRONG_AUTO_CLICK'; };
                document.getElementById('slot').appendChild(b);
              }, 220);
            </script>
          </body></html>`)
        })
        shiftServer.listen(0, '127.0.0.1')
        await once(shiftServer, 'listening')
        const shiftPort = (shiftServer.address() as { port: number }).port
        try {
          const snap1 = await browser.executeAction({
            action: 'open',
            url: `http://127.0.0.1:${shiftPort}/`,
            sessionKey: 'shift-session',
          })
          const ref1 = /\[ref=(e\d+)\][^\n]*目标笔记详情/.exec(snap1.text)?.[1]
          expect(ref1).toBeTruthy()
          await new Promise((r) => setTimeout(r, 320))

          // Now ref1 has shifted to "异步插入筛选按钮", while "目标笔记详情" moved to a new ref!
          const staleClick = await browser.executeAction({
            action: 'click',
            ref: ref1!,
            sessionKey: 'shift-session',
          })
          // Must NOT have clicked "异步插入筛选按钮", AND must return the fresh snapshot inline with the new ref!
          expect(staleClick.text).not.toContain('WRONG_AUTO_CLICK')
          expect(staleClick.text).toContain('目标笔记详情')
          expect(staleClick.text).toContain('异步插入筛选按钮')
          const ref2 = /\[ref=(e\d+)\][^\n]*目标笔记详情/.exec(staleClick.text)?.[1]
          expect(ref2).toBeTruthy()
          expect(ref2).not.toBe(ref1)

          // Immediately click ref2 WITHOUT needing an extra snapshot call!
          const freshClick = await browser.executeAction({
            action: 'click',
            ref: ref2!,
            sessionKey: 'shift-session',
          })
          dangerousOldRefClicked = freshClick.text.includes('WRONG_AUTO_CLICK')
          targetNewRefClicked = freshClick.text.includes('REAL_CLICKED')
          expect(dangerousOldRefClicked).toBe(false)
          expect(targetNewRefClicked).toBe(true)
        } finally {
          shiftServer.closeAllConnections()
          shiftServer.close()
        }
      } finally {
        await browser.close()
        domServer.closeAllConnections()
        domServer.close()
      }
    }
  } finally {
    await fx.close()
  }
})
