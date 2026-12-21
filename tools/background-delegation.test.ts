import { test, expect } from 'vitest'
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
import { openMaterials } from '../apps/server/src/modules/materials/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'
import { describeCadence } from '@aide/contracts'

type Step = { tool: string; args: object; say?: string } | { answer: (results: string[]) => string }

async function listen(handler: Parameters<typeof createServer>[1]) {
  const server = createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error()
  return { origin: 'http://127.0.0.1:' + addr.port, server }
}

/** 可控模型：按工具结果数量依次走脚本中的步骤。 */
async function scriptedModel(script: (prompt: string) => Step[]) {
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
        ? { answer: (r) => `收尾：基于 ${r.length} 条结果` }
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

async function fixture(script: (prompt: string) => Step[], fetchPage?: (url: string, signal: AbortSignal) => Promise<{ url: string; html: boolean; body: string; truncated: boolean }>) {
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
  const delegations = openDelegations(db)
  const notifications = openNotifications(db)
  const materials = openMaterials(db, home)
  const memory = openMemory(db)
  const profile = { current: null as null | { name: string; avatar: '🌿'; nickname: string; instructions?: string } }
  const chat = openChat(db, account.model, delegations, memory, undefined, () => profile.current, {
    search: openSearch(home),
    fetchPage,
    materials: { list: () => materials.forModel(), read: (id) => materials.readForModel(id), withheld: () => materials.withheld() },
    notify: (input) => notifications.enqueue(input),
    configureSchedule: (delegation, plan) => scheduler.configure(delegation, plan),
  })
  const clock = { now: Date.parse('2026-12-17T00:30:00Z') }
  const scheduler = openScheduler(db, { clock: () => clock.now })
  scheduler.register('agent', (delegation, at) => chat.runDelegation(delegation, at))
  scheduler.onExpire((delegation) => chat.notifyExpired(delegation))
  function origin(question: string) {
    const id = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(id, question, clock.now)
    return id
  }
  return {
    db, chat, delegations, materials, memory, profile, scheduler, clock, model, searches, origin, account, home, notifications,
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

const terms = (goal: string, deliverable: string) => ({
  goal,
  source: '联网搜索与已授权资料',
  budget: 0,
  deliverable,
  acceptance: '附原始链接',
  stop: '取消时停止',
})

test('每天执行的委托：到点触发一次，结果写入时间线并只通知一次；取消后不再执行', async () => {
  const app = await fixture(() => [
    { tool: 'web_search', args: { query: 'AI news poteto', topic: 'news', time_range: 'day' } },
    { answer: (r) => '今日要点：' + (r[0]!.match(/https:\/\/news\.example\/\S+/)?.[0] ?? '无') },
  ])
  try {
    const created = app.delegations.createScheduled(
      app.origin('每天早上推送 AI 圈新事'),
      terms('AI 圈早报', '汇总 AI 圈新闻，重点关注 @poteto'),
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '09:00', firstBehavior: 'notify' },
      app.clock.now,
    )!
    expect(created.nextRun).toBe(Date.parse('2026-12-17T01:00:00Z'))
    expect(app.db.prepare('SELECT count(*) FROM runs').pluck().get()).toBe(0)
    expect((await app.scheduler.tick()).triggered).toEqual([])
    app.clock.now = created.nextRun + 1000
    expect((await app.scheduler.tick()).triggered).toEqual([{ delegation: created.id, kind: 'agent' }])
    expect((await app.scheduler.tick()).triggered).toEqual([])

    const turn = app.chat.timeline().find((t) => t.kind === 'task')!
    expect(turn).toMatchObject({ state: 'done', question: '委托「AI 圈早报」', answer: '今日要点：https://news.example/item' })
    expect(turn.activity).toEqual([{ tool: 'web_search', label: '联网搜索：AI news poteto', status: 'done' }])
    expect(app.searches).toEqual([expect.objectContaining({ query: 'AI news poteto', topic: 'news', time_range: 'day' })])
    const results = app.model.requests[1]!.messages.find((m) => m.role === 'tool')
    expect(results?.content).toContain('摘要：摘要')
    expect(results?.content).not.toContain('摘要已缩短')
    expect(JSON.stringify(app.model.requests[0]!.messages)).toContain('用户不在场')
    // 后台执行只介绍实际给出的工具，不提对话里才有的委托管理、起草与记忆
    const system = JSON.stringify(app.model.requests[0]!.messages[0])
    for (const absent of ['list_delegations', 'control_delegation', 'draft_delegation', '临时交流', '理解用户的话'])
      expect(system).not.toContain(absent)
    expect(system).toContain('后台执行')
    expect(app.model.requests[0]!.tools).toEqual(['web_search', 'list_materials', 'read_material', 'remember', 'notify_user'])
    expect(app.db.prepare("SELECT title,action FROM notification_queue WHERE kind='task'").all()).toEqual([
      { title: 'AI 圈早报 已完成', action: turn.id },
    ])
    expect(app.db.prepare('SELECT nextRun FROM schedules WHERE delegation=?').pluck().get(created.id)).toBe(Date.parse('2026-12-18T01:00:00Z'))

    app.db.prepare("UPDATE delegations SET state='Cancelled' WHERE id=?").run(created.id)
    app.db.prepare("UPDATE schedules SET status='cancelled' WHERE delegation=?").run(created.id)
    app.clock.now = Date.parse('2026-12-18T01:00:01Z')
    expect((await app.scheduler.tick()).triggered).toEqual([])
    expect(app.chat.timeline().filter((t) => t.kind === 'task')).toHaveLength(1)
  } finally {
    app.close()
  }
})

test('周期委托的每次执行都能看到上次交付的内容与时间，第一次执行没有上次交付', async () => {
  const app = await fixture((prompt) =>
    prompt.includes('上次交付')
      ? [{ answer: () => '与上次相比没有新变化。' }]
      : [{ answer: () => '今日要点：A 发布 1.0，B 修复安全问题。' }],
  )
  try {
    const created = app.delegations.createScheduled(
      app.origin('每天早上看看 A 和 B 有没有新发布'),
      terms('A 与 B 每日动态', '汇总 A 与 B 的新发布'),
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '09:00', firstBehavior: 'notify' },
      app.clock.now,
    )!
    app.clock.now = created.nextRun + 1000
    await app.scheduler.tick()
    app.clock.now = Date.parse('2026-12-18T01:00:01Z')
    await app.scheduler.tick()
    const firstPrompt = JSON.stringify(app.model.requests[0]!.messages)
    const secondPrompt = JSON.stringify(app.model.requests.at(-1)!.messages)
    expect(firstPrompt).not.toContain('上次交付')
    expect(secondPrompt).toContain('上次交付')
    expect(secondPrompt).toContain('今日要点：A 发布 1.0，B 修复安全问题。')
    expect(secondPrompt).toContain('2026/12/17 09:00')
    expect(app.chat.timeline().filter((t) => t.kind === 'task').map((t) => t.answer)).toEqual([
      '今日要点：A 发布 1.0，B 修复安全问题。',
      '与上次相比没有新变化。',
    ])
  } finally {
    app.close()
  }
})

test('周期委托由模型判断是否值得提醒：没有新内容的执行只写入时间线不发通知，首次执行照常通知并用一句话概括作通知正文', async () => {
  const app = await fixture((prompt) =>
    prompt.includes('上次交付')
      ? [
          { tool: 'notify_user', args: { worth_notifying: false, headline: '没有新变化' } },
          { answer: () => '与上次相比没有新变化。' },
        ]
      : [
          { tool: 'notify_user', args: { worth_notifying: true, headline: 'A 发布 1.0，B 修复安全问题' } },
          { answer: () => '今日要点：A 发布 1.0，B 修复安全问题。' },
        ],
  )
  try {
    const created = app.delegations.createScheduled(
      app.origin('每天早上看看 A 和 B 有没有新发布'),
      terms('A 与 B 每日动态', '汇总 A 与 B 的新发布'),
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '09:00', firstBehavior: 'notify' },
      app.clock.now,
    )!
    app.clock.now = created.nextRun + 1000
    await app.scheduler.tick()
    app.clock.now = Date.parse('2026-12-18T01:00:01Z')
    await app.scheduler.tick()
    expect(app.model.requests[0]!.tools).toContain('notify_user')
    expect(app.chat.timeline().filter((t) => t.kind === 'task').map((t) => t.answer)).toEqual([
      '今日要点：A 发布 1.0，B 修复安全问题。',
      '与上次相比没有新变化。',
    ])
    expect(app.db.prepare("SELECT title,body FROM notification_queue WHERE kind='task'").all()).toEqual([
      { title: 'A 与 B 每日动态 已完成', body: 'A 发布 1.0，B 修复安全问题' },
    ])
    const second = app.chat.timeline().filter((t) => t.kind === 'task')[1]!
    expect(second.activity).toEqual([{ tool: 'notify_user', label: '无需提醒：没有新变化', status: 'done' }])
  } finally {
    app.close()
  }
})

