import type { LiveState } from '@earendil-works/pi-durable'
import Database from 'better-sqlite3'
import { runToolCall, type AgentMessage } from '@earendil-works/pi-agent-core'
import type { AssistantMessage, ToolResultMessage } from '@earendil-works/pi-ai'
import { openPublication } from './publication.js'
import {
  readFileSync,
  appendFileSync,
  existsSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseFactory,
} from '@earendil-works/pi-ai'
import { createModels } from '@earendil-works/pi-ai/models'
import { obj, str } from '@earendil-works/pi-schema'
import {
  runAgentLoopContinue,
  type AgentTool,
} from '@earendil-works/pi-agent-core'

const dir = process.argv[2]!
const [, , , mode, fault, phase] = process.argv
function interrupt(point: string) {
  if (phase === 'crash' && fault === point) {
    log('kill', point)
    process.kill(process.pid, 'SIGKILL')
  }
}
function log(type: string, value: unknown) {
  appendFileSync(join(dir, 'trace'), JSON.stringify({ type, value }) + '\n')
}
const artifact = join(dir, 'report-1.md')
function register() {
  const store = openPublication(dir)
  try {
    const report = readFileSync(artifact, 'utf8')
    const status = store.status() as { versions: number }
    if (phase === 'recover')
      log('reopen', { ...status, orphan: status.versions === 0 })
    if (report !== 'done') throw Error('样本验收不通过')
    if (!status.versions && !store.publish(1, report)) throw Error('执行权失效')
    interrupt('push')
    log('published', store.status())
  } finally {
    store.close()
  }
}
if (fault === 'file' || fault === 'push') {
  if (phase === 'recover') {
    register()
    process.exit(0)
  }
  const store = openPublication(dir)
  store.claim(0)
  store.close()
}
function answer(m: AssistantMessage) {
  if ((fault === 'file' || fault === 'push') && m.stopReason === 'stop') {
    writeFileSync(
      artifact,
      m.content.map((c) => (c.type === 'text' ? c.text : '')).join(''),
      { flag: 'wx', flush: true },
    )
    interrupt('file')
    register()
  }
  if (m.stopReason === 'stop')
    log(
      'answer',
      m.content.map((c) => (c.type === 'text' ? c.text : '')).join(''),
    )
}
const pending = join(dir, 'verify-id-B')
if (existsSync(pending)) {
  log('verify', 'id-B')
  process.exit(0)
}
const fake = fauxProvider({
  api: 'aide-faux',
  tokensPerSecond: phase === 'crash' && fault === 'stream' ? 200 : 0,
  tokenSize: { min: 1, max: 1 },
})
const models = createModels()
models.setProvider(fake.provider)
const model = fake.getModel()
const respond: FauxResponseFactory = ({ messages }) => {
  log(
    'input',
    messages.map((m) => m.role),
  )
  const results = messages.filter((m) => m.role === 'toolResult')
  log(
    'request',
    results.map(
      (m) =>
        m.toolCallId +
        ':' +
        m.content.map((c) => (c.type === 'text' ? c.text : '?')).join(''),
    ),
  )
  return results.length
    ? fauxAssistantMessage('done')
    : fauxAssistantMessage(
        ['A', 'B'].map((key) =>
          fauxToolCall('read', { key }, { id: 'id-' + key }),
        ),
        { stopReason: 'toolUse' },
      )
}
fake.setResponses([respond, respond])

