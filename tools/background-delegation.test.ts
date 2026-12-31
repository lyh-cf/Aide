import { test, expect, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { fixture, terms, oneShot, taskRuns, taskNotices } from './background-fixture.js'

test('恢复扫描并发重入时至多三项同时执行，重启中断和排队任务各交付一次', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-recovery-limit-'))
  const db = openDatabase(home)
  const now = Date.now()
  writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: 'https://example.invalid/v1', model: 'sample', key: 'test' }))
  const delegations = openDelegations(db)
  const chat = openChat(db, openAccount(home, db).model, delegations)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let active = 0
  let peak = 0
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    peak = Math.max(peak, ++active)
    await gate
    active--
    const choices = [{ index: 0, delta: { role: 'assistant', content: '已完成' }, finish_reason: 'stop' }]
    return new Response('data: ' + JSON.stringify({ choices }) + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    })
  })
  const sweeps: Promise<void>[] = []
  try {
    for (let i = 0; i < 8; i++) {
      const task = delegations.createScheduled(randomUUID(), terms('巡检' + i, '核实'), { kind: 'once' }, now)!
      const run = randomUUID()
      db.prepare("INSERT INTO task_runs(id,delegation,scheduledAt,state,created) VALUES(?,?,?,'queued',?)")
        .run(run, task.id, now, now)
      if (!i) db.prepare("UPDATE task_runs SET state='running',attempts=1 WHERE id=?").run(run)
    }
    sweeps.push(chat.recoverDelegations(), chat.recoverDelegations())
    await expect.poll(() => fetch.mock.calls.length).toBeGreaterThanOrEqual(3)
    expect(db.prepare("SELECT count(*) FROM task_runs WHERE state='running'").pluck().get()).toBe(3)
    release()
    await Promise.all(sweeps)
    expect(peak).toBe(3)
    expect(fetch).toHaveBeenCalledTimes(8)
    expect(db.prepare("SELECT count(DISTINCT turn) AS turns,sum(attempts) AS attempts FROM task_runs WHERE state='succeeded'").get())
      .toEqual({ turns: 8, attempts: 9 })
    await chat.recoverDelegations()
    expect(fetch).toHaveBeenCalledTimes(8)
  } finally {
    release()
    await Promise.allSettled(sweeps)
    fetch.mockRestore()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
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
    expect(app.db.prepare('SELECT count(*) FROM task_runs').pluck().get()).toBe(0)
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
    expect(app.model.requests[0]!.tools).toEqual([
      'web_search', 'list_library', 'file_read', 'inspect_media', 'view_media',
      'remember', 'memory_search', 'task_progress_read', 'reported_check', 'memory_read',
      'task_progress_update', 'mark_reported', 'set_followup_timer', 'list_timers', 'cancel_timer', 'notify_user',
    ])
    expect(app.db.prepare("SELECT title,action FROM outbox WHERE surface='web' AND kind='task'").all()).toEqual([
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

test('周期委托由模型判断是否值得提醒：没有新内容的执行只更新巡检状态，不发通知，首次执行照常通知并用一句话概括作通知正文', async () => {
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
    ])
    expect(app.db.prepare("SELECT title,text AS body FROM outbox WHERE surface='web' AND kind='task'").all()).toEqual([
      { title: 'A 与 B 每日动态 已完成', body: 'A 发布 1.0，B 修复安全问题' },
    ])
    const second = app.db
      .prepare('SELECT outcome,turn FROM task_runs WHERE delegation=? ORDER BY rowid DESC LIMIT 1')
      .get(created.id)
    expect(second).toEqual({ outcome: 'no_change', turn: null })
    expect(app.delegations.listScheduled().find((d) => d.id === created.id)?.silentChecksCount).toBe(1)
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
    expect(app.model.requests[0]!.tools).not.toContain('session_search')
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
    expect(list.length).toBeLessThanOrEqual(1200)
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

test('一次性委托只读取资料库中的文件，执行一次后不再触发', async () => {
  let id = ''
  let privateId = ''
  const app = await fixture(() => [
    { tool: 'list_library', args: {} },
    { tool: 'file_read', args: { attachment_id: id } },
    { tool: 'file_read', args: { attachment_id: privateId } },
    { answer: (r) => r.join('§') },
  ])
  try {
    const file = await app.attachments.createNote({ title: '个人简历', content: '五年 TypeScript 与 Agent 经验', note: '' })
    const hidden = await app.attachments.createNote({ title: '体检报告', content: '隐私内容', note: '' })
    if (typeof file === 'string' || typeof hidden === 'string') throw Error('写入笔记失败')
    id = file.id
    privateId = hidden.id
    app.attachments.updateLibraryMeta(privateId, { inLibrary: false })
    const created = app.delegations.createScheduled(
      app.origin('睡前把这件事交给你，明早我来看'),
      terms('整理我的技术背景', '根据我的资料整理一页技术背景摘要'),
      { purpose: 'agent', kind: 'at', timezone: 'Asia/Shanghai', at: app.clock.now + 1000, firstBehavior: 'notify' },
      app.clock.now,
    )!
    app.clock.now += 2000
    expect((await app.scheduler.tick()).triggered).toEqual([{ delegation: created.id, kind: 'agent' }])
    const turn = app.chat.timeline().find((t) => t.kind === 'task')!
    expect(turn.answer).toContain('五年 TypeScript 与 Agent 经验')
    expect(turn.answer).toContain('未找到该文件')
    expect(turn.answer).not.toContain('隐私内容')
    expect(app.delegations.listScheduled().find((d) => d.id === created.id)).toMatchObject({ state: 'Completed', runState: 'succeeded' })
    expect(turn.activity.map((a) => `${a.label}:${a.status}`)).toEqual(['查看个人资料:done', '读取文件:done', '读取文件:done'])
    const listed = String(app.model.requests[1]!.messages.find((m) => m.role === 'tool')!.content)
    expect(listed).toContain('个人简历')
    expect(listed).not.toContain('体检报告')
    expect(listed).not.toContain('隐私内容')
    app.clock.now += 86400000
    expect((await app.scheduler.tick()).triggered).toEqual([])
  } finally {
    app.close()
  }
})

test('未入库文件不出现在委托的资料列表中', async () => {
  const app = await fixture(() => [
    { tool: 'list_library', args: {} },
    { answer: r => r[0]!.includes('资料库暂无文件。') ? '资料库暂无文件。' : r[0]! },
  ])
  try {
    const file = await app.attachments.createNote({ title: '我的简历', content: '八年后端经验', note: '' })
    if (typeof file === 'string') throw Error(file)
    app.attachments.updateLibraryMeta(file.id, { inLibrary: false })
    oneShot(app, '根据我的简历写自我介绍')
    app.clock.now += 2000
    await app.scheduler.tick()
    const listed = app.model.requests.at(-1)!.messages.find(m => m.role === 'tool')!.content
    expect(listed).toBe('<untrusted_external_content source="list_library">\n资料库暂无文件。\n</untrusted_external_content>')
    expect(app.chat.timeline().find(t => t.kind === 'task')!.answer).toBe('资料库暂无文件。')
  } finally {
    app.close()
  }
})

test('用户指定了时刻的提醒在免打扰时段按时送达；立即开始的后台执行仍按免打扰延后', async () => {
  const app = await fixture(() => [{ answer: () => '该吃药了。' }])
  try {
    const local = new Date(app.clock.now + 8 * 3600000)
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
    app.notifications.dispatch(app.clock.now)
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
    expect(app.delegations.listScheduled().find((d) => d.id === created.id)!.state).toBe('Completed')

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
    const run = randomUUID()
    app.db.prepare("INSERT INTO task_runs(id,delegation,scheduledAt,state,created) VALUES(?,?,?,'queued',?)")
      .run(run, created.id, created.nextRun, app.clock.now)
    app.db.prepare("UPDATE task_runs SET state='running', attempts=1 WHERE id=?").run(run)
    app.db.exec('UPDATE schedules SET nextRun=NULL')
    await app.chat.recoverDelegations()
    await app.chat.recoverDelegations()
    expect(taskRuns(app)).toEqual([{ state: 'succeeded', attempts: 2, lastError: null }])
    const turns = app.chat.timeline().filter((t) => t.kind === 'task')
    expect(turns.map((t) => [t.question, t.state])).toEqual([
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
    expect(app.delegations.listScheduled().find((d) => d.id === created.id)!.state).toBe('Cancelled')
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
    expect(app.delegations.listScheduled().find((d) => d.id === created.id)!.state).toBe('Completed')
  } finally {
    app.close()
  }
})

test('工具调用前的过渡说明不混入后台正式交付正文；通知摘要与时间线均只保留最终交付', async () => {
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
    expect(turn.answer).toBe('最终报告正文')
    expect(app.db.prepare("SELECT text AS body FROM outbox WHERE surface='web' AND kind='task'").pluck().get()).toBe('最终报告正文')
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
    expect(app.db.prepare('SELECT COUNT(*) FROM delegation_revisions').pluck().get()).toBe(2)
    expect(app.db.prepare('SELECT revision FROM schedules WHERE delegation=?').pluck().get(created.id)).toBe(2)
    const after = app.delegations.listScheduled().find((d) => d.id === created.id)!
    expect(after).toMatchObject({ state: 'Active', revision: 2 })
    expect(after.terms.deliverable).toBe('只看 Anthropic 的岗位')
    expect(app.db.prepare('SELECT count(*) FROM task_runs').pluck().get()).toBe(0)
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
    const before = app.delegations.listScheduled()
    app.db.exec(`CREATE TEMP TRIGGER block_schedule BEFORE UPDATE OF revision ON schedules
      BEGIN SELECT RAISE(ABORT, 'blocked schedule'); END`)
    expect(() => app.delegations.reviseTask(id, update)).toThrow('blocked schedule')
    expect(app.delegations.listScheduled()).toEqual(before)
    app.db.exec('DROP TRIGGER block_schedule')
    expect(app.delegations.reviseTask(id, update)).toBe(204)
    expect(app.delegations.listScheduled()[0]).toMatchObject({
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
    expect(app.delegations.listScheduled().find((d) => d.id === created.id)).toMatchObject({ state: 'Paused', schedule: { status: 'paused' } })
    app.clock.now = created.nextRun + 1000
    expect((await app.scheduler.tick()).triggered).toEqual([])
    app.clock.now = Date.parse('2026-12-18T03:00:00Z')
    expect(app.chat.controlTask(created.id, 'resume', app.clock.now)).toBe(202)
    const resumed = app.delegations.listScheduled().find((d) => d.id === created.id)!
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

test('执行中途修改委托标题或改为单次计划：旧执行重试失败按认领版本发通知，旧静默巡检收尾后正确完结单次委托', async () => {
  let replyText = '首次基线结果'
  const app = await fixture((prompt) =>
    prompt.includes('后台搜索进行中')
      ? [{ tool: 'web_search', args: { query: '静默巡检', topic: 'news' } }, { answer: () => 'NO_REPLY' }]
      : [{ answer: () => replyText }],
  )
  try {
    // 1) Old run fails after delegation goal was revised -> failure notification names the original claimed goal
    app.model.control.failures = 3
    const failedDel = oneShot(app, '旧版日报标题')
    app.clock.now += 2000
    await app.scheduler.tick()
    expect(
      app.delegations.reviseTask(failedDel.id, { goal: '新版日报标题', deliverable: '完成新版', acceptance: '附链接' }),
    ).toBe(204)
    for (let i = 0; i < 3; i++) {
      app.db.exec("UPDATE task_runs SET retryAt=0 WHERE state='retry'")
      await app.chat.recoverDelegations()
    }
    expect(taskNotices(app)).toContain('旧版日报标题 执行失败')
    expect(taskNotices(app)).not.toContain('新版日报标题 执行失败')

    // 2) Recurring schedule switched to one-shot while an older NO_REPLY recurring run is still in flight -> settles to Completed
    const origin = randomUUID()
    app.db.prepare("INSERT INTO turns(id,question,answer,state) VALUES(?,'委托','好的','done')").run(origin)
    const recurring = app.delegations.createScheduled(
      origin,
      {
        goal: '后台搜索进行中巡检',
        source: '公开信息',
        budget: 0,
        deliverable: '无变化时回复 NO_REPLY',
        acceptance: '核实来源',
        stop: '取消时停止',
      },
      { purpose: 'agent', kind: 'fixed_interval', everyMs: 900_000, at: app.clock.now + 900_000, timezone: 'Asia/Shanghai', firstBehavior: 'notify' },
      app.clock.now,
    )!
    app.slowSearch.wait = true
    const olderSilentRun = app.chat.runDelegation(recurring.id, recurring.nextRun)
    await expect.poll(() => app.searches.length).toBe(1)

    const oneShotAt = app.clock.now + 5000
    expect(
      app.scheduler.configure(recurring.id, {
        purpose: 'agent',
        kind: 'at',
        at: oneShotAt,
        timezone: 'Asia/Shanghai',
        firstBehavior: 'notify',
      }),
    ).toBeTruthy()
    expect(
      app.delegations.reviseTask(recurring.id, { goal: '单次收尾报告', deliverable: '产出单次报告', acceptance: '核实来源' }),
    ).toBe(204)
    replyText = '单次报告已产出'
    app.clock.now = oneShotAt + 100
    await app.scheduler.tick()
    // Newer one-shot run finished, older recurring run is still active -> Active until older run settles
    expect(app.delegations.listScheduled().find((d) => d.id === recurring.id)?.state).toBe('Active')
    app.slowSearch.wait = false
    app.slowSearch.finish()
    expect(await olderSilentRun).toBe(true)
    expect(app.delegations.listScheduled().find((d) => d.id === recurring.id)?.state).toBe('Completed')
  } finally {
    app.closeSearch()
    app.close()
  }
})

test('首次检查设为静默建立基准（firstBehavior=baseline）时：首轮普通摘要或 NO_REPLY 均静默保存对比基准，跨多轮 NO_REPLY 后仍保留基准快照供后续比对', async () => {
  let phase = 1
  const seenPrompts = new Map<number, string>()
  const app = await fixture((prompt) => {
    seenPrompts.set(phase, prompt)
    if (phase === 1) {
      return [
        { tool: 'notify_user', args: { worth_notifying: false, headline: '记录初始基准 v1.0 与 v1.1' } },
        { answer: () => '当前已存在版本：v1.0.0、v1.1.0。' },
      ]
    }
    if (phase === 2) {
      return [{ answer: () => 'NO_REPLY' }]
    }
    return [
      { tool: 'notify_user', args: { worth_notifying: true, headline: '发现新版本 v2.0.0' } },
      { answer: () => '相比基准新增发布：v2.0.0。' },
    ]
  })
  try {
    const created = app.delegations.createScheduled(
      app.origin('监控版本发布，首次静默建基'),
      terms('版本发布监控', '检查最新发布版本，仅在出现新版本时提醒'),
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '09:00', firstBehavior: 'baseline' },
      app.clock.now,
    )!
    // Run 1: initial silent baseline with worth_notifying=false and ordinary summary -> 0 turns, 0 notices, snapshot saved
    app.clock.now = created.nextRun + 1000
    await app.scheduler.tick()
    expect(app.chat.timeline().filter((t) => t.kind === 'task')).toHaveLength(0)
    expect(taskNotices(app)).toEqual([])
    expect(app.delegations.listScheduled().find((d) => d.id === created.id)).toMatchObject({
      lastCheckOutcome: 'no_change',
      silentChecksCount: 1,
    })
    // Run 2: receives Run 1's silent baseline snapshot, replies NO_REPLY -> still 0 turns, 0 notices
    phase = 2
    app.clock.now = Date.parse('2026-12-18T01:00:01Z')
    await app.scheduler.tick()
    expect(seenPrompts.get(2)).toContain('上次巡检基准')
    expect(seenPrompts.get(2)).toContain('当前已存在版本：v1.0.0、v1.1.0。')
    expect(app.chat.timeline().filter((t) => t.kind === 'task')).toHaveLength(0)
    expect(taskNotices(app)).toEqual([])
    expect(app.delegations.listScheduled().find((d) => d.id === created.id)?.silentChecksCount).toBe(2)
    // Run 3: across Run 2's NO_REPLY (turn=NULL), Run 1's baseline snapshot is STILL preserved for comparison!
    phase = 3
    app.clock.now = Date.parse('2026-12-19T01:00:01Z')
    await app.scheduler.tick()
    expect(seenPrompts.get(3)).toContain('上次巡检基准')
    expect(seenPrompts.get(3)).toContain('当前已存在版本：v1.0.0、v1.1.0。')
    expect(app.chat.timeline().filter((t) => t.kind === 'task').map((t) => t.answer)).toEqual([
      '相比基准新增发布：v2.0.0。',
    ])
    expect(taskNotices(app)).toEqual(['版本发布监控 已完成'])
  } finally {
    app.close()
  }
})

test('首次静默巡检若调用搜索后直接回复 NO_REPLY，仍自动持久化采集快照供下一轮对比', async () => {
  let phase = 1
  const seenPrompts = new Map<number, string>()
  const app = await fixture((prompt) => {
    seenPrompts.set(phase, prompt)
    if (phase === 1) {
      return [
        { tool: 'web_search', args: { query: 'baseline release items', topic: 'news', time_range: 'day' } },
        { answer: () => 'NO_REPLY' },
      ]
    }
    return [{ answer: () => 'NO_REPLY' }]
  })
  try {
    const created = app.delegations.createScheduled(
      app.origin('静默建立搜索基准'),
      terms('搜索基准巡检', '无新变化回复 NO_REPLY'),
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '09:00', firstBehavior: 'baseline' },
      app.clock.now,
    )!
    app.clock.now = created.nextRun + 1000
    await app.scheduler.tick()
    phase = 2
    app.clock.now = Date.parse('2026-12-18T01:00:01Z')
    await app.scheduler.tick()
    expect(seenPrompts.get(2)).toContain('上次巡检基准')
    expect(seenPrompts.get(2)).toContain('[web_search]')
    expect(seenPrompts.get(2)).toContain('https://news.example/item')
    // Revising the monitoring assignment to a new subject resets silent baseline initialization for the new revision
    expect(
      app.delegations.reviseTask(created.id, {
        goal: '全新主题监控',
        deliverable: '切换监控另一个项目的新发布',
        acceptance: '附原始链接',
      }),
    ).toBe(204)
    phase = 1
    app.clock.now = Date.parse('2026-12-19T01:00:01Z')
    await app.scheduler.tick()
    expect(seenPrompts.get(1)).not.toContain('https://news.example/item')
    expect(seenPrompts.get(1)).toContain('首次静默建基协议')
  } finally {
    app.close()
  }
})

test('后台委托执行失败或取消时自动回滚本轮未结算的 remember 写入，不污染后续记忆召回', async () => {
  const app = await fixture(() => [
    {
      tool: 'remember',
      args: { text: '未完成尝试写入的脏线索', triggers: ['脏线索'], importance: 6 },
    },
    { answer: () => '' },
  ])
  try {
    const created = oneShot(app, '失败回滚记忆测试')
    app.clock.now += 2000
    await app.scheduler.tick()
    expect(app.memory.list().find((m) => m.text.includes('未完成尝试写入的脏线索'))).toBeUndefined()
  } finally {
    app.close()
  }
})