test('后台执行使用用户的长期记忆与本委托的记忆，不带某次对话里的临时记忆；仅开放情景线索沉淀（remember），不开放遗忘或核心建议', async () => {
  const app = await fixture(() => [{ answer: () => '已按偏好整理。' }])
  try {
    const created = app.delegations.createScheduled(
      app.origin('每天早上整理 AI 新闻'),
      terms('AI 早报', '汇总 AI 新闻'),
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '09:00', firstBehavior: 'notify' },
      app.clock.now,
    )!
    const say = (question: string) => app.origin(question)
    const longTerm = say('以后给我的东西一律用中文，先给结论')
    expect(app.memory.consider({ text: '输出用中文，先给结论', quote: '以后给我的东西一律用中文，先给结论', source: 'user', sourceTurn: longTerm, scope: 'global' }).status).toBe('stored')
    const once = say('这次先别管格式')
    expect(app.memory.consider({ text: '这次不限格式', quote: '这次先别管格式', source: 'user', sourceTurn: once, scope: 'exchange', exchange: once }).status).toBe('stored')
    expect(app.memory.consider({ text: '早报只看开源模型', quote: '早报只看开源模型', source: 'user', scope: 'delegation', delegation: created.id }).status).toBe('stored')
    app.clock.now = created.nextRun + 1000
    await app.scheduler.tick()
    const system = JSON.stringify(app.model.requests[0]!.messages[0])
    expect(system).toContain('输出用中文，先给结论')
    expect(system).toContain('早报只看开源模型')
    expect(system).not.toContain('这次不限格式')
    expect(system).not.toContain('⟦记忆')
    const turn = app.chat.timeline().find((t) => t.kind === 'task')!
    expect(turn.memories).toEqual([])
    expect(app.model.requests[0]!.tools).toContain('remember')
    expect(app.model.requests[0]!.tools).not.toContain('forget_memory')
    expect(app.model.requests[0]!.tools).not.toContain('suggest_memory')
  } finally {
    app.close()
  }
})

test('后台记忆超出预算时优先保留本委托约束和与交付物直接相关的长期偏好', async () => {
  const app = await fixture(() => [{ answer: () => '已按约定交付。' }])
  try {
    const created = app.delegations.createScheduled(
      app.origin('每天安排出行'), terms('每日安排', '规划骑行线路'),
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '09:00', firstBehavior: 'notify' },
      app.clock.now,
    )!
    const remember = (text: string, delegation?: string) => app.memory.consider({
      source: 'user', text, quote: text, scope: delegation ? 'delegation' : 'global', delegation,
    }).memory!
    const scoped = remember('必须避开隧道', created.id)
    const relevant = remember('我骑行时倾向沿江绿道')
    const other = remember('骑行时避开旧城区', randomUUID())
    for (let i = 0; i < 12; i++) remember(`第${i}项每日安排${'园艺'.repeat(465)}`)
    app.clock.now = created.nextRun + 1000
    await app.scheduler.tick()
    const system = String(app.model.requests[0]!.messages[0]!.content)
    const list = system.split('\n').filter((line) => line.startsWith('- id=')).join('\n')
    expect(list.length).toBeLessThanOrEqual(4096)
    expect(list).toContain(scoped.id)
    expect(list).toContain(relevant.id)
    expect(list).not.toContain(other.id)
    expect(system).not.toContain('⟦记忆')
  } finally {
    app.close()
  }
})

test('用户在设置里写的回答要求进入对话与后台执行的系统提示，并说明本轮要求与委托约定优先；没写时不出现这一节', async () => {
  const app = await fixture(() => [{ answer: () => '好的。' }])
  try {
    const ask = async (question: string) => {
      const id = randomUUID()
      expect(app.chat.ask({ id, question })).toBe(202)
      for (let i = 0; i < 200 && app.chat.get(id)?.state === 'writing'; i++) await new Promise((r) => setTimeout(r, 10))
    }
    app.profile.current = { name: 'Aide', avatar: '🌿', nickname: '' }
    await ask('你好')
    expect(JSON.stringify(app.model.requests.at(-1)!.messages[0])).not.toContain('回答要求')
    app.profile.current = { name: 'Aide', avatar: '🌿', nickname: '', instructions: '先给结论再展开；不用表情符号' }
    await ask('今天适合做什么')
    const chatSystem = JSON.stringify(app.model.requests.at(-1)!.messages[0])
    expect(chatSystem).toContain('先给结论再展开；不用表情符号')
    expect(chatSystem).toContain('以后者为准')
    const created = app.delegations.createScheduled(
      app.origin('每天早上整理 AI 新闻'),
      terms('AI 早报', '汇总 AI 新闻'),
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '09:00', firstBehavior: 'notify' },
      app.clock.now,
    )!
    app.clock.now = created.nextRun + 1000
    await app.scheduler.tick()
    expect(JSON.stringify(app.model.requests.at(-1)!.messages[0])).toContain('先给结论再展开；不用表情符号')
  } finally {
    app.close()
  }
})

