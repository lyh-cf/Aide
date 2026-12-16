import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { scriptedServer } from '../../e2e/model-fixture.js'
import { openDatabase } from '../../apps/server/src/database.js'
import { openAccount } from '../../apps/server/src/modules/account/index.js'
import { openDelegations } from '../../apps/server/src/modules/delegation/index.js'
import { openResources } from '../../apps/server/src/modules/resources/index.js'
import { openResearch } from '../../apps/server/src/modules/research/index.js'
import { openChat } from '../../apps/server/src/modules/chat/index.js'

const threshold = { eventLoopLagP95Ms: 50, firstByteP95Ms: 150 }
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
function percentile(values: number[], p: number) {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0
}
function summary(values: number[]) {
  return { n: values.length, p50: percentile(values, 0.5), p95: percentile(values, 0.95), max: Math.max(...values) }
}

const mock = await scriptedServer((results, raw) => {
  if (raw.includes('聊天')) return undefined
  const path = ['package-lock.json', 'alpha.ts', 'sdk.ts'][results.length]
  return path ? { name: 'read_source', args: { path, line: 1 } } : undefined
})
mock.gateFor = () => delay(80)
mock.answer = '研究草稿：应用调用 SDK，SDK 负责执行。\n[应用] alpha.ts:2 runAgentLoop 调用研究循环\n[SDK] sdk.ts:1 runAgentLoop 调用 executeTool'
process.env.AIDE_MODEL_BASE = mock.base
process.env.AIDE_CALL_MAX_USD = '0.20'
const home = mkdtempSync(join(tmpdir(), 'aide-bench-'))
const db = openDatabase(home)
const account = openAccount(home, db)
const tasks = openDelegations(db)
const resources = openResources(db, home, account.model.info)
const worker = openResearch(db, resources, account.model, tasks)
const chat = openChat(db, account.model, tasks)
await account.model.verify({ key: 'sample', model: 'test' }, () => true)
const ids: string[] = []
for (const source of ['bench-a@1', 'bench-b@1']) {
  const existing = new Set(tasks.list().map((item) => item.id))
  tasks.propose({ id: randomUUID(), question: '请研究源码，区分 SDK 与应用' })
  const draft = tasks.list().find((item) => !existing.has(item.id))!
  tasks.confirm(draft.id, { ...draft.terms, source, budget: 1 })
  ids.push(draft.id)
  for (const [name, text] of [
    ['package-lock.json', '{"entry":"ENTRY=alpha.ts"}'],
    ['alpha.ts', 'import {runAgentLoop} from "sdk" // ENTRY=sdk.ts\nrunAgentLoop()'],
    ['sdk.ts', 'export function runAgentLoop(){ executeTool() }'],
  ] as const)
    await resources.grant({ delegation: draft.id, scope: 'once', model: true, recipient: account.model.info(), file: { name, text } })
  worker.ready(draft.id, resources.list(draft.id).map((item) => item.id))
}
const probe = createServer((req, res) => {
  if (req.url === '/stream') {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.write('first')
      setTimeout(() => res.end('done'), 20)
    }, 30)
    return
  }
  res.end('ok')
})
probe.listen(0, '127.0.0.1')
await once(probe, 'listening')
const port = (probe.address() as { port: number }).port
const base = `http://127.0.0.1:${port}`
async function sample(durationMs: number, withLoad: boolean) {
  const lag: number[] = []
  const firstByte: number[] = []
  let last = performance.now()
  const ticker = setInterval(() => {
    const now = performance.now()
    lag.push(Math.max(0, now - last - 5))
    last = now
  }, 5)
  let scanning: Promise<void> | null = null
  let loadStart = performance.now()
  let chatId = ''
  let chatLatency = 0
  let scanDuration = 0
  if (withLoad) {
    loadStart = performance.now()
    const scanStart = performance.now()
    scanning = worker.scan().then(() => { scanDuration = performance.now() - scanStart })
    chatId = randomUUID()
    const chatStart = performance.now()
    chat.ask({ id: chatId, question: '负载期间聊天可用吗' })
    while (chat.get(chatId)?.state === 'writing' && performance.now() - chatStart < 2000) await delay(5)
    chatLatency = performance.now() - chatStart
    if (chat.get(chatId)?.state !== 'done') throw Error('load chat failed')
  } else {
    chatId = randomUUID()
    const chatStart = performance.now()
    chat.ask({ id: chatId, question: '空闲对照聊天问题' })
    while (chat.get(chatId)?.state === 'writing' && performance.now() - chatStart < 2000) await delay(5)
    chatLatency = performance.now() - chatStart
    if (chat.get(chatId)?.state !== 'done') throw Error('idle chat failed')
  }
  const end = performance.now() + durationMs
  while (performance.now() < end) {
    const started = performance.now()
    const response = await fetch(base + '/stream')
    const reader = response.body!.getReader()
    await reader.read()
    firstByte.push(performance.now() - started)
    await reader.cancel()
    await fetch(base + '/ping')
    await delay(20)
  }
  if (scanning) await scanning
  const loadElapsed = scanDuration
  clearInterval(ticker)
  return { lag, firstByte, loadElapsed, chatId, chatLatency }
}

const idle = await sample(1000, false)
const researchOnly = () => mock.requests.filter((raw) => raw.includes('bench-a@1') || raw.includes('bench-b@1'))
const requestsBeforeLoad = researchOnly().length
const load = await sample(1000, true)
const researchRequests = researchOnly().length - requestsBeforeLoad
const result = {
  recordedAt: new Date().toISOString(),
  node: process.version,
  simulatedModel: 'local scripted HTTP, 80ms async wait per model request',
  threshold,
  cases: {
    idle: { eventLoopLagMs: summary(idle.lag), firstByteMs: summary(idle.firstByte), chatLatencyMs: idle.chatLatency },
    researchLoad: {
      delegationCount: 2,
      researchRequests,
      loadElapsedMs: load.loadElapsed,
      requestsPerSecond: researchRequests / (load.loadElapsed / 1000),
      eventLoopLagMs: summary(load.lag),
      firstByteMs: summary(load.firstByte),
      states: ids.map((id) => worker.status(id)?.state),
      reservations: ids.map((id) => worker.status(id)?.reserved),
      chatState: chat.get(load.chatId)?.state,
      chatLatencyMs: load.chatLatency,
    },
  },
  decision: null as string | null,
}
result.decision =
  summary(load.lag).p95 < threshold.eventLoopLagP95Ms &&
  summary(load.firstByte).p95 < threshold.firstByteP95Ms &&
  result.cases.researchLoad.states.every((state) => state === 'succeeded')
    ? 'keep-single-process'
    : 'split-worker'
mkdirSync('docs/experiments', { recursive: true })
writeFileSync('docs/experiments/20-results.json', JSON.stringify(result, null, 2) + '\n')
console.log(JSON.stringify(result, null, 2))
probe.close()
mock.close()
db.close()
rmSync(home, { recursive: true, force: true })