let release!: () => void
const saved = new Promise<void>((resolve) => {
  release = resolve
})
const parameters = obj({ key: str() })
const tool: AgentTool<typeof parameters> = {
  name: 'read',
  label: '读取',
  description: '读取固定样本',
  parameters,
  async execute(_id, { key }) {
    return { content: [{ type: 'text', text: await read(key) }], details: {} }
  },
}
async function read(key: string) {
  if (key === 'B' && fault === 'unknown')
    writeFileSync(pending, 'intent', { flag: 'wx', flush: true })
  log('start', key)
  if (key === 'A') await saved
  if (key === 'B' && fault === 'keyed') {
    const sink = new Database(join(dir, 'tool.db'))
    sink.exec('CREATE TABLE IF NOT EXISTS effects(id TEXT PRIMARY KEY)')
    const inserted = sink
      .prepare('INSERT OR IGNORE INTO effects VALUES(?)')
      .run('run-1/id-B')
    if (inserted.changes) log('effect', key)
    log(
      'effect-count',
      sink.prepare('SELECT count(*) FROM effects').pluck().get(),
    )
    sink.close()
  }
  log('finish', key)
  if (key === 'B') {
    interrupt('keyed')
    interrupt('unknown')
  }
  if (key === 'B') interrupt('read')
  return key
}
if (mode === 'durable') {
  const { BACKGROUND_CONTEXT: ctx } =
    await import('@earendil-works/chord/context')
  const { Harness, createRegistry, defineTool, defineExtension } =
    await import('@earendil-works/pi-durable')
  const { openNodeSqliteStorage } =
    await import('@earendil-works/pi-durable/storage/sqlite/node')
  const registry = createRegistry()
  registry.install(
    defineExtension({
      name: 'sample',
      tools: [
        defineTool({
          name: 'read',
          description: '读取固定样本',
          parameters,
          replay: fault === 'unknown' ? undefined : 'safe',
          execute: async ({ key }) => ({
            output: [{ type: 'text', text: await read(key) }],
          }),
        }),
      ],
    }),
  )
  const storage = await openNodeSqliteStorage(join(dir, 'durable.db'))
  const commit = storage.commit.bind(storage)
  storage.commit = async (...args) => {
    const result = await commit(...args)
    log('write', args[0].length)
    return result
  }
  const harness = await Harness.open(
    storage,
    {
      models,
      registry,
      settings: {
        toolExecution: 'parallel',
        progress: { partialIntervalMs: 0, persistWithinMs: 0 },
        retry: { baseDelayMs: 1, maxRetries: 2 },
      },
    },
    ctx,
  )
  const root = await harness.root(ctx, {
    agent: { model: { provider: model.provider, modelId: model.id } },
  })
  const watch = await root.watch(ctx)
  log(
    'durable-open',
    watch.value.entries.map((e) => e.kind),
  )
  function inspect(value: typeof watch.value) {
    const items = value.entries.flatMap((e) => e.model ?? [])
    const live = value.docs['pi.live'] as LiveState
    log('live', live)
    if (live.generation?.message?.content.length) interrupt('stream')
    if (
      live.tools?.length === 2 &&
      live.tools.every((t) => t.status === 'pending')
    )
      interrupt('decision')
    if (
      live.tools?.some((t) => t.callId === 'id-B' && t.status === 'done') ||
      items.some((m) => m.role === 'toolResult' && m.toolCallId === 'id-B')
    ) {
      interrupt('receipt')
      release()
    }
  }
  inspect(watch.value)
  watch.start(async (call) => {
    if (call.kind === 'value') inspect(call.value)
  })
  if (phase === 'recover') harness.resume()
  else await root.submit({ type: 'input', content: 'read' }, ctx)
  await harness.waitForIdle(ctx)
  const final = await root.watch(ctx)
  for (const entry of final.value.entries) {
    for (const m of entry.model ?? []) if (m.role === 'assistant') answer(m)
  }
  await final.stop()
  await watch.stop()
  await harness.close(ctx)
} else {
  const db = new Database(join(dir, 'core.db'))
  db.exec(
    'CREATE TABLE IF NOT EXISTS journal(id TEXT PRIMARY KEY,value TEXT NOT NULL)',
  )
  function save(id: string, value: unknown) {
    db.prepare('INSERT INTO journal VALUES(?,?)').run(id, JSON.stringify(value))
    log('write', id)
  }
  function get<T>(id: string): T | undefined {
    const row = db.prepare('SELECT value FROM journal WHERE id=?').get(id) as
      { value: string } | undefined
    return row && JSON.parse(row.value)
  }
  const messages: AgentMessage[] = [
    { role: 'user', content: 'read', timestamp: 1 },
  ]
  const context = { messages, tools: [tool] }
  async function manualTurn() {
    log('manual-turn', messages.length)
    const stream = models.streamSimple(model, context)
    for await (const event of stream) {
      if (event.type === 'toolcall_delta') interrupt('stream')
    }
    const message = await stream.result()
    if (message.stopReason === 'toolUse') {
      save('decision', message)
      interrupt('decision')
    }
    if (message.stopReason === 'stop') save('answer', message)
    return message
  }

  log('before', db.prepare('SELECT id FROM journal').pluck().all())
  const decision =
    get<AssistantMessage>('decision') ??
    (mode === 'manual' ? await manualTurn() : undefined)
  if (decision) {
    messages.push(decision)
    const calls = decision.content.filter((c) => c.type === 'toolCall')
    if (get('id-B')) release()
    const batch = await Promise.all(
      calls.map(async (call) => {
        const prior = get<ToolResultMessage>(call.id)
        if (prior) return prior
        const outcome = await runToolCall(call, {
          tools: [tool],
          assistantMessage: decision,
          context,
        })
        const result: ToolResultMessage = {
          role: 'toolResult',
          toolCallId: call.id,
          toolName: call.name,
          content: outcome.result.content,
          isError: outcome.isError,
          timestamp: Date.now(),
        }
        save(call.id, result)
        if (call.id === 'id-B') {
          interrupt('receipt')
          release()
        }
        return result
      }),
    )
    messages.push(...batch)
  }
  if (mode === 'manual') answer(await manualTurn())
  else
    await runAgentLoopContinue(
      context,
      {
        model,
        toolExecution: 'parallel',
        convertToLlm: (messages) => messages,
      },
      (event) => {
        log('core', event.type)
        if (
          event.type === 'message_end' &&
          event.message.role === 'assistant'
        ) {
          answer(event.message)
          if (mode !== 'turn' && event.message.stopReason === 'stop')
            save('answer', event.message)
        }
        if (
          event.type === 'turn_end' &&
          event.message.role === 'assistant' &&
          mode === 'turn'
        )
          save('turn-' + event.message.stopReason, event)
        if (
          event.type === 'message_update' &&
          event.assistantMessageEvent.type === 'toolcall_delta'
        )
          interrupt('stream')
        if (
          event.type === 'message_end' &&
          event.message.role === 'assistant' &&
          event.message.stopReason === 'toolUse'
        ) {
          if (mode !== 'turn') save('decision', event.message)
          interrupt('decision')
        }
        if (event.type === 'tool_execution_end') {
          if (mode !== 'turn')
            save(event.toolCallId, {
              role: 'toolResult',
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              content: event.result.content,
              isError: event.isError,
              timestamp: Date.now(),
            })
          if (event.toolCallId === 'id-B') {
            interrupt('receipt')
            release()
          }
        }
      },
      undefined,
      (m, c, o) => models.streamSimple(m, c, o),
    )
  db.close()
}