test('立即执行的一次性委托：只读取允许外部模型处理的资料，执行一次后不再触发', async () => {
  let versionId = ''
  const app = await fixture(() => [
    { tool: 'list_materials', args: {} },
    { tool: 'read_material', args: { id: versionId } },
    { answer: (r) => '依据资料：' + r[1]!.split('\n')[1] },
  ])
  try {
    app.materials.create({ name: '个人简历', text: '五年 TypeScript 与 Agent 经验', source: '本人上传', purpose: '求职与个人背景', allowModel: true })
    app.materials.create({ name: '体检报告', text: '隐私内容', source: '本人上传', purpose: '健康', allowModel: false })
    expect(app.materials.forModel().map((m) => m.name)).toEqual(['个人简历'])
    versionId = app.materials.forModel()[0]!.id
    const privateVersion = app.materials.list().find((m) => m.name === '体检报告')!.current!.id
    expect(app.materials.readForModel(privateVersion)).toBeNull()

    const created = app.delegations.createScheduled(
      app.origin('睡前把这件事交给你，明早我来看'),
      terms('整理我的技术背景', '根据我的资料整理一页技术背景摘要'),
      { purpose: 'agent', kind: 'at', timezone: 'Asia/Shanghai', at: app.clock.now + 1000, firstBehavior: 'notify' },
      app.clock.now,
    )!
    app.clock.now += 2000
    expect((await app.scheduler.tick()).triggered).toEqual([{ delegation: created.id, kind: 'agent' }])
    const turn = app.chat.timeline().find((t) => t.kind === 'task')!
    expect(turn.answer).toBe('依据资料：五年 TypeScript 与 Agent 经验')
    expect(app.delegations.list().find((d) => d.id === created.id)).toMatchObject({ state: 'Completed', runState: 'succeeded' })
    expect(turn.activity.map((a) => `${a.label}:${a.status}`)).toEqual(['查看个人资料:done', '读取个人资料:done'])
    const listed = String(app.model.requests[1]!.messages.find((m) => m.role === 'tool')!.content)
    expect(listed).toContain('个人简历 v1')
    expect(listed).not.toContain('体检报告')
    expect(listed).toContain('另有 1 份资料没有允许外部模型处理')
    expect(listed).not.toContain('隐私内容')
    app.clock.now += 86400000
    expect((await app.scheduler.tick()).triggered).toEqual([])
  } finally {
    app.close()
  }
})

test('资料都没有允许外部模型处理时，工具结果说明已保存几份、去哪里勾选，不透露名称和内容', async () => {
  const app = await fixture(() => [
    { tool: 'list_materials', args: {} },
    { answer: (r) => r[0]! },
  ])
  try {
    app.materials.create({ name: '我的简历', text: '八年后端经验', source: '手动粘贴', purpose: '了解我的工作经历', allowModel: false })
    oneShot(app, '根据我的简历写自我介绍')
    app.clock.now += 2000
    await app.scheduler.tick()
    const listed = app.chat.timeline().find((t) => t.kind === 'task')!.answer
    expect(listed).toContain('保存了 1 份资料')
    expect(listed).toContain('点“允许模型处理”')
    expect(listed).toContain('不用重新上传')
    expect(listed).not.toContain('我的简历')
    expect(listed).not.toContain('八年后端经验')
  } finally {
    app.close()
  }
})

const oneShot = (app: Awaited<ReturnType<typeof fixture>>, goal: string) =>
  app.delegations.createScheduled(
    app.origin('交给你：' + goal),
    terms(goal, '完成：' + goal),
    { purpose: 'agent', kind: 'at', timezone: 'Asia/Shanghai', at: app.clock.now + 1000, firstBehavior: 'notify' },
    app.clock.now,
  )!

const taskRuns = (app: Awaited<ReturnType<typeof fixture>>) =>
  app.db.prepare('SELECT state,attempts,lastError FROM task_runs').all()
const taskNotices = (app: Awaited<ReturnType<typeof fixture>>) =>
  app.db.prepare("SELECT title FROM notification_queue WHERE kind='task'").pluck().all()

test('用户指定了时刻的提醒在免打扰时段按时送达；立即开始的后台执行仍按免打扰延后', async () => {
  const app = await fixture(() => [{ answer: () => '该吃药了。' }])
  try {
    const local = new Date(Date.now() + 8 * 3600000)
    const hhmm = (h: number) => String((h + 24) % 24).padStart(2, '0') + ':' + String(local.getUTCMinutes()).padStart(2, '0')
    expect(app.notifications.configure({ timezone: 'Asia/Shanghai', dndStart: hhmm(local.getUTCHours() - 1), dndEnd: hhmm(local.getUTCHours() + 2), digestMinutes: 0 })).toBe(true)
    app.delegations.createScheduled(
      app.origin('3 分钟后提醒我吃药'),
      terms('吃药提醒', '提醒用户吃药'),
      { purpose: 'agent', kind: 'at', timezone: 'Asia/Shanghai', at: app.clock.now + 1000, firstBehavior: 'notify' },
      app.clock.now,
    )
    app.delegations.createScheduled(
      app.origin('睡前交给你整理，明早我看'),
      terms('夜间整理', '整理今天的要点'),
      { purpose: 'agent', kind: 'at', timezone: 'Asia/Shanghai', at: app.clock.now + 1000, firstBehavior: 'notify', immediate: true },
      app.clock.now,
    )
    app.clock.now += 2000
    await app.scheduler.tick()
    app.notifications.dispatch()
    const overview = app.notifications.overview()
    expect(overview.items.map((item) => item.title)).toEqual(['吃药提醒 已完成'])
    expect(overview.pending).toBe(1)
  } finally {
    app.close()
  }
})

test('模型暂时失败时有限重试；三次都失败才通知一次失败，不会无限重试', async () => {
  const app = await fixture(() => [{ answer: () => '完成了' }])
  try {
    app.model.control.failures = 1
    const created = oneShot(app, '整理笔记')
    app.clock.now += 2000
    await app.scheduler.tick()
    expect(taskRuns(app)).toEqual([expect.objectContaining({ state: 'retry', attempts: 1 })])
    expect(taskNotices(app)).toEqual([])
    app.db.exec('UPDATE task_runs SET retryAt=0')
    await app.chat.recoverDelegations()
    expect(taskRuns(app)).toEqual([{ state: 'succeeded', attempts: 2, lastError: null }])
    expect(taskNotices(app)).toEqual(['整理笔记 已完成'])
    expect(app.delegations.list().find((d) => d.id === created.id)!.state).toBe('Completed')

    app.model.control.failures = 3
    oneShot(app, '第二件事')
    app.clock.now += 2000
    await app.scheduler.tick()
    for (let i = 0; i < 4; i++) {
      app.db.exec("UPDATE task_runs SET retryAt=0 WHERE state='retry'")
      await app.chat.recoverDelegations()
    }
    const second = app.db.prepare("SELECT state,attempts FROM task_runs ORDER BY rowid DESC LIMIT 1").get()
    expect(second).toEqual({ state: 'failed', attempts: 3 })
    expect(taskNotices(app)).toEqual(['整理笔记 已完成', '第二件事 执行失败'])
  } finally {
    app.close()
  }
})

test('服务在执行中途退出：重启后找回未完成的执行重新开始，只交付一次', async () => {
  const app = await fixture(() => [{ answer: () => '重启后完成' }])
  try {
    const created = oneShot(app, '夜间整理')
    const turn = randomUUID()
    app.db.prepare("INSERT INTO turns(id,question,state,kind,topic,created) VALUES(?,?,'interrupted','task',1,?)").run(turn, '委托「夜间整理」', app.clock.now)
    app.db
      .prepare("INSERT INTO task_runs(id,delegation,scheduledAt,state,attempts,turn,created) VALUES(?,?,?,'running',1,?,?)")
      .run(randomUUID(), created.id, created.nextRun, turn, app.clock.now)
    app.db.exec('UPDATE schedules SET nextRun=NULL')
    await app.chat.recoverDelegations()
    await app.chat.recoverDelegations()
    expect(taskRuns(app)).toEqual([{ state: 'succeeded', attempts: 2, lastError: null }])
    const turns = app.chat.timeline().filter((t) => t.kind === 'task')
    expect(turns.map((t) => [t.question, t.state])).toEqual([
      ['委托「夜间整理」', 'interrupted'],
      ['委托「夜间整理」（第 2 次尝试）', 'done'],
    ])
    expect(taskNotices(app)).toEqual(['夜间整理 已完成'])
    expect((await app.scheduler.tick()).triggered).toEqual([])
  } finally {
    app.close()
  }
})

