import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { openScheduler } from '../apps/server/src/modules/scheduler/index.js'
import { openNotifications } from '../apps/server/src/modules/notifications/index.js'
import { openSearch } from '../apps/server/src/modules/search/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'

type Step = { tool: string; args: object; say?: string } | { answer: (results: string[]) => string }

export async function listen(handler: Parameters<typeof createServer>[1]) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error()
  return { origin: 'http://127.0.0.1:' + addr.port, server }
}

/** 可控模型：按工具结果数量依次走脚本中的步骤。 */
export async function scriptedModel(script: (prompt: string) => Step[]) {
  const requests: { tools: string[]; toolChoice?: unknown; messages: { role: string; content: unknown }[] }[] = []
  const control = { failures: 0, gate: Promise.resolve() as Promise<unknown> }
  const model = await listen(async (req, res) => {
    req.setEncoding('utf8')
    let raw = ''
    for await (const part of req) raw += part
    const input = JSON.parse(raw)
    await control.gate
    if (control.failures > 0) {
      control.failures--
      res.writeHead(503)
      res.end('unavailable')
      return
    }
    requests.push({ tools: (input.tools ?? []).map((t: any) => t.function.name), toolChoice: input.tool_choice, messages: input.messages })
    const results = input.messages.filter((m: { role: string }) => m.role === 'tool').map((m: { content: string }) => String(m.content))
    const prompt = String([...input.messages].find((m: { role: string }) => m.role === 'user')?.content ?? '')
    const step: Step =
      input.tool_choice === 'none'
        ? { answer: (r) => `收尾：基于 ${r.filter(result => !result.startsWith('采集阶段工具配额已满')).length} 条结果` }
        : script(prompt)[results.length]!
    const delta =
      'tool' in step
        ? { role: 'assistant', ...(step.say ? { content: step.say } : {}), tool_calls: [{ index: 0, id: 'c' + results.length, type: 'function', function: { name: step.tool, arguments: JSON.stringify(step.args) } }] }
        : { role: 'assistant', content: step.answer(results) }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      'data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'tool' in step ? 'tool_calls' : 'stop' }] }) + '\n\n' +
        'data: ' + JSON.stringify({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_cache_hit_tokens: 300 } }) + '\n\n' +
        'data: [DONE]\n\n',
    )
  })
  return { ...model, requests, control }
}

export async function fixture(script: (prompt: string) => Step[], fetchPage?: (url: string, signal: AbortSignal) => Promise<{ url: string; html: boolean; body: string; truncated: boolean }>) {
  const model = await scriptedModel(script)
  const searches: any[] = []
  const slowSearch = { wait: false, closed: false, finish: () => {} }
  const results: { title: string; url: string; content: string; published_date?: string }[] = [
    { title: '公开结果', url: 'https://news.example/item', content: '摘要' },
  ]
  const tavily = await listen(async (req, res) => {
    let raw = ''
    for await (const part of req) raw += part
    searches.push(JSON.parse(raw))
    res.setHeader('content-type', 'application/json')
    if (slowSearch.wait) {
      res.on('close', () => { slowSearch.closed = true })
      res.write('{"results":[')
      slowSearch.finish = () => { res.end('{"url":"https://news.example/item","title":"公开结果"}]}') }
      return
    }
    res.end(JSON.stringify({ results }))
  })
  const home = mkdtempSync(join(tmpdir(), 'aide-background-'))
  const previous = process.env.AIDE_SEARCH_BASE
  process.env.AIDE_SEARCH_BASE = tavily.origin
  const db = openDatabase(home)
  writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: model.origin + '/v1', model: 'sample', key: 'sk-test' }), { mode: 0o600 })
  writeFileSync(join(home, 'search.secret'), JSON.stringify({ key: 'tvly-test-key' }), { mode: 0o600 })
  const account = openAccount(home, db)
  const clock = { now: Date.parse('2026-12-17T00:30:00Z') }
  const memory = openMemory(db, { clock: () => clock.now })
  const delegations = openDelegations(db, memory)
  const notifications = openNotifications(db)
  const attachments = openAttachments(db, home)
  const profile = { current: null as null | { name: string; avatar: '🌿'; nickname: string; instructions?: string } }
  const chat = openChat(db, account.model, delegations, memory, () => profile.current, {
    clock: () => clock.now,
    search: openSearch(home),
    fetchPage,
    attachments, home,
    notify: (input) => notifications.enqueue(input, clock.now),
    configureSchedule: (delegation, plan) => scheduler.configure(delegation, plan),
  })
  const scheduler = openScheduler(db, { clock: () => clock.now })
  scheduler.register('agent', (delegation, at) => chat.runDelegation(delegation, at))
  scheduler.onExpire((delegation) => chat.notifyExpired(delegation))
  function origin(question: string) {
    const id = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(id, question, clock.now)
    return id
  }
  return {
    db, chat, delegations, attachments, memory, profile, scheduler, clock, model, searches, origin, account, home, notifications,
    results, slowSearch, closeSearch: () => tavily.server.closeAllConnections(),
    close() {
      if (previous === undefined) delete process.env.AIDE_SEARCH_BASE
      else process.env.AIDE_SEARCH_BASE = previous
      db.close()
      rmSync(home, { recursive: true, force: true })
      model.server.close()
      tavily.server.close()
    },
  }
}

export const terms = (goal: string, deliverable: string) => ({
  goal,
  source: '联网搜索与已授权资料',
  budget: 0,
  deliverable,
  acceptance: '附原始链接',
  stop: '取消时停止',
})

export const oneShot = (app: Awaited<ReturnType<typeof fixture>>, goal: string) =>
  app.delegations.createScheduled(
    app.origin('交给你：' + goal),
    terms(goal, '完成：' + goal),
    { purpose: 'agent', kind: 'at', timezone: 'Asia/Shanghai', at: app.clock.now + 1000, firstBehavior: 'notify' },
    app.clock.now,
  )!

export const taskRuns = (app: Awaited<ReturnType<typeof fixture>>) =>
  app.db.prepare('SELECT state,attempts,lastError FROM task_runs').all()
export const taskNotices = (app: Awaited<ReturnType<typeof fixture>>) =>
  app.db.prepare("SELECT title FROM outbox WHERE surface='web' AND kind='task'").pluck().all()
