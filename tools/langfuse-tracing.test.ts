import { test, expect } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { InMemorySpanExporter, type ReadableSpan, type SpanExporter } from '@opentelemetry/sdk-trace-base'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { openObserver } from '../apps/server/src/adapters/langfuse/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { converse } from '../apps/server/src/adapters/pi/index.js'

type Step = { tool: string; args: object } | { answer: string; thinking?: string }

/** 可控模型：按已收到的工具结果数量依次走脚本，每次响应都带用量。 */
async function scriptedModel(steps: Step[]) {
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const part of req) raw += part
    const input = JSON.parse(raw)
    const done = input.messages.filter((m: { role: string }) => m.role === 'tool').length
    const step = steps[Math.min(done, steps.length - 1)]!
    const delta =
      'tool' in step
        ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call-' + done, type: 'function', function: { name: step.tool, arguments: JSON.stringify(step.args) } }] }
        : { role: 'assistant', content: step.answer, ...(step.thinking ? { reasoning_content: step.thinking } : {}) }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'tool' in step ? 'tool_calls' : 'stop' }] }) + '\n\n' +
        'data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_cache_hit_tokens: 300 } }) + '\n\n' +
        'data: [DONE]\n\n',
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error()
  return { origin: 'http://127.0.0.1:' + addr.port, server }
}

async function fixture(
  steps: Step[],
  langfuse: Record<string, unknown> | null,
  exporter: SpanExporter = new InMemorySpanExporter(),
) {
  const model = await scriptedModel(steps)
  const home = mkdtempSync(join(tmpdir(), 'aide-langfuse-'))
  writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: model.origin + '/v1', model: 'sample-model', key: 'sk-test' }), { mode: 0o600 })
  if (langfuse)
    writeFileSync(
      join(home, 'langfuse.secret'),
      JSON.stringify({ publicKey: 'pk-lf-test', secretKey: 'sk-lf-test-secret', baseUrl: 'http://127.0.0.1:9', ...langfuse }),
      { mode: 0o600 },
    )
  const db = openDatabase(home)
  const account = openAccount(home, db)
  const delegations = openDelegations(db)
  const observer = openObserver(home, { exporter })
  const chat = openChat(db, account.model, delegations, undefined, undefined, { observer })
  async function say(question: string) {
    const id = randomUUID()
    expect(chat.ask({ id, question })).toBe(202)
    for (let i = 0; i < 300 && chat.get(id)?.state === 'writing'; i++) await new Promise((r) => setTimeout(r, 10))
    return chat.get(id)!
  }
  return {
    db, chat, delegations, observer, exporter, say,
    async spans() {
      await observer.flush()
      return (exporter as InMemorySpanExporter).getFinishedSpans()
    },
    async close() {
      await observer.shutdown()
      db.close()
      rmSync(home, { recursive: true, force: true })
      model.server.close()
    },
  }
}

const type = (span: ReadableSpan) => span.attributes['langfuse.observation.type']
const parent = (span: ReadableSpan) => span.parentSpanContext?.spanId
const everything = (spans: ReadableSpan[]) => JSON.stringify(spans.map((s) => s.attributes))

test('一轮对话记成一条 trace：根是 agent，每次模型请求一条 generation，工具调用与 generation 同级，整段对话共用一个 session', async () => {
  const app = await fixture([{ tool: 'list_delegations', args: {} }, { answer: '目前没有委托。暗号-回答' }], {})
  try {
    const turn = await app.say('我有哪些任务？暗号-提问')
    expect(turn.state).toBe('done')
    const spans = await app.spans()
    const root = spans.find((s) => s.name === 'answer-chat-message')!
    expect(type(root)).toBe('agent')
    expect(parent(root)).toBeUndefined()
    const calls = spans.filter((s) => s.name === 'call-model')
    expect(calls).toHaveLength(2)
    for (const call of calls) {
      expect(type(call)).toBe('generation')
      expect(parent(call)).toBe(root.spanContext().spanId)
      expect(call.attributes['langfuse.observation.model.name']).toBe('sample-model')
      expect(JSON.parse(String(call.attributes['langfuse.observation.usage_details']))).toEqual({
        input: 700,
        output: 200,
        input_cached_tokens: 300,
      })
    }
    const tool = spans.find((s) => s.name === 'list_delegations')!
    expect(type(tool)).toBe('tool')
    expect(parent(tool)).toBe(root.spanContext().spanId)
    expect(new Set(spans.map((s) => s.spanContext().traceId)).size).toBe(1)
    for (const span of spans) expect(span.attributes['session.id']).toBe('chat-topic-1')
    expect(root.attributes['langfuse.trace.metadata.feature']).toBe('chat')
    expect(root.attributes['langfuse.trace.metadata.turn']).toBe(turn.id)
    // 默认不发正文：提问、回答、工具结果都不出现在任何一条记录里
    expect(everything(spans)).not.toContain('暗号')
    expect(everything(spans)).not.toContain('目前没有委托')
  } finally {
    await app.close()
  }
})