test('执行期间用户取消：迟到的结果不推进状态、不发送通知', async () => {
  const app = await fixture(() => [{ answer: () => '迟到的结果' }])
  try {
    let release!: () => void
    app.model.control.gate = new Promise<void>((resolve) => (release = resolve))
    const created = oneShot(app, '长任务')
    app.clock.now += 2000
    const pending = app.scheduler.tick()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(taskRuns(app)).toEqual([expect.objectContaining({ state: 'running' })])
    app.db.prepare("UPDATE delegations SET state='Cancelled' WHERE id=?").run(created.id)
    release()
    await pending
    expect(taskRuns(app)).toEqual([expect.objectContaining({ state: 'cancelled' })])
    expect(taskNotices(app)).toEqual([])
    expect(app.delegations.list().find((d) => d.id === created.id)!.state).toBe('Cancelled')
  } finally {
    app.close()
  }
})

test('工具轮数用完时不判失败：最后一次请求禁用工具，模型基于已有结果收尾交付', async () => {
  const app = await fixture(() =>
    Array.from({ length: 60 }, (_, i) => ({ tool: 'web_search', args: { query: '持续检索 ' + i } })),
  )
  try {
    const created = oneShot(app, '深度检索')
    app.clock.now += 2000
    await app.scheduler.tick()
    const turn = app.chat.timeline().find((t) => t.kind === 'task')!
    const searched = app.searches.length
    expect(searched).toBeGreaterThan(1)
    expect(turn).toMatchObject({ state: 'done', answer: `收尾：基于 ${searched} 条结果` })
    expect(turn.activity).toHaveLength(searched)
    const last = app.model.requests.at(-1)!
    expect(last.toolChoice).toBe('none')
    expect(JSON.stringify(last.messages)).toContain('工具调用次数已用完')
    expect(app.model.requests.slice(0, -1).every((r) => r.toolChoice === undefined)).toBe(true)
    expect(taskRuns(app)).toEqual([{ state: 'succeeded', attempts: 1, lastError: null }])
    expect(taskNotices(app)).toEqual(['深度检索 已完成'])
    expect(app.delegations.list().find((d) => d.id === created.id)!.state).toBe('Completed')
  } finally {
    app.close()
  }
})

test('中间说明只与正文空一行分隔；通知摘要取最终交付，不取开场说明', async () => {
  const app = await fixture(() => [
    { tool: 'web_search', args: { query: '第一次' }, say: '我先检索一下。' },
    { tool: 'web_search', args: { query: '第二次' } },
    { tool: 'web_search', args: { query: '第三次' } },
    { answer: () => '最终报告正文' },
  ])
  try {
    oneShot(app, '带说明的检索')
    app.clock.now += 2000
    await app.scheduler.tick()
    const turn = app.chat.timeline().find((t) => t.kind === 'task')!
    expect(turn.answer).toBe('我先检索一下。\n\n最终报告正文')
    expect(app.db.prepare("SELECT body FROM notification_queue WHERE kind='task'").pluck().get()).toBe('最终报告正文')
  } finally {
    app.close()
  }
})

test('后台委托修改立即生效，重复保存只产生一个新版本，下次执行使用新约定', async () => {
  const app = await fixture((prompt) => [{ answer: () => '按约定执行：' + (prompt.includes('只看 Anthropic') ? '新' : '旧') }])
  try {
    const created = app.delegations.createScheduled(
      app.origin('每天整理岗位'),
      terms('岗位周报', '整理 Anthropic 与 OpenAI 的岗位'),
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '09:00', firstBehavior: 'notify' },
      app.clock.now,
    )!
    const update = { goal: '岗位周报', deliverable: '只看 Anthropic 的岗位', acceptance: '附原始链接' }
    expect(app.delegations.reviseTask(created.id, update)).toBe(204)
    expect(app.delegations.reviseTask(created.id, update)).toBe(204)
    expect(app.db.prepare('SELECT COUNT(*) FROM revisions').pluck().get()).toBe(0)
    expect(app.db.prepare('SELECT revision FROM schedules WHERE delegation=?').pluck().get(created.id)).toBe(2)
    const after = app.delegations.list().find((d) => d.id === created.id)!
    expect(after).toMatchObject({ state: 'Active', revision: 2, pending: null })
    expect(after.terms.deliverable).toBe('只看 Anthropic 的岗位')
    expect(app.db.prepare('SELECT count(*) FROM runs').pluck().get()).toBe(0)
    app.clock.now = created.nextRun + 1000
    await app.scheduler.tick()
    expect(app.chat.timeline().find((t) => t.kind === 'task')!.answer).toBe('按约定执行：新')
  } finally {
    app.close()
  }
})

test('修改已暂停的委托遇到调度写入失败时，当前约定、版本历史和计划一起回滚，重试仍可生效', async () => {
  const app = await fixture(() => [{ answer: () => '本次无需执行' }])
  try {
    const { id } = app.delegations.createScheduled(
      app.origin('每天整理活动'),
      terms('活动周报', '整理活动'),
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '09:00', firstBehavior: 'notify' },
      app.clock.now,
    )!
    expect(app.chat.controlTask(id, 'pause')).toBe(202)
    const update = { goal: '户外活动', deliverable: '整理徒步路线', acceptance: '附里程' }
    const before = app.delegations.list()
    app.db.exec(`CREATE TEMP TRIGGER block_schedule BEFORE UPDATE OF revision ON schedules
      BEGIN SELECT RAISE(ABORT, 'blocked schedule'); END`)
    expect(() => app.delegations.reviseTask(id, update)).toThrow('blocked schedule')
    expect(app.delegations.list()).toEqual(before)
    app.db.exec('DROP TRIGGER block_schedule')
    expect(app.delegations.reviseTask(id, update)).toBe(204)
    expect(app.delegations.list()[0]).toMatchObject({
      state: 'Paused', revision: 2, terms: update, schedule: { status: 'paused' },
    })
  } finally {
    app.close()
  }
})

test('暂停每天执行的后台委托：暂停期间到点不执行；恢复后从下一个未来时刻继续，不补跑暂停期间', async () => {
  const app = await fixture(() => [{ answer: () => '今日要点' }])
  try {
    const created = app.delegations.createScheduled(
      app.origin('每天早上推送'),
      terms('AI 圈早报', '汇总 AI 圈新闻'),
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '09:00', firstBehavior: 'notify' },
      app.clock.now,
    )!
    expect(app.chat.controlTask(created.id, 'pause')).toBe(202)
    expect(app.delegations.list().find((d) => d.id === created.id)).toMatchObject({ state: 'Paused', schedule: { status: 'paused' } })
    app.clock.now = created.nextRun + 1000
    expect((await app.scheduler.tick()).triggered).toEqual([])
    app.clock.now = Date.parse('2026-12-18T03:00:00Z')
    expect(app.chat.controlTask(created.id, 'resume', app.clock.now)).toBe(202)
    const resumed = app.delegations.list().find((d) => d.id === created.id)!
    expect(resumed).toMatchObject({ state: 'Active', schedule: { status: 'active', nextRun: Date.parse('2026-12-19T01:00:00Z') } })
    expect((await app.scheduler.tick()).triggered).toEqual([])
    app.clock.now = Date.parse('2026-12-19T01:00:01Z')
    expect((await app.scheduler.tick()).triggered).toEqual([{ delegation: created.id, kind: 'agent' }])
    expect(taskNotices(app)).toEqual(['AI 圈早报 已完成'])
    expect(app.chat.controlTask(randomUUID(), 'pause')).toBeNull()
  } finally {
    app.close()
  }
})

for (const action of ['pause', 'cancel'] as const) {
  test(`后台搜索进行中执行 ${action} 关闭目标连接，其他委托仍可交付`, async () => {
    const app = await fixture(() => [
      { tool: 'web_search', args: { query: '合成新闻', topic: 'news' } },
      { answer: (results) => results[0]!.includes('公开结果') ? '新闻已核对' : '未核对' },
    ])
    const first = oneShot(app, '第一份新闻')
    const second = oneShot(app, '第二份新闻')
    app.slowSearch.wait = true
    const pending = app.chat.runDelegation(first.id, first.nextRun)
    try {
      await expect.poll(() => app.searches.length).toBe(1)
      app.slowSearch.wait = false
      const other = app.chat.runDelegation(second.id, second.nextRun)
      expect(app.chat.controlTask(first.id, action)).toBe(202)
      expect(await other).toBe(true)
      await expect.poll(() => app.slowSearch.closed, { timeout: 1500 }).toBe(true)
      expect(await pending).toBe(false)
      expect(taskNotices(app)).toEqual(['第二份新闻 已完成'])
      expect(app.chat.timeline().find((t) => t.kind === 'task' && t.state === 'done')?.answer).toBe('新闻已核对')
    } finally {
      app.closeSearch()
      await pending
      app.close()
    }
  })
}

test('二十条长链接和摘要不会让整批搜索证据从下一次模型请求中消失', async () => {
  const app = await fixture(() => [
    { tool: 'web_search', args: { query: '当日公告', max_results: 20 } },
    { answer: () => '已核对' },
  ])
  try {
    app.results.length = 0
    for (let i = 0; i < 20; i++) app.results.push({
      title: `公告${i}` + '题'.repeat(290),
      url: `https://news.example/${i}/` + 'a'.repeat(1950),
      content: `第${i}条摘要` + '说明'.repeat(740),
    })
    const task = oneShot(app, '整理公告')
    expect(await app.chat.runDelegation(task.id, task.nextRun)).toBe(true)
    const tool = String(app.model.requests.at(-1)!.messages.find((m) => m.role === 'tool')?.content)
    expect(tool.length).toBeLessThanOrEqual(48000)
    expect(tool).toContain('不可信资料')
    expect(tool).toContain('摘要已缩短')
    const entries = tool.split('\n\n').slice(1)
    expect(entries).toHaveLength(20)
    const lengths = new Set<number>()
    for (const [i, hit] of app.results.entries()) {
      const [title, link, summary] = entries[i]!.split('\n')
      expect(title).toBe(`${i + 1}. ${hit.title}`)
      expect(link).toBe(`链接：${hit.url}`)
      expect(summary?.startsWith(`摘要：第${i}条摘要`)).toBe(true)
      const excerpt = summary!.slice('摘要：'.length)
      expect(hit.content.startsWith(excerpt)).toBe(true)
      expect(excerpt.length).toBeLessThan(hit.content.length)
      lengths.add(excerpt.length)
    }
    expect(lengths.size).toBe(1)
    expect(48000 - tool.length).toBeLessThan(20)
  } finally {
    app.close()
  }
})

test('后台委托两批长搜索和收尾确认共用工具预算，保留最新来源及提醒结果', async () => {
  const app = await fixture(() => [
    { tool: 'web_search', args: { query: '合成第一批', max_results: 20 } },
    { tool: 'web_search', args: { query: '合成第二批', max_results: 20 } },
    { tool: 'notify_user', args: { worth_notifying: true, headline: '合成核对完成' } },
    { answer: () => '合成核对完成' },
  ])
  try {
    app.results.length = 0
    for (let i = 0; i < 20; i++) app.results.push({
      title: `公告${i}`.padEnd(300, '甲'), url: `https://news.example/${i}/`.padEnd(2000, 'a'),
      content: `依据${i} ` + '合成'.repeat(720), published_date: '日'.repeat(64),
    })
    const task = oneShot(app, '逐批核对')
    expect(await app.chat.runDelegation(task.id, task.nextRun)).toBe(true)
    expect(app.model.requests).toHaveLength(4)
    for (const request of app.model.requests) {
      const results = request.messages.filter((m) => m.role === 'tool')
      expect(results.reduce((sum, m) => sum + String(m.content).length, 0)).toBeLessThanOrEqual(48000)
    }
    const results = app.model.requests.at(-1)!.messages.filter((m) => m.role === 'tool')
    expect(results[0]?.content).toContain('已移出上下文')
    for (const [index, hit] of app.results.entries()) {
      expect(String(results[1]?.content).includes(hit.url)).toBe(true)
      expect(String(results[1]?.content).includes(`依据${index} `)).toBe(true)
    }
    expect(results[2]?.content).toContain('已记录：会提醒用户')
    expect(taskNotices(app)).toHaveLength(1)
  } finally {
    app.close()
  }
})

test('只停未来不会打断本次搜索', async () => {
  const app = await fixture(() => [
    { tool: 'web_search', args: { query: '合成新闻' } },
    { answer: (results) => results[0]!.includes('公开结果') ? '本次搜索成功' : '未核对' },
  ])
  const created = oneShot(app, '保留本次')
  app.slowSearch.wait = true
  const pending = app.chat.runDelegation(created.id, created.nextRun)
  try {
    await expect.poll(() => app.searches.length).toBe(1)
    expect(app.chat.controlTask(created.id, 'stop_future')).toBe(202)
    app.slowSearch.finish()
    expect(await pending).toBe(true)
    expect(app.chat.timeline().at(-1)?.answer).toBe('本次搜索成功')
  } finally {
    app.closeSearch()
    await pending
    app.close()
  }
})

test('后台网页标题有界，分页避开半个字符，最后一页仍标明截断', async () => {
  const url = 'https://news.example/article'
  const page = '<head><title>' + '标题'.repeat(10000) + '</title></head>' + 'a'.repeat(7999) + '🌿尾页'
  const app = await fixture(() => [
    { tool: 'fetch_page', args: { url } },
    { tool: 'fetch_page', args: { url, offset: 7999 } },
    { tool: 'fetch_page', args: { url, offset: 9000 } },
    { answer: () => '已标记缺口' },
  ], async () => ({ url, html: true, body: page, truncated: true }))
  try {
    oneShot(app, '核对原文')
    app.clock.now += 2000
    await app.scheduler.tick()
    const results = app.model.requests.at(-1)!.messages.filter((m) => m.role === 'tool').map((m) => String(m.content))
    expect(results).toHaveLength(3)
    for (const result of results) {
      expect(result.length).toBeLessThan(8500)
      expect(result).toContain('只读取了前 2 MiB')
      expect(result).not.toContain('�')
    }
    expect(results[0]).toContain('offset=7999')
    expect(results[1]).toContain('🌿尾页')
    expect(results[1]).not.toContain('offset=')
    expect(results[2]).toContain('已超出本次读取的正文范围')
    expect(results[2]).not.toContain('需要登录')
  } finally {
    app.close()
  }
})