test('打开正文后，根记录用户的话与回答，generation 记录角色分明的消息与思考，密钥被遮盖', async () => {
  const app = await fixture(
    [{ tool: 'list_delegations', args: {} }, { answer: '目前没有委托。暗号-回答', thinking: '先查委托列表' }],
    { captureContent: true },
  )
  try {
    await app.say('我有哪些任务？我的密钥是 sk-abcdefghijklmnopqrstuvwx 暗号-提问')
    const spans = await app.spans()
    const root = spans.find((s) => s.name === 'answer-chat-message')!
    expect(String(root.attributes['langfuse.observation.input'])).toContain('暗号-提问')
    expect(String(root.attributes['langfuse.observation.output'])).toContain('暗号-回答')
    const last = spans.filter((s) => s.name === 'call-model').at(-1)!
    const input = JSON.parse(String(last.attributes['langfuse.observation.input']))
    expect(input.map((m: { role: string }) => m.role)).toEqual(['system', 'user', 'assistant', 'tool'])
    expect(input[2].tool_calls[0]).toMatchObject({ id: 'call-0', function: { name: 'list_delegations' } })
    expect(input[3]).toMatchObject({ tool_call_id: 'call-0' })
    const output = JSON.parse(String(last.attributes['langfuse.observation.output']))
    expect(output).toMatchObject({ role: 'assistant', content: '目前没有委托。暗号-回答', thinking: '先查委托列表' })
    const tool = spans.find((s) => s.name === 'list_delegations')!
    expect(String(tool.attributes['langfuse.observation.output'])).toContain('目前没有委托')
    expect(everything(spans)).not.toContain('sk-abcdefghijklmnopqrstuvwx')
  } finally {
    await app.close()
  }
})

test('上报失败不影响回答', async () => {
  const broken: SpanExporter = {
    export: () => {
      throw Error('langfuse down')
    },
    shutdown: async () => {},
  }
  const app = await fixture([{ answer: '照常回答' }], {}, broken)
  try {
    const turn = await app.say('你好')
    expect(turn).toMatchObject({ state: 'done', answer: '照常回答' })
    await app.observer.flush()
  } finally {
    await app.close()
  }
})

test('没有 Langfuse 配置时不记录任何内容，对话照常', async () => {
  const exporter = new InMemorySpanExporter()
  const app = await fixture([{ answer: '照常回答' }], null, exporter)
  try {
    expect(app.observer.enabled).toBe(false)
    expect((await app.say('你好')).state).toBe('done')
    expect(await app.spans()).toEqual([])
  } finally {
    await app.close()
  }
})

test('后台委托的每次执行记成一条 trace，同一委托的执行共用一个 session，并标出第几次尝试', async () => {
  const app = await fixture([{ answer: '今日要点' }], {})
  try {
    const origin = randomUUID()
    app.db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, '每天推送早报', Date.now())
    const created = app.delegations.createScheduled(
      origin,
      { goal: '早报', source: '联网搜索', budget: 0, deliverable: '汇总新闻', acceptance: '附链接', stop: '取消时停止' },
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '09:00', firstBehavior: 'notify' },
      Date.now(),
    )!
    expect(await app.chat.runDelegation(created.id, Date.now())).toBe(true)
    const spans = await app.spans()
    const root = spans.find((s) => s.name === 'run-background-delegation')!
    expect(type(root)).toBe('agent')
    expect(root.attributes['session.id']).toBe('delegation-' + created.id)
    expect(root.attributes['langfuse.trace.metadata.feature']).toBe('background')
    expect(root.attributes['langfuse.trace.metadata.attempt']).toBe('1')
    expect(spans.filter((s) => s.name === 'call-model')).toHaveLength(1)
  } finally {
    await app.close()
  }
})

test('资料库检索的模型请求与文件读取都能结束观测记录', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-traced-read-'))
  const db = openDatabase(home)
  const files = openAttachments(db, home)
  const note = await files.createNote({ title: '行程', content: '集合地点在北门' })
  if (typeof note === 'string') throw Error(note)
  const model = await scriptedModel([{ tool: 'file_read', args: { attachment_id: note.id } }, { answer: '集合地点在北门' }])
  const events: string[] = []
  try {
    const answer = await converse({
      system: '根据资料回答问题。',
      history: [],
      prompt: '请读行程。',
      signal: AbortSignal.timeout(5000),
      config: { model: 'sample-model', key: 'sk-test', base: model.origin + '/v1' },
      tools: [{
        name: 'file_read', label: '读取文件', description: '读取行程',
        parameters: { type: 'object', properties: { attachment_id: { type: 'string' } }, required: ['attachment_id'] },
        execute: (args) => files.readDocument(String(args.attachment_id)),
      }],
      onText: () => {},
      onTool: () => {},
      trace: {
        call: (request) => {
          events.push('call ' + request.model)
          return (result) => events.push(`call-end ${result.stopReason} ${result.usage?.input}`)
        },
        tool: (call) => {
          events.push('tool ' + call.name)
          return (result) => events.push(`tool-end ${result.error} ${result.output.includes('集合地点在北门')}`)
        },
      },
    })
    expect(answer).toContain('集合地点在北门')
    expect(events).toEqual([
      'call sample-model',
      'call-end toolUse 700',
      'tool file_read',
      'tool-end false true',
      'call sample-model',
      'call-end stop 700',
    ])
  } finally {
    model.server.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})