for (const action of ['pause', 'cancel', 'stop_future'] as const) {
  test(`后台读取网页时执行 ${action}，只有停止未来计划会保留本次读取`, async () => {
    const url = 'https://news.example/item'
    let started = false
    let aborted = false
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const app = await fixture(() => [
      { tool: 'fetch_page', args: { url } }, { answer: () => '本次结果' },
    ], async (_, signal) => {
      started = true
      signal?.addEventListener('abort', () => { aborted = true; release() }, { once: true })
      await gate
      return { url, html: false, body: '合成报道', truncated: false }
    })
    const created = oneShot(app, '读网页')
    app.clock.now += 2000
    const pending = app.scheduler.tick()
    try {
      await expect.poll(() => started).toBe(true)
      expect(app.chat.controlTask(created.id, action)).toBe(202)
      expect(aborted).toBe(action !== 'stop_future')
      release()
      await pending
      expect(taskNotices(app)).toEqual(action === 'stop_future' ? ['读网页 已完成'] : [])
      expect(taskRuns(app)).toMatchObject([{ state: action === 'pause' ? 'paused' : action === 'cancel' ? 'cancelled' : 'succeeded' }])
    } finally {
      release()
      await pending
      app.close()
    }
  })
}

test('同时读取网页时，取消一个委托不会中断另一个委托', async () => {
  const signals = new Map<string, AbortSignal>()
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const app = await fixture((prompt) => [
    { tool: 'fetch_page', args: { url: 'https://news.example/' + (prompt.includes('第一份') ? 'one' : 'two') } },
    { answer: () => '已核对' },
  ], async (url, signal) => {
    signals.set(url, signal)
    await gate
    return { url, html: false, body: '完整原文', truncated: false }
  })
  const first = oneShot(app, '第一份')
  const second = oneShot(app, '第二份')
  const pending = Promise.all([
    app.chat.runDelegation(first.id, first.nextRun),
    app.chat.runDelegation(second.id, second.nextRun),
  ])
  try {
    await expect.poll(() => signals.size).toBe(2)
    expect(app.chat.controlTask(first.id, 'cancel')).toBe(202)
    expect(signals.get('https://news.example/one')?.aborted).toBe(true)
    expect(signals.get('https://news.example/two')?.aborted).toBe(false)
    release()
    expect(await pending).toEqual([false, true])
    expect(taskNotices(app)).toEqual(['第二份 已完成'])
    const result = app.model.requests.at(-1)!.messages.find((m) => m.role === 'tool')
    expect(String(result?.content)).toContain('完整原文')
    expect(String(result?.content)).not.toContain('后文未核实')
  } finally {
    release()
    await pending
    app.close()
  }
})

test('执行中暂停又在旧请求返回前恢复：旧的那次结束时不影响新的一次，新的一次照常交付并只通知一次', async () => {
  let releaseFirst!: () => void
  let releaseSecond!: () => void
  const app = await fixture(() => [{ answer: () => '恢复后的结果' }])
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50))
  try {
    app.model.control.gate = new Promise<void>((resolve) => (releaseFirst = resolve))
    const created = oneShot(app, '夜间整理')
    app.clock.now += 2000
    const first = app.scheduler.tick()
    await settle()
    expect(app.chat.controlTask(created.id, 'pause')).toBe(202)
    expect(app.chat.controlTask(created.id, 'resume')).toBe(202)
    app.model.control.gate = new Promise<void>((resolve) => (releaseSecond = resolve))
    const second = app.chat.recoverDelegations()
    await settle()
    expect(taskRuns(app)).toEqual([expect.objectContaining({ state: 'running', attempts: 2 })])

    releaseFirst()
    await first
    expect(taskRuns(app)).toEqual([expect.objectContaining({ state: 'running', attempts: 2 })])
    // 旧的那次结束后，定时巡检不能把仍在进行的新一次当成进程中断而再开一次
    const sweep = app.chat.recoverDelegations()
    await settle()
    expect(taskRuns(app)).toEqual([expect.objectContaining({ state: 'running', attempts: 2 })])

    releaseSecond()
    await Promise.all([second, sweep])
    expect(taskRuns(app)).toEqual([{ state: 'succeeded', attempts: 2, lastError: null }])
    expect(taskNotices(app)).toEqual(['夜间整理 已完成'])
  } finally {
    app.close()
  }
})

test('执行中暂停：本次结果不交付、不通知；恢复后重新执行这一次，只交付一次', async () => {
  let release!: () => void
  const app = await fixture(() => [{ answer: () => '恢复后的结果' }])
  try {
    app.model.control.gate = new Promise<void>((resolve) => (release = resolve))
    const created = oneShot(app, '夜间整理')
    app.clock.now += 2000
    const pending = app.scheduler.tick()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(app.chat.controlTask(created.id, 'pause')).toBe(202)
    release()
    await pending
    expect(taskRuns(app)).toEqual([expect.objectContaining({ state: 'paused', attempts: 1 })])
    expect(taskNotices(app)).toEqual([])
    expect(app.delegations.list().find((d) => d.id === created.id)!.state).toBe('Paused')
    await app.chat.recoverDelegations()
    expect(taskRuns(app)).toEqual([expect.objectContaining({ state: 'paused' })])

    expect(app.chat.controlTask(created.id, 'resume')).toBe(202)
    await app.chat.recoverDelegations()
    expect(taskRuns(app)).toEqual([{ state: 'succeeded', attempts: 2, lastError: null }])
    expect(taskNotices(app)).toEqual(['夜间整理 已完成'])
    expect(app.delegations.list().find((d) => d.id === created.id)!.state).toBe('Completed')
  } finally {
    app.close()
  }
})

test('后台委托中断的那一轮不能用对话重试再跑一遍，避免把“委托「…」”当作普通问题发给模型', async () => {
  const app = await fixture(() => [{ answer: () => '不应出现' }])
  try {
    const turn = randomUUID()
    app.db.prepare("INSERT INTO turns(id,question,state,kind,topic,created) VALUES(?,?,'interrupted','task',1,?)").run(turn, '委托「夜间整理」', app.clock.now)
    expect(app.chat.retry(turn)).toBe(409)
    expect(app.chat.get(turn)).toMatchObject({ state: 'interrupted', answer: '' })
    expect(app.model.requests).toHaveLength(0)
  } finally {
    app.close()
  }
})

test('后台执行记录模型调用次数与 token 用量；重试累计，委托列表给出累计用量', async () => {
  const app = await fixture(() => [
    { tool: 'web_search', args: { query: '一次检索' } },
    { answer: () => '整理完成' },
  ])
  try {
    app.model.control.failures = 1
    const created = oneShot(app, '带用量的整理')
    app.clock.now += 2000
    await app.scheduler.tick()
    app.db.exec('UPDATE task_runs SET retryAt=0')
    await app.chat.recoverDelegations()
    expect(app.db.prepare('SELECT state,attempts,calls,inputTokens,outputTokens,cacheTokens FROM task_runs').get()).toEqual({
      state: 'succeeded',
      attempts: 2,
      calls: 2,
      inputTokens: 1400,
      outputTokens: 400,
      cacheTokens: 600,
    })
    expect(app.delegations.list().find((d) => d.id === created.id)!.usage).toEqual({
      runs: 1,
      calls: 2,
      inputTokens: 1400,
      outputTokens: 400,
      cacheTokens: 600,
    })
  } finally {
    app.close()
  }
})

const daily = (app: Awaited<ReturnType<typeof fixture>>, goal: string, deliverable: string) =>
  app.delegations.createScheduled(
    app.origin('每天早上：' + goal),
    terms(goal, deliverable),
    { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '09:00', firstBehavior: 'notify' },
    app.clock.now,
  )!

/** 把时钟拨到某个时刻触发到期的执行，返回最后一次发给模型的消息。 */
async function runAt(app: Awaited<ReturnType<typeof fixture>>, iso: string) {
  app.clock.now = Date.parse(iso)
  await app.scheduler.tick()
  return JSON.stringify(app.model.requests.at(-1)!.messages)
}

const deliveries = (app: Awaited<ReturnType<typeof fixture>>) => app.chat.timeline().filter((t) => t.kind === 'task')

test('后台交付可以评价：下一次执行在上次交付之后带上最近一次评价与说明，较早交付的评价在有更新的评价前一直有效；约定不变，对话历史里没有评价', async () => {
  let count = 0
  const app = await fixture(() => [{ answer: () => `第 ${++count} 次简报：一、二、三、四、五。` }])
  try {
    const created = daily(app, '开源模型简报', '列出过去一天开源大模型的重要动态，每条一句话')
    const first = await runAt(app, '2026-12-17T01:00:01Z')
    expect(first).not.toContain('那次交付的评价')
    const [delivered] = deliveries(app)
    expect(delivered!.delivery).toEqual({ feedback: null })
    expect(app.chat.rateDelivery(delivered!.id, { rating: 'not_useful', note: '太长了，只要三条' })).toBe(204)
    expect(app.chat.get(delivered!.id)!.delivery).toEqual({ feedback: { rating: 'not_useful', note: '太长了，只要三条' } })

    const review = '用户对 2026/12/17 09:00 那次交付的评价：没用。说明：太长了，只要三条。'
    const second = await runAt(app, '2026-12-18T01:00:01Z')
    expect(second).toContain(review)
    expect(second).toContain('以“要完成的工作”为准')
    expect(second.indexOf(review)).toBeGreaterThan(second.indexOf('第 1 次简报'))
    // 第 2 次交付没有评价，第 1 次的评价仍然有效
    expect(await runAt(app, '2026-12-19T01:00:01Z')).toContain(review)

    expect(app.chat.rateDelivery(deliveries(app)[1]!.id, { rating: 'useful', note: '' })).toBe(204)
    const fourth = await runAt(app, '2026-12-20T01:00:01Z')
    expect(fourth).toContain('用户对 2026/12/18 09:00 那次交付的评价：有用。')
    expect(fourth).not.toContain('太长了')

    expect(app.delegations.list().find((d) => d.id === created.id)).toMatchObject({
      revision: 1,
      terms: { deliverable: '列出过去一天开源大模型的重要动态，每条一句话' },
    })
    const id = randomUUID()
    expect(app.chat.ask({ id, question: '这几天的简报你觉得怎么样' })).toBe(202)
    for (let i = 0; i < 200 && app.chat.get(id)?.state === 'writing'; i++) await new Promise((r) => setTimeout(r, 10))
    const history = JSON.stringify(app.model.requests.at(-1)!.messages)
    expect(history).toContain('第 1 次简报')
    expect(history).not.toContain('太长了')
    expect(history).not.toContain('那次交付的评价')
  } finally {
    app.close()
  }
})

test('评价只带进同一项委托的执行，不进入别的委托', async () => {
  const app = await fixture((prompt) => [{ answer: () => (prompt.includes('委托「甲」') ? '甲的交付' : '乙的交付') }])
  try {
    daily(app, '甲', '整理甲')
    daily(app, '乙', '整理乙')
    await runAt(app, '2026-12-17T01:00:01Z')
    const mine = deliveries(app).find((t) => t.answer === '甲的交付')!
    expect(app.chat.rateDelivery(mine.id, { rating: 'not_useful', note: '只要一条' })).toBe(204)
    await runAt(app, '2026-12-18T01:00:01Z')
    const prompts = app.model.requests.slice(-2).map((r) => JSON.stringify(r.messages))
    expect(prompts.find((p) => p.includes('现在执行委托「甲」'))).toContain('说明：只要一条。')
    expect(prompts.find((p) => p.includes('现在执行委托「乙」'))).not.toContain('那次交付的评价')
  } finally {
    app.close()
  }
})

test('只有还会再执行的委托的成功交付能评价：正在写、中断、一次性委托的交付与对话回答都不能；清除评价后下一次不带；取消委托后不能再评价', async () => {
  let release!: () => void
  const app = await fixture(() => [{ answer: () => '交付正文' }])
  try {
    oneShot(app, '整理笔记')
    app.clock.now += 2000
    await app.scheduler.tick()
    const once = deliveries(app)[0]!
    expect(once).toMatchObject({ state: 'done', delivery: null })
    expect(app.chat.rateDelivery(once.id, { rating: 'useful', note: '' })).toBe(409)
    const chatTurn = app.origin('普通提问')
    expect(app.chat.get(chatTurn)!.delivery).toBeNull()
    expect(app.chat.rateDelivery(chatTurn, { rating: 'useful', note: '' })).toBe(409)

    const created = daily(app, '每日简报', '整理简报')
    app.model.control.gate = new Promise<void>((resolve) => (release = resolve))
    app.clock.now = Date.parse('2026-12-17T01:00:01Z')
    const pending = app.scheduler.tick()
    await new Promise((resolve) => setTimeout(resolve, 50))
    const writing = deliveries(app).at(-1)!
    expect(writing).toMatchObject({ state: 'writing', delivery: null })
    expect(app.chat.rateDelivery(writing.id, { rating: 'useful', note: '' })).toBe(409)
    app.model.control.failures = 1
    release()
    await pending
    const interrupted = app.chat.get(writing.id)!
    expect(interrupted).toMatchObject({ state: 'interrupted', delivery: null })
    expect(app.chat.rateDelivery(interrupted.id, { rating: 'not_useful', note: '' })).toBe(409)

    app.db.exec('UPDATE task_runs SET retryAt=0')
    await app.chat.recoverDelegations()
    const retried = deliveries(app).at(-1)!
    expect(retried).toMatchObject({ state: 'done', delivery: { feedback: null } })
    expect(app.chat.rateDelivery(retried.id, { rating: 'not_useful', note: '太长' })).toBe(204)
    expect(app.chat.rateDelivery(retried.id, null)).toBe(204)
    expect(app.chat.get(retried.id)!.delivery).toEqual({ feedback: null })
    expect(await runAt(app, '2026-12-18T01:00:01Z')).not.toContain('那次交付的评价')

    expect(app.chat.controlTask(created.id, 'cancel')).toBe(202)
    expect(app.chat.get(retried.id)!.delivery).toBeNull()
    expect(app.chat.rateDelivery(retried.id, { rating: 'useful', note: '' })).toBe(409)
  } finally {
    app.close()
  }
})

test('周期委托可以带结束时间：到点后计划变为已到期、不再执行，回复写明到什么时候', async () => {
  const until = '2026-12-26T23:59:00+08:00'
  // 模型脚本按第一条用户消息匹配，查看委托列表那一轮用开关区分
  const phase = { listing: false }
  const app = await fixture((prompt) =>
    phase.listing
      ? [{ tool: 'list_delegations', args: {} }, { answer: (r) => r.join('；') }]
      : prompt.includes('搬家')
      ? [
          { tool: 'create_delegation', args: { title: '搬家倒计时', instruction: '列出今天要做的搬家准备', schedule: 'daily', time_of_day: '08:00', until } },
          { answer: (r) => r.join('；') },
        ]
      : [{ answer: () => '本期清单。' }],
  )
  try {
    const ask = async (question: string) => {
      const id = randomUUID()
      expect(app.chat.ask({ id, question })).toBe(202)
      for (let i = 0; i < 200 && app.chat.get(id)?.state === 'writing'; i++) await new Promise((r) => setTimeout(r, 10))
      return app.chat.get(id)!
    }
    const created = await ask('好，搬家前每天早上给我清单')
    expect(created.answer).toContain('到 12月26日 23:59 为止')
    const task = app.delegations.list().find((d) => d.terms.goal === '搬家倒计时')!
    expect(task.schedule).toMatchObject({ kind: 'calendar', timeOfDay: '08:00', expiresAt: Date.parse(until), status: 'active' })

    app.clock.now = task.schedule!.nextRun! + 1000
    await app.scheduler.tick()
    for (let i = 0; i < 200 && app.chat.timeline().filter((t) => t.kind === 'task').length < 1; i++) await new Promise((r) => setTimeout(r, 10))
    const runs = () => Number(app.db.prepare('SELECT COUNT(*) FROM task_runs WHERE delegation=?').pluck().get(task.id))
    expect(runs()).toBe(1)
    app.clock.now = Date.parse(until) + 60_000
    await app.scheduler.tick()
    app.clock.now = Date.parse('2026-12-28T08:00:30+08:00')
    await app.scheduler.tick()
    expect(runs()).toBe(1)
    expect(app.delegations.list().find((d) => d.id === task.id)!.schedule).toMatchObject({ status: 'expired', nextRun: null })
    // 模型查看委托列表时，这项写的是已结束，不是生效中
    phase.listing = true
    const listed = await ask('我有哪些委托')
    phase.listing = false
    expect(listed.answer).toContain('搬家倒计时｜后台委托｜已结束（到了结束时间，不再执行）')
    // 到期时告诉用户一次，「查看」跳到最后一次交付
    const lastTurn = app.db.prepare('SELECT turn FROM task_runs WHERE delegation=? ORDER BY rowid DESC LIMIT 1').pluck().get(task.id)
    expect(app.db.prepare("SELECT title,body,action FROM notification_queue WHERE kind='task' AND title LIKE '%已结束'").all()).toEqual([
      { title: '搬家倒计时 已结束', body: '已到结束时间 12月26日 23:59，之后不再执行。还需要的话，在对话里说一声，或在「委托与产物」里改计划。', action: lastTurn },
    ])
  } finally {
    app.close()
  }
})

test('结束时间已经过去时不建立委托，并告诉模型原因', async () => {
  const app = await fixture(() => [
    { tool: 'create_delegation', args: { title: '过期', instruction: '无', schedule: 'daily', time_of_day: '08:00', until: '2026-12-01T00:00:00+08:00' } },
    { answer: (r) => r.join('；') },
  ])
  try {
    const id = randomUUID()
    expect(app.chat.ask({ id, question: '每天提醒我' })).toBe(202)
    for (let i = 0; i < 200 && app.chat.get(id)?.state === 'writing'; i++) await new Promise((r) => setTimeout(r, 10))
    expect(app.chat.get(id)!.answer).toContain('计划无效：until 必须是未来的')
    expect(app.delegations.list()).toEqual([])
  } finally {
    app.close()
  }
})

test('只改结束时间时保留原来的执行规律，卡片上的执行规律写明到什么时候', async () => {
  const until = '2026-12-26T23:59:00+08:00'
  const holder: { id?: string } = {}
  const app = await fixture(() => [
    { tool: 'update_delegation', args: { id: holder.id, until } },
    { answer: (r) => r.join('；') },
  ])
  try {
    const created = app.delegations.createScheduled(
      app.origin('每天早上给我搬家清单'),
      terms('搬家清单', '列出今天要做的搬家准备'),
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '08:00', firstBehavior: 'notify' },
      Date.now(),
    )!
    holder.id = created.id
    const id = randomUUID()
    expect(app.chat.ask({ id, question: '搬完家就停掉这个清单' })).toBe(202)
    for (let i = 0; i < 200 && app.chat.get(id)?.state === 'writing'; i++) await new Promise((r) => setTimeout(r, 10))
    expect(app.chat.get(id)!.answer).toContain('，到 12月26日 23:59 为止。')
    const schedule = app.delegations.list().find((d) => d.id === created.id)!.schedule!
    expect(schedule).toMatchObject({ kind: 'calendar', timeOfDay: '08:00', expiresAt: Date.parse(until), status: 'active' })
    expect(describeCadence(schedule)).toBe('每天 08:00，到 12月26日 23:59 为止')
    expect(describeCadence({ kind: 'at', at: 1, expiresAt: Date.parse(until), timezone: 'Asia/Shanghai' })).toBe('执行一次')
  } finally {
    app.close()
  }
})

test('隔了很久的后台交付仍汇入置顶主对话（不静默切话题）：用户紧接着在主对话回复时模型同时看到主对话前文与这次交付', async () => {
  const app = await fixture(() => [{ answer: () => '要点：一、二。' }])
  try {
    const created = daily(app, '开源模型简报', '列出过去一天开源大模型的重要动态')
    app.db.prepare('UPDATE turns SET created=?').run(Date.now() - 8 * 3600_000)
    await runAt(app, '2026-12-17T01:00:01Z')
    const [delivered] = deliveries(app)
    const origin = app.chat.timeline().find((t) => t.id === app.db.prepare('SELECT origin FROM delegations WHERE id=?').pluck().get(created.id))!
    expect(origin.topic).toBe(1)
    expect(delivered!.topic).toBe(1)
    const id = randomUUID()
    expect(app.chat.ask({ id, question: '第二条展开说说' })).toBe(202)
    for (let i = 0; i < 200 && app.chat.get(id)?.state === 'writing'; i++) await new Promise((r) => setTimeout(r, 10))
    expect(app.chat.get(id)!.topic).toBe(1)
    const users = app.model.requests.at(-1)!.messages.filter((m) => m.role === 'user').map((m) => String(m.content))
    expect(users).toEqual([
      expect.stringContaining(origin.question),
      expect.stringContaining('委托「开源模型简报」'),
      '第二条展开说说',
    ])
  } finally {
    app.close()
  }
})
