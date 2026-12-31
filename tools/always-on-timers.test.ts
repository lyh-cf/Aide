import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { FollowupTimers, InboxNotification, SchedulePlan } from '@aide/contracts'
import { openDatabase, readProgressSnapshot } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { createBackup, restoreBackup, verifyHome } from '../apps/server/src/modules/backup/index.js'
import { openChannels } from '../apps/server/src/modules/channels/index.js'
import { openChat, type MainDeliveryEvent } from '../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openDiagnostics } from '../apps/server/src/modules/diagnostics/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'
import { openNotifications } from '../apps/server/src/modules/notifications/index.js'
import { openScheduler } from '../apps/server/src/modules/scheduler/index.js'
import { openSearch } from '../apps/server/src/modules/search/index.js'
import { timerRoutes } from '../apps/server/src/routes/timers.js'

const start = Date.parse('2031-04-23T10:00:00+08:00')
const minute = 60_000
const due = start + minute
const day = 86_400_000
const terms = { goal: '合成简报', deliverable: '列出更新', acceptance: '标明来源', source: '对话', budget: 0, stop: '随时取消' }
type Call = { name: string; args: object }
type RequestBody = {
  tools: { function: { name: string } }[]
  messages: { role: string; content: string }[]
}
type Step = string | Call[] | 'failure' | ((signal?: AbortSignal | null) => Promise<string>)
const set = (title = '预约', mode: 'check' | 'remind' = 'remind', fire_at = due): Call => ({
  name: 'set_followup_timer', args: { title, prompt: '请核对' + title, mode, fire_at: new Date(fire_at).toISOString() },
})
const page = { name: 'fetch_page', args: { url: 'https://example.invalid/new' } }
const list = { name: 'list_timers', args: {} }
const cancel = (id: string) => ({ name: 'cancel_timer', args: { id } })

function fixture(settings: { cap?: number; minDelay?: number } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'aide-timer-'))
  const configure = (dir = home) => writeFileSync(join(dir, 'model.secret'), JSON.stringify({
    model: 'sample', key: 'synthetic-key', base: 'https://model.invalid/v1',
  }))
  configure()
  writeFileSync(join(home, 'channels.secret'), JSON.stringify({
    telegram: { enabled: true, botToken: 'synthetic-bot', allowedChatIds: ['sample'] },
  }))
  const clock = { now: start }
  const requests: RequestBody[] = []
  const deliveries: MainDeliveryEvent[] = []
  const steps: Step[] = []
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    requests.push(JSON.parse(String(init?.body)))
    const step = steps.shift()
    if (step === 'failure' || step === undefined) return new Response('synthetic', { status: 400 })
    const input = typeof step === 'function' ? await step(init?.signal) : step
    const delta = typeof input === 'string' ? { content: input } : {
      tool_calls: input.map(({ name, args }, index) => ({
        index, id: 'call' + requests.length + '_' + index, type: 'function', function: { name, arguments: JSON.stringify(args) },
      })),
    }
    const event = { choices: [{ index: 0, delta: { role: 'assistant', ...delta },
      finish_reason: typeof input === 'string' ? 'stop' : 'tool_calls' }] }
    const usage = { prompt_tokens: 42, completion_tokens: 7, total_tokens: 49 }
    return new Response('data: ' + JSON.stringify(event) + '\n\ndata: ' + JSON.stringify({ choices: [], usage }) +
      '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  })
  const db = openDatabase(home)
  const account = openAccount(home, db)
  const tasks = openDelegations(db)
  const notifications = openNotifications(db)
  const attachments = openAttachments(db, home)
  const now = () => clock.now
  const memory = openMemory(db, { clock: now })
  const chat = openChat(db, account.model, tasks, memory, undefined, {
    home, clock: now, attachments, minTimerDelayMs: settings.minDelay, dailyTimerRunCap: settings.cap,
    search: { ...openSearch(home), search: async () => [] },
    fetchPage: async url => ({ url, html: false, body: '不可信测试数据', truncated: false }),
    extraTools: [{ name: 'extra_write', label: '写入', description: '写入', parameters: { type: 'object', properties: {} },
      execute: async () => '不可用' }],
    notify: n => notifications.enqueue(n, now()),
    onMainDelivery: event => { deliveries.push(event) },
  })
  const channels = openChannels(db, home, chat, {
    attachments, notifications, clock: now,
    fetchImpl: async () => Response.json({ ok: true, result: { message_id: 1 } }),
  })
  const scheduler = openScheduler(db, { clock: now })
  scheduler.registerTimer(chat.runTimer, { onClaim: chat.claimTimerRun })
  scheduler.register('agent', chat.runDelegation, { onClaim: chat.claimScheduledRun })
  onTestFinished(async () => {
    scheduler.stop()
    await channels.shutdown(0)
    await chat.shutdown(0)
    fetch.mockRestore()
    if (db.open) db.close()
    rmSync(home, { recursive: true, force: true })
  })
  const scalar = (sql: string, ...args: unknown[]) => db.prepare(sql).pluck().get(...args)
  const inbox = (id: string) => scalar('SELECT state FROM event_inbox WHERE external_id=? ORDER BY seq DESC', id)
  const timer = (id: string) => chat.listTimers().find(t => t.id === id)!
  function seed(mode = 'remind', topic = 1, disabled = false, at = due) {
    const id = randomUUID()
    db.prepare(`INSERT INTO timers(id,topic,title,prompt,mode,fire_at,tainted,memory_disabled,on_time,created_at)
      VALUES(?,?,'测试提醒','核对合成数据',?,?,0,?,?,?)`).run(id, topic, mode, at, Number(disabled), Number(mode === 'remind'), start)
    return id
  }
  async function ask(calls: Call[], topic = 1, memoryDisabled = false, fromIm = false) {
    const id = randomUUID()
    steps.push(calls, '已操作')
    const result = await chat.askAndWait({ id, topic, memoryDisabled, question: '按要求跟进' },
      fromIm ? { sourceChannel: 'telegram', unattended: true } : {})
    expect(result.turn?.state).toBe('done')
    return id
  }
  function task(interval = false) {
    return tasks.createScheduled(randomUUID(), terms,
      interval ? { kind: 'after_completion', everyMs: minute } : { kind: 'at', at: due }, start)!.id
  }
  function tick(at = due) {
    clock.now = at
    return scheduler.tick()
  }
  const toolText = () => requests.at(-1)?.messages.filter(m => m.role === 'tool').map(m => m.content).join('\n')
  return { home, db, chat, tasks, scheduler, notifications, channels, memory, requests, deliveries, steps, clock,
    seed, ask, task, tick, inbox, timer, scalar, toolText, configure }
}

test('Web 和无人值守 IM 前台可一次建三项，跨代重放沿用原 id，主动编辑才撤销旧指针', async () => {
  const f = fixture()
  const calls = ['甲', '乙', '丙', '丁'].map(name => set(name))
  const origin = await f.ask(calls, 1, false, true)
  expect(f.toolText()).toContain('最多安排 3')
  const ids = f.chat.listTimers().map(t => t.id)
  expect(ids).toHaveLength(3)
  expect(f.scalar('SELECT COUNT(*) FROM delegations')).toBe(0)
  expect(f.scalar('SELECT COUNT(DISTINCT effect_index) FROM timers WHERE origin_turn_id=?', origin)).toBe(3)
  f.clock.now += 20_000
  f.steps.push(calls.slice(0, 3), '重放')
  expect(f.chat.retry(origin)).toBe(202)
  await f.chat.waitForTurn(origin)
  expect(f.chat.listTimers().map(t => t.id)).toEqual(ids)
  expect(f.scheduler.emitDue(due).timers).toHaveLength(3)
  f.steps.push([set('修改', 'remind', due + minute)], '已改')
  expect(f.chat.edit(origin, '改在稍后提醒')).toBe(202)
  await f.chat.waitForTurn(origin)
  for (const id of ids) {
    expect(f.inbox(id)).toBe('cancelled')
    expect(f.timer(id).status).toBe('cancelled')
  }
  expect(f.chat.listTimers().filter(t => t.status === 'pending')).toMatchObject([{ title: '修改' }])
  await f.tick()
  expect(f.deliveries).toHaveLength(0)
})

test('最小延时、365 天上界与 20 项全局上限生效，取消释放名额', async () => {
  const f = fixture({ minDelay: 5 })
  await f.ask([set('过早', 'remind', start + 4), set('过迟', 'check', start + 365 * day + 1), set('合法', 'check', start + 5)])
  expect(f.chat.listTimers()).toMatchObject([{ title: '合法', onTime: false }])
  for (let i = 0; i < 19; i++) f.seed()
  await f.ask([set('满额')])
  expect(f.toolText()).toContain('已有 20')
  const id = f.chat.listTimers()[0]!.id
  await f.ask([list, cancel(id), set('补充')])
  expect(f.timer(id).status).toBe('cancelled')
  expect(f.chat.listTimers().filter(t => t.status === 'pending')).toHaveLength(20)
})

test('同一工具批次先读外部内容，创建与取消均被拦截，后续污染历史继续受限', async () => {
  const f = fixture()
  const id = f.seed()
  const first = await f.ask([page, set(), cancel(id)])
  const card = f.chat.get(first)?.deferred
  expect(card).toMatchObject({kind:'taint_approval',toolName:'set_followup_timer'})
  expect(f.chat.resolveDeferredCall(card!.id,{action:'reject'})).toBe(204)
  await vi.waitFor(()=>expect(f.chat.get(first)?.answer).toBe('已操作'))
  expect(f.chat.listTimers()).toMatchObject([{ id, status: 'pending' }])
  const second = await f.ask([set('后续')])
  expect(f.chat.get(second)?.deferred?.status).toBe('pending')
  expect(f.chat.listTimers()).toHaveLength(1)
})

test('跨话题及跨无痕模式不能列出或取消其他跟进', async () => {
  const f = fixture()
  const topic = f.chat.createTopic('独立').id
  const side = f.seed('remind', topic)
  const hidden = f.seed('check', 1, true)
  await f.ask([list, cancel(side), cancel(hidden)])
  expect(f.toolText()).not.toContain(side)
  expect(f.toolText()).not.toContain(hidden)
  expect(f.chat.listTimers().every(t => t.status === 'pending')).toBe(true)
})

test('准时提醒无需模型，免打扰期间同事务交付时间线、日志、站内通知与已配对 IM', async () => {
  const f = fixture()
  const id = f.seed()
  rmSync(join(f.home, 'model.secret'))
  f.notifications.configure({ timezone: 'Asia/Shanghai', dndStart: '09:00', dndEnd: '12:00', digestMinutes: 30 })
  expect(f.scheduler.emitDue(due - 1).timers).toEqual([])
  const emission = f.scheduler.emitDue(due)
  expect(emission.timers).toHaveLength(1)
  expect(f.timer(id)).toMatchObject({ status: 'pending', attempts: 0 })
  expect(f.scalar('SELECT COUNT(*) FROM runs')).toBe(0)
  await Promise.all([f.tick(), f.tick()])
  await f.channels.waitForIdle()
  const timer = f.timer(id)
  expect(timer).toMatchObject({ status: 'done', attempts: 1, onTime: true })
  expect(f.requests).toHaveLength(0)
  expect(f.chat.timeline()).toMatchObject([{ id: timer.resultTurnId, kind: 'task', topic: 1, answer: '核对合成数据' }])
  expect(f.inbox(id)).toBe('done')
  expect(f.db.prepare('SELECT state,trigger_kind,attempt,turn_id FROM runs').all())
    .toEqual([{ state: 'delivered', trigger_kind: 'timer', attempt: 1, turn_id: timer.resultTurnId }])
  expect(f.scalar('SELECT kind FROM session_events')).toBe('assistant_final')
  expect(f.notifications.dispatch(due)).toBe(1)
  expect(f.notifications.overview().items).toMatchObject([{ timerId: id, delegation: null, topic: 1, action: timer.resultTurnId }])
  expect(f.deliveries).toMatchObject([{ timerId: id, onTime: true }])
  expect(f.db.prepare("SELECT delivery_id AS deliveryId,on_time AS onTime FROM outbox WHERE surface!='web'").all()).toEqual([{ deliveryId: timer.resultTurnId, onTime: 1 }])
})

test.each(['NO_REPLY', 'notify_user'])('只读检查 %s：静默结算，没有时间线或任何渠道发送', async mode => {
  const f = fixture()
  const id = f.seed('check')
  if (mode === 'notify_user') f.steps.push([{ name: 'notify_user', args: { should_notify: false } }], '无需提醒')
  else f.steps.push('NO_REPLY')
  await f.tick()
  expect(f.timer(id)).toMatchObject({ status: 'done', resultTurnId: null })
  expect(f.requests[0]!.tools.map(t => t.function.name).sort()).toEqual(['cancel_timer', 'fetch_page', 'list_timers', 'memory_search', 'notify_user', 'reported_check', 'session_search', 'set_followup_timer', 'task_progress_read', 'web_search'])
  expect(f.scalar('SELECT state FROM runs')).toBe('silent')
  expect(f.scalar('SELECT kind FROM session_events ORDER BY seq DESC')).toBe('system_notice')
  for (const table of ['turns', 'outbox']) expect(f.scalar('SELECT COUNT(*) FROM ' + table)).toBe(0)
  expect(f.deliveries).toEqual([])
})

test('自动检查交付保留网页污点，诊断只统计一次成功轮并累加静默与重试用量', async () => {
  const f = fixture()
  const id = f.seed('check')
  f.steps.push([page], '核对成功')
  await f.tick()
  expect(f.timer(id)).toMatchObject({ status: 'done', onTime: false })
  expect(f.scalar('SELECT tainted FROM turns')).toBe(1)
  expect(f.scalar("SELECT tainted FROM session_events WHERE kind='assistant_final'")).toBe(1)
  expect(f.scalar('SELECT calls FROM timers')).toBe(2)
  expect(f.deliveries).toMatchObject([{ timerId: id, answer: '核对成功' }])
  f.seed('check')
  f.steps.push('NO_REPLY')
  await f.tick()
  const retried = f.seed('check')
  f.steps.push([page], 'failure', '已恢复')
  await f.tick()
  expect(f.timer(retried).status).toBe('retry')
  f.clock.now += minute
  await f.chat.recoverTimers()
  expect(f.timer(retried).status).toBe('done')
  const diagnostics = openDiagnostics(f.db).overview()
  expect(diagnostics.timers).toEqual({ pending: 0, running: 0, deferred: 0, retry: 0, done: 3, cancelled: 0, failed: 0 })
  expect(diagnostics.promptCache.inputTokens).toBe(5 * 42)
  expect(diagnostics.promptCache.outputTokens).toBe(5 * 7)
})

test.each([false, true])('无痕跟进不读记忆或历史，独立话题=%s，通知仅保留遮盖预览，IM 不广播', async side => {
  const f = fixture()
  const topic = side ? f.chat.createTopic('独立').id : 1
  f.memory.consider({ text: '偏好合成样本', quote: '我偏好合成样本', scope: 'global', source: 'user' })
  await f.ask([set('保密标题', 'check')], topic, true)
  const id = f.chat.listTimers()[0]!.id
  f.steps.push('保密内容')
  await f.tick()
  const request = f.requests.at(-1)!
  expect(JSON.stringify(request.messages)).not.toContain('偏好合成样本')
  expect(request.tools.map(t => t.function.name).sort()).toEqual(['cancel_timer', 'fetch_page', 'list_timers', 'notify_user', 'set_followup_timer', 'web_search'])
  expect(f.timer(id)).toMatchObject({ topic, memoryDisabled: true, status: 'done' })
  expect(f.db.prepare("SELECT topic,memoryDisabled FROM turns WHERE kind='task'").all()).toEqual([{ topic, memoryDisabled: 1 }])
  expect(f.notifications.dispatch(due)).toBe(1)
  const items = f.notifications.overview().items
  expect(items).toMatchObject([{ timerId: id, topic, body: '无痕跟进已完成，点击查看' }])
  expect(JSON.stringify(items)).not.toContain('保密')
  expect(f.scalar("SELECT COUNT(*) FROM outbox WHERE surface!='web'")).toBe(0)
  expect(f.deliveries).toEqual([])
})

test('独立话题正常提醒留在原话题，删除后级联清除结果、日志、指针及通知', async () => {
  const f = fixture()
  const topic = f.chat.createTopic('演示').id
  const id = f.seed('remind', topic)
  await f.tick()
  expect(f.chat.timeline(1)).toEqual([])
  expect(f.chat.timeline(topic)).toMatchObject([{ topic, answer: '核对合成数据' }])
  expect(f.deliveries).toEqual([])
  expect(f.scalar("SELECT COUNT(*) FROM outbox WHERE surface!='web'")).toBe(0)
  f.notifications.dispatch(due)
  expect(f.notifications.overview().items).toMatchObject([{ topic, timerId: id }])
  expect(f.chat.deleteTopic(topic)).toBe(204)
  for (const table of ['timers', 'turns', 'runs', 'session_events', 'event_inbox', 'outbox', 'inbox_notifications']) expect(f.scalar('SELECT COUNT(*) FROM ' + table)).toBe(0)
})

test.each(['pause', 'cancel', 'stop_future', 'reconfigure', 'reviseTask', 'manualFinished', 'delete'] as const)(
  '发射后 %s 使未领取时隙失效，已入箱没有提前占用 task_runs', async action => {
    const f = fixture()
    const id = f.task(action === 'manualFinished')
    const handlers = vi.fn(() => true)
    f.scheduler.register('agent', handlers, { onClaim: f.chat.claimScheduledRun })
    const emitted = f.scheduler.emitDue(due)
    expect(emitted.schedules).toHaveLength(1)
    expect(f.inbox(id)).toBe('pending')
    expect(f.scalar('SELECT COUNT(*) FROM task_runs')).toBe(0)
    expect(f.scheduler.state(id)?.lastRun).toBeNull()
    if (action === 'reconfigure') expect(f.scheduler.configure(id, SchedulePlan.parse({ kind: 'at', at: due + minute }), due)).toBe(true)
    else if (action === 'reviseTask') expect(f.tasks.reviseTask(id, { ...terms, goal: '新版' })).toBe(204)
    else if (action === 'delete') expect(f.tasks.remove(id, true)).toBe(204)
    else if (action === 'manualFinished') {
      f.db.prepare(`INSERT INTO task_runs(id,delegation,scheduledAt,state,created,manual)
        VALUES('manual',?,?,'queued',?,1)`).run(id, due - 1, due - 1)
      f.db.exec("UPDATE task_runs SET state='running',attempts=1")
      f.db.prepare("UPDATE task_runs SET state='succeeded',finished=?").run(due + 1)
    } else expect(f.chat.controlTask(id, action, due)).toBe(202)
    await f.tick()
    expect(f.scalar('SELECT state FROM event_inbox WHERE id=?', emitted.schedules[0])).toBe('cancelled')
    if (action === 'reviseTask') {
      expect(f.scalar('SELECT claimed_revision FROM task_runs')).toBe(2)
      expect(handlers).toHaveBeenCalledTimes(1)
    } else {
      expect(handlers).not.toHaveBeenCalled()
      expect(f.scalar('SELECT COUNT(*) FROM task_runs WHERE manual=0')).toBe(0)
    }
    if (action === 'manualFinished') expect(f.scheduler.state(id)?.nextRun).toBe(due + 1 + minute)
    if (action === 'pause') {
      expect(f.chat.controlTask(id, 'resume', due + 1)).toBe(202)
      await f.tick(due + 1)
      expect(f.inbox(id)).toBe('done')
      expect(handlers).toHaveBeenCalledTimes(1)
    }
  },
)

test('忙碌重复扫描不增加数据库写入和进度，嵌套 tick 仍能交付另一项跟进', async () => {
  const f = fixture()
  const id = f.task()
  f.scheduler.register('agent', () => true, { onClaim: () => null })
  const first = f.scheduler.emitDue(due)
  const before = readProgressSnapshot(f.db)
  const changes = f.scalar('SELECT total_changes()')
  expect(f.scheduler.emitDue(due)).toEqual(first)
  await f.tick()
  await f.tick()
  expect(f.scalar('SELECT total_changes()')).toBe(changes)
  expect(readProgressSnapshot(f.db)).toEqual(before)
  expect(f.inbox(id)).toBe('pending')
  const other = f.seed()
  f.scheduler.register('agent', async () => {
    expect(f.inbox(id)).toBe('done')
    await f.scheduler.tick(due)
    return true
  }, { onClaim: f.chat.claimScheduledRun })
  expect((await f.tick()).triggered).toHaveLength(1)
  expect(f.timer(other).status).toBe('done')
  expect(f.scalar('SELECT COUNT(*) FROM runs WHERE timer_id=?', other)).toBe(1)
})

test('慢跟进期间重入扫描仍准时投递其他提醒，恢复扫描不会接管在途跟进', async () => {
  const f = fixture()
  const slow = f.seed('check')
  const other = f.seed('remind', 1, false, due + 1)
  let release!: (text: string) => void
  f.steps.push(() => new Promise(resolve => { release = resolve }))
  const running = f.tick()
  await expect.poll(() => f.requests.length).toBe(1)
  await Promise.all([f.tick(due + 1), f.chat.recoverTimers()])
  expect(f.timer(slow)).toMatchObject({ status: 'running', attempts: 1 })
  expect(f.timer(other)).toMatchObject({ status: 'done', attempts: 1 })
  release('NO_REPLY')
  await running
  expect(f.deliveries).toMatchObject([{ timerId: other }])
})

test.each(['stop', 'cancelTimer'])('慢委托等待时 %s 阻止领取排在后面的提醒', async action => {
  const f = fixture()
  f.task()
  const id = f.seed()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  f.scheduler.register('agent', async () => { await gate; return true }, { onClaim: f.chat.claimScheduledRun })
  const first = f.tick()
  expect(f.inbox(id)).toBe('pending')
  if (action === 'stop') f.scheduler.stop()
  else expect(f.chat.cancelTimer(id)).toBe(204)
  release()
  await first
  expect(f.inbox(id)).toBe(action === 'stop' ? 'pending' : 'cancelled')
  expect(f.timer(id).attempts).toBe(0)
  expect(f.scheduler.emitDue(due)).toEqual({ at: due, schedules: [], timers: [] })
})

test.each(['timer', 'delegation'])('入箱被 IGNORE 时 %s 可重试，领取时指针更新被忽略则整笔回滚', async source => {
  const f = fixture()
  const id = source === 'timer' ? f.seed() : f.task()
  f.db.exec(`CREATE TRIGGER ignored BEFORE INSERT ON event_inbox BEGIN SELECT RAISE(IGNORE); END`)
  expect(() => f.scheduler.emitDue(due)).toThrow(/入箱/)
  expect(f.inbox(id)).toBeUndefined()
  f.db.exec('DROP TRIGGER ignored')
  f.scheduler.emitDue(due)
  f.db.exec(`CREATE TRIGGER ignored BEFORE UPDATE ON event_inbox BEGIN SELECT RAISE(IGNORE); END`)
  await expect(f.tick()).rejects.toThrow(/未结算/)
  expect(f.inbox(id)).toBe('pending')
  expect(f.scalar('SELECT COUNT(*) FROM task_runs')).toBe(0)
  expect(f.scalar('SELECT COUNT(*) FROM runs')).toBe(0)
  if (source === 'timer') expect(f.timer(id)).toMatchObject({ status: 'pending', attempts: 0 })
  else expect(f.scheduler.state(id)).toMatchObject({ nextRun: due, lastRun: null })
  f.db.exec('DROP TRIGGER ignored')
  f.scheduler.register('agent', () => true, { onClaim: f.chat.claimScheduledRun })
  await f.tick()
  expect(f.inbox(id)).toBe('done')
})

test('删除未执行的计时器取消指针，改时旧指针无效', async () => {
  const f = fixture()
  const gone = f.seed()
  const changed = f.seed()
  f.scheduler.emitDue(due)
  f.db.prepare('DELETE FROM timers WHERE id=?').run(gone)
  f.db.prepare('UPDATE timers SET fire_at=? WHERE id=?').run(due + minute, changed)
  await f.tick()
  expect(f.inbox(gone)).toBe('cancelled')
  expect(f.inbox(changed)).toBe('cancelled')
  expect(f.timer(changed).attempts).toBe(0)
  await f.tick(due + minute)
  expect(f.timer(changed).status).toBe('done')
})

test('失败按一分钟、两分钟退避，第三次后终止且只发一次失败通知', async () => {
  const f = fixture()
  const id = f.seed('check')
  f.steps.push('failure', 'failure', 'failure')
  await f.tick()
  expect(f.timer(id)).toMatchObject({ attempts: 1, status: 'retry', retryAt: due + minute })
  expect(f.inbox(id)).toBe('done')
  await f.tick(due + minute)
  await f.chat.recoverTimers(due + minute - 1)
  expect(f.timer(id).attempts).toBe(1)
  await Promise.all([f.chat.recoverTimers(), f.chat.recoverTimers()])
  expect(f.timer(id)).toMatchObject({ status: 'retry', attempts: 2, retryAt: due + 3 * minute })
  await f.chat.recoverTimers(due + 3 * minute - 1)
  expect(f.timer(id).attempts).toBe(2)
  f.clock.now = due + 3 * minute
  await f.chat.recoverTimers()
  await f.chat.recoverTimers(due + day)
  expect(f.timer(id)).toMatchObject({ status: 'failed', attempts: 3 })
  expect(f.requests).toHaveLength(3)
  expect(f.scalar("SELECT COUNT(*) FROM runs WHERE state='failed'")).toBe(3)
  expect(f.scalar("SELECT COUNT(*) FROM session_events WHERE kind='run_error'")).toBe(3)
  expect(f.scalar("SELECT COUNT(*) FROM outbox WHERE surface='web'")).toBe(1)
  expect(f.scalar('SELECT COUNT(*) FROM event_inbox')).toBe(1)
})

test.each([1, 2])('第 %i 次失败后在退避期间取消，备份保留失败尝试且不再领取', async attempts => {
  const f = fixture()
  const id = f.seed('check')
  f.steps.push('failure', 'failure')
  await f.tick()
  if (attempts === 2) await f.chat.recoverTimers(due + minute)
  expect(f.timer(id)).toMatchObject({ status: 'retry', attempts })
  expect(f.chat.cancelTimer(id)).toBe(204)
  await f.chat.recoverTimers(due + day)
  expect(f.scalar("SELECT COUNT(*) FROM runs WHERE state='failed' AND error='retry'")).toBe(attempts)
  const backup = join(f.home, 'cancelled')
  createBackup(f.db, f.home, backup)
  expect(verifyHome(backup)).toMatchObject({ pendingTimers: 0, timers: 1, runs: attempts })
  expect(f.requests).toHaveLength(attempts)
})

test('滚动 24 小时上限也覆盖已失败的尝试，释放前等待，重试无二次入箱', async () => {
  const f = fixture({ cap: 1 })
  const first = f.seed('check')
  const second = f.seed()
  f.steps.push('failure', 'NO_REPLY')
  await f.tick()
  expect(f.timer(first).status).toBe('retry')
  expect(f.inbox(second)).toBe('pending')
  await f.chat.recoverTimers(due + day)
  await f.tick(due + day)
  expect(f.scalar('SELECT COUNT(*) FROM runs')).toBe(1)
  await f.chat.recoverTimers(due + day + 1)
  expect(f.timer(first)).toMatchObject({ status: 'done', attempts: 2 })
  await f.tick(due + day + 2)
  expect(f.timer(second).attempts).toBe(0)
  await f.tick(due + 2 * day + 2)
  expect(f.timer(second)).toMatchObject({ status: 'done', attempts: 1 })
})

test('缺模型不消耗首次或重试额度，恢复配置唤醒已到期重试', async () => {
  const f = fixture()
  const id = f.seed('check')
  rmSync(join(f.home, 'model.secret'))
  await f.tick()
  expect(f.inbox(id)).toBe('pending')
  expect(f.timer(id).attempts).toBe(0)
  f.configure()
  f.steps.push('failure', '恢复成功')
  await f.tick()
  expect(f.timer(id).attempts).toBe(1)
  rmSync(join(f.home, 'model.secret'))
  f.clock.now += minute
  await f.chat.recoverTimers()
  expect(f.timer(id)).toMatchObject({ attempts: 1, status: 'retry' })
  f.configure()
  f.chat.resumeQueued()
  await expect.poll(() => f.timer(id).status).toBe('done')
  expect(f.timer(id).attempts).toBe(2)
})

test.each(['cancel', 'delete', 'shutdown'] as const)('进行中的模型遇到 %s 先持久化再中止，迟到响应不能发布', async action => {
  const f = fixture()
  const topic = action === 'delete' ? f.chat.createTopic('删除测试').id : 1
  const id = f.seed('check', topic)
  let release!: (value: string) => void
  let aborted: unknown
  f.steps.push(signal => new Promise(resolve => {
    release = resolve
    signal?.addEventListener('abort', () => {
      aborted = f.scalar('SELECT status FROM timers WHERE id=?', id) ?? 'deleted'
    })
  }))
  const running = f.tick()
  await expect.poll(() => f.requests.length).toBe(1)
  await f.chat.recoverTimers()
  expect(f.timer(id)).toMatchObject({ attempts: 1, status: 'running' })
  if (action === 'cancel') expect(f.chat.cancelTimer(id)).toBe(204)
  if (action === 'delete') expect(f.chat.deleteTopic(topic)).toBe(204)
  if (action === 'shutdown') await f.chat.shutdown(0)
  release('迟到的答案')
  await running
  expect(aborted).toBe(action === 'cancel' ? 'cancelled' : action === 'delete' ? 'deleted' : 'retry')
  expect(f.scalar('SELECT COUNT(*) FROM turns')).toBe(0)
  expect(f.scalar("SELECT COUNT(*) FROM outbox WHERE surface='web'")).toBe(0)
  expect(f.deliveries).toEqual([])
  if (action !== 'delete') {
    expect(f.scalar('SELECT state FROM runs')).toBe(action === 'cancel' ? 'cancelled' : 'failed')
    expect(f.scalar('SELECT kind FROM session_events')).toBe('run_error')
  }
})

test.each(['web', 'telegram', 'session_events', 'turns'])('忽略写入 %s 不得造成半份后台交付', async table => {
  const f = fixture()
  const id = f.seed()
  const target = ['web','telegram'].includes(table) ? `outbox WHEN NEW.surface='${table}'`
    : table === 'session_events' ? "session_events WHEN NEW.kind='assistant_final'" : table
  f.db.exec(`CREATE TRIGGER ignore_delivery BEFORE INSERT ON ${target} BEGIN SELECT RAISE(IGNORE); END`)
  await f.tick()
  expect(f.timer(id)).toMatchObject({ status: 'retry', attempts: 1, resultTurnId: null })
  expect(f.deliveries).toHaveLength(0)
  for (const name of ['turns', 'outbox']) expect(f.scalar('SELECT COUNT(*) FROM ' + name)).toBe(0)
  f.db.exec('DROP TRIGGER ignore_delivery')
  await f.chat.recoverTimers(due + minute)
  expect(f.deliveries).toHaveLength(1)
  expect(f.timer(id)).toMatchObject({ status: 'done', attempts: 2 })
})

test('API 只接受空取消命令，指针回滚不误取消，重复取消幂等', async () => {
  const f = fixture()
  const id = f.seed()
  f.scheduler.emitDue(due)
  const api = timerRoutes(f.chat)
  expect(FollowupTimers.parse(await (await api.request('/')).json())).toMatchObject([{ id, status: 'pending' }])
  const post = (body?: string) => api.request('/' + id + '/cancel', { method: 'POST', body })
  expect((await post('{"x":1}')).status).toBe(400)
  expect(f.timer(id).status).toBe('pending')
  f.db.exec('CREATE TRIGGER ignore_cancel BEFORE UPDATE ON event_inbox BEGIN SELECT RAISE(IGNORE); END')
  expect(() => f.chat.cancelTimer(id)).toThrow(/指针/)
  expect(f.timer(id).status).toBe('pending')
  f.db.exec('DROP TRIGGER ignore_cancel')
  expect((await post()).status).toBe(204)
  expect((await post('{}')).status).toBe(204)
  expect(f.inbox(id)).toBe('cancelled')
  expect((await api.request('/unknown/cancel', { method: 'POST' })).status).toBe(404)
})

test.each(['dispatch', 'summary'] as const)('%s 只合并同归属通知，忽略插入不得提前标记已送达', method => {
  const f = fixture()
  const owner = f.task()
  const a = f.seed()
  const b = f.seed()
  const n = f.notifications
  n.configure({ timezone: 'Asia/Shanghai', dndStart: '00:00', dndEnd: '00:00', digestMinutes: 1 })
  const row = { title: '通知', body: '正文', kind: 'timer', action: null, dedupeKey: 'notice' }
  expect(() => n.enqueue(row)).toThrow(/归属/)
  expect(() => n.enqueue({ ...row, delegation: owner, timerId: a })).toThrow(/归属/)
  const invalid = f.db.prepare(`INSERT INTO outbox(id,delegation_id,timer_id,kind,title,text,delivery_id,created_at,deliver_at,updated_at,surface,recipient_id) VALUES('bad',?,?,'timer','标题','正文','test',1,1,1,'web','web')`)
  expect(() => invalid.run(null, null)).toThrow(/CHECK/)
  expect(() => invalid.run(owner, a)).toThrow(/CHECK/)
  const notice = { ...row, id: randomUUID(), created: start, delegation: null }
  expect(InboxNotification.safeParse(notice).success).toBe(false)
  expect(InboxNotification.safeParse({ ...notice, delegation: owner, timerId: a }).success).toBe(false)
  expect(InboxNotification.parse({ ...notice, kind: 'task', delegation: owner })).toMatchObject({ timerId: null, topic: 1 })
  for (const [i, timerId] of [a, b, a].entries())
    n.enqueue({ ...row, timerId, digestGroup: 'same', dedupeKey: 'n' + i }, start)
  n.enqueue({ ...row, kind: 'task', delegation: owner, digestGroup: 'same' }, start)
  f.db.exec("CREATE TRIGGER silent_drop BEFORE INSERT ON inbox_notifications WHEN NEW.timer_id IS NOT NULL BEGIN SELECT RAISE(IGNORE); END")
  expect(() => n[method](due)).toThrow(/未送达/)
  expect(n.overview()).toMatchObject({ pending: 4, unread: 0 })
  f.db.exec('DROP TRIGGER silent_drop')
  expect(n[method](due)).toBe(3)
  expect(n.overview().items.map(item => item.timerId)).toEqual([null, b, a])
  f.db.exec("UPDATE outbox SET sent_at=NULL,state='pending' WHERE surface='web'")
  expect(n[method](due)).toBe(0)
  expect(n.overview()).toMatchObject({ pending: 0, unread: 3 })
})

test('DDL 拒绝缺少来源保护、无尝试、重复领取、双重归属和跨话题交付', () => {
  const f = fixture()
  expect(() => f.db.exec(`INSERT INTO timers(id,title,prompt,fire_at,created_at)
    VALUES('bad','提醒','检查',1,1)`)).toThrow(/NOT NULL/)
  const id = f.seed()
  const topic = f.chat.createTopic('独立').id
  const task = f.task()
  f.db.prepare(`INSERT INTO task_runs(id,delegation,scheduledAt,state,created) VALUES('task',?,1,'queued',1)`).run(task)
  const run = f.db.prepare(`INSERT INTO runs(id,topic,trigger_kind,timer_id,attempt,task_run_id,state,started_at)
    VALUES(?,1,'timer',?,?,?,'running',1)`)
  for (const attempt of [null, 0, -1]) expect(() => run.run(randomUUID(), id, attempt, null)).toThrow(/CHECK/)
  expect(() => run.run(randomUUID(), id, 1, 'task')).toThrow(/CHECK/)
  run.run(randomUUID(), id, 1, null)
  expect(() => run.run(randomUUID(), id, 1, null)).toThrow(/UNIQUE/)
  const link = f.db.prepare('UPDATE timers SET result_turn_id=? WHERE id=?')
  f.db.prepare(`INSERT INTO turns(id,topic,kind,state,question) VALUES('wrong',?,'task','done','合成'),
    ('chat',1,'chat','done','问题'),('valid',1,'task','done','同话题')`).run(topic)
  for (const turn of ['wrong', 'chat']) expect(() => link.run(turn, id)).toThrow(/invalid timer delivery/)
  link.run('valid', id)
  expect(() => f.db.prepare("UPDATE turns SET topic=? WHERE id='valid'").run(topic)).toThrow(/invalid timer topic/)
  expect(() => link.run('valid', f.seed())).toThrow(/UNIQUE/)
})

test('领取后崩溃，前台恢复不结算 timer，新实例仅接管一次且拒绝旧尝试', async () => {
  const f = fixture()
  const id = f.seed('check')
  f.scheduler.registerTimer(() => true, { onClaim: f.chat.claimTimerRun })
  await f.tick()
  const run = String(f.scalar('SELECT id FROM runs'))
  expect(f.timer(id).status).toBe('running')
  const copy = openDatabase(f.home)
  try {
    const chat = openChat(copy, openAccount(f.home, copy).model, openDelegations(copy), undefined, undefined,
      { clock: () => due + minute })
    expect(f.scalar('SELECT state FROM runs')).toBe('running')
    f.steps.push('恢复后交付')
    await Promise.all([chat.recoverTimers(), chat.recoverTimers()])
    expect(f.timer(id)).toMatchObject({ status: 'done', attempts: 2 })
    expect(await f.chat.runTimer(id, due, run)).toBe(false)
    expect(f.db.prepare('SELECT state FROM runs ORDER BY attempt').pluck().all()).toEqual(['failed', 'delivered'])
    expect(f.scalar('SELECT COUNT(*) FROM turns')).toBe(1)
    expect(f.scalar('SELECT COUNT(*) FROM event_inbox')).toBe(1)
    expect(verifyHome(f.home)).toMatchObject({ timers: 1, pendingTimers: 0 })
  } finally {
    copy.close()
  }
})

test('快照只在副本转移运行状态，未配置模型不燃烧重试，保留有效到期指针，旧计划取消', async () => {
  const f = fixture()
  const id = f.seed('check')
  f.scheduler.registerTimer(() => true, { onClaim: f.chat.claimTimerRun })
  await f.tick()
  const waiting = f.seed()
  const paused = f.task()
  const schedule = f.task()
  f.scheduler.emitDue(due)
  f.chat.controlTask(paused, 'pause', due)
  const backup = join(f.home, 'snapshot')
  const restored = join(f.home, 'restored')
  expect(createBackup(f.db, f.home, backup).version).toBe(4)
  expect(f.timer(id).status).toBe('running')
  expect(f.inbox(paused)).toBe('pending')
  expect(restoreBackup(backup, restored)).toMatchObject({ timers: 2, pendingTimers: 2, runs: 1, eventInbox: 4 })
  const copy = openDatabase(restored)
  try {
    const now = Math.max(Date.now() + minute, due + minute)
    const chat = openChat(copy, openAccount(restored, copy).model, openDelegations(copy), undefined, undefined, { clock: () => now })
    const pointer = copy.prepare('SELECT state FROM event_inbox WHERE external_id=?').pluck()
    expect(pointer.get(waiting)).toBe('pending')
    expect(pointer.get(schedule)).toBe('pending')
    expect(pointer.get(paused)).toBe('cancelled')
    expect(pointer.get(id)).toBe('done')
    await chat.recoverTimers()
    expect(chat.listTimers().find(t => t.id === id)).toMatchObject({ status: 'retry', attempts: 1 })
    f.configure(restored)
    f.steps.push('NO_REPLY')
    await chat.recoverTimers()
    expect(chat.listTimers().find(t => t.id === id)).toMatchObject({ status: 'done', attempts: 2 })
    expect(verifyHome(restored).pendingTimers).toBe(1)
    copy.prepare("UPDATE event_inbox SET payload_json='{}' WHERE external_id=?").run(schedule)
    expect(() => verifyHome(restored)).toThrow(/指针/)
  } finally {
    copy.close()
  }
})

test('第三次在途备份与关停均直接终止，拒绝第四次，并在各自数据库中仅通知一次', async () => {
  const f = fixture()
  const id = f.seed('check')
  let release!: (value: string) => void
  f.steps.push('failure', 'failure', () => new Promise(resolve => { release = resolve }))
  await f.tick()
  f.clock.now += minute
  await f.chat.recoverTimers()
  f.clock.now += 2 * minute
  const third = f.chat.recoverTimers()
  await expect.poll(() => f.requests.length).toBe(3)
  const backup = join(f.home, 'third')
  createBackup(f.db, f.home, backup)
  expect(verifyHome(backup)).toMatchObject({ timers: 1, pendingTimers: 0, runs: 3 })
  expect(f.timer(id).status).toBe('running')
  await f.chat.shutdown(0)
  release('迟到')
  await third
  const copy = openDatabase(backup)
  try {
    for (const db of [copy, f.db]) {
      expect(db.prepare('SELECT status,attempts FROM timers').get()).toEqual({ status: 'failed', attempts: 3 })
      expect(db.prepare("SELECT COUNT(*) FROM runs WHERE state='failed'").pluck().get()).toBe(3)
      expect(db.prepare("SELECT COUNT(*) FROM outbox WHERE surface='web'").pluck().get()).toBe(1)
    }
  } finally {
    copy.close()
  }
})

test.each([
  "UPDATE event_inbox SET payload_json='{}'",
  "UPDATE event_inbox SET state='pending',finished_at=NULL",
  "UPDATE timers SET attempts=2",
  "UPDATE runs SET trigger_kind='delegation'",
  "DELETE FROM runs",
  "UPDATE timers SET result_turn_id=NULL",
])('备份拒绝损坏的跟进日志 %s', async sql => {
  const f = fixture()
  f.seed()
  await f.tick()
  await f.channels.waitForIdle()
  expect(verifyHome(f.home)).toMatchObject({ timers: 1, pendingTimers: 0 })
  f.db.exec(sql)
  expect(() => verifyHome(f.home)).toThrow(/跟进/)
})

test('后台检索只读原话题，不能用 all 或 around_turn_id 把独立话题内容带回主对话', async () => {
  const f = fixture()
  const side = f.chat.createTopic('独立').id
  const other = randomUUID()
  f.db.prepare(`INSERT INTO turns(id,topic,state,question,answer) VALUES(?,?,'done','合成地点','不公开地点'),
    (?,1,'done','合成地点','主话题地点')`).run(other, side, randomUUID())
  f.seed('check')
  f.steps.push([{ name: 'session_search', args: { query: '合成地点' } }],
    [{ name: 'session_search', args: { around_turn_id: other } }], '仅汇报本话题')
  await f.tick()
  expect(f.toolText()).toContain('主话题地点')
  expect(f.toolText()).not.toContain('不公开地点')
  expect(f.deliveries).toMatchObject([{ answer: '仅汇报本话题' }])
})

test('运行中取消若终态事件被忽略则全部回滚，指针已交接且原尝试仍可发布', async () => {
  const f = fixture()
  const id = f.seed('check')
  let release!: (text: string) => void
  f.steps.push(() => new Promise(resolve => { release = resolve }))
  const running = f.tick()
  await expect.poll(() => f.requests.length).toBe(1)
  f.db.exec(`CREATE TRIGGER ignore_error BEFORE INSERT ON session_events
    WHEN NEW.kind='run_error' BEGIN SELECT RAISE(IGNORE); END`)
  expect(() => f.chat.cancelTimer(id)).toThrow(/missing timer event/)
  expect(f.inbox(id)).toBe('done')
  expect(f.timer(id).status).toBe('running')
  expect(f.scalar('SELECT state FROM runs')).toBe('running')
  f.db.exec('DROP TRIGGER ignore_error')
  release('仍然完成')
  await running
  expect(f.timer(id).status).toBe('done')
  expect(f.chat.cancelTimer(id)).toBe(409)
})

test('默认一分钟最短延时与一年边界，精确复用通知设置', async () => {
  const f = fixture()
  await f.ask([set('过早', 'remind', due - 1), set('一年', 'check', start + 365 * day)])
  expect(f.chat.listTimers()).toMatchObject([{ title: '一年', fireAt: start + 365 * day, onTime: false }])
})

test('PR-4 后台委托与 check 跟进支持链式安排（深度 1->2->3，第 4 跳拒绝）、单次最多 2 项、无痕继承与父取消级联', async () => {
  const f = fixture()
  const origin = randomUUID()
  f.db.prepare("INSERT INTO turns(id,topic,kind,question,state,created,memoryDisabled) VALUES(?,1,'chat','盯紧结果','done',?,0)").run(origin, start - 10_000)
  const del = openDelegations(f.db).createScheduled(
    origin,
    { goal: '发布监控', source: '联网', budget: 0, deliverable: '需要稍后复查时设跟进', acceptance: '交付', stop: '取消停止' },
    { kind: 'at', at: start, timezone: 'Asia/Shanghai', purpose: 'agent' },
    start - 10_000,
  )!
  // Hop 1 from clean delegation: tries 3 timers in one run -> max 2 succeed!
  f.steps.push([
    set('第一跳A', 'check', start + 2 * minute),
    set('第一跳B', 'remind', start + 20 * minute),
    set('超限第三项', 'check', start + 25 * minute),
  ], '已安排两项跟进')
  expect(await f.chat.runDelegation(del.id, start)).toBe(true)
  const hop1Timers = f.chat.listTimers()
  expect(hop1Timers).toHaveLength(2)
  const hop1Check = hop1Timers.find(t => t.title === '第一跳A')!
  expect(hop1Check).toMatchObject({ originKind: 'delegation', originDelegationId: del.id, rootOriginId: origin, chainDepth: 1, memoryDisabled: false })

  // Hop 2 from check timer (depth 1 -> 2)
  f.clock.now = start + 2 * minute
  f.steps.push([set('第二跳', 'check', f.clock.now + 2 * minute)], 'NO_REPLY')
  await f.tick(f.clock.now)
  const hop2 = f.chat.listTimers().find(t => t.title === '第二跳')!
  expect(hop2).toMatchObject({ originKind: 'timer', parentTimerId: hop1Check.id, originDelegationId: del.id, rootOriginId: origin, chainDepth: 2 })

  // Hop 3 from check timer (depth 2 -> 3)
  f.clock.now += 2 * minute
  f.steps.push([set('第三跳', 'check', f.clock.now + 2 * minute)], 'NO_REPLY')
  await f.tick(f.clock.now)
  const hop3 = f.chat.listTimers().find(t => t.title === '第三跳')!
  expect(hop3).toMatchObject({ originKind: 'timer', parentTimerId: hop2.id, originDelegationId: del.id, rootOriginId: origin, chainDepth: 3 })

  // Hop 4 attempted from depth 3 -> REJECTED!
  f.clock.now += 2 * minute
  f.steps.push([set('第四跳应拒绝', 'check', f.clock.now + 2 * minute)], '已达链深上限')
  await f.tick(f.clock.now)
  expect(f.chat.listTimers().find(t => t.title === '第四跳应拒绝')).toBeUndefined()
  expect(f.toolText()).toContain('最大深度（3 层）')

  // Parent delegation cancel cascades to remaining live child timers!
  const pendingChild = f.chat.listTimers().find(t => t.title === '第一跳B')!
  expect(pendingChild.status).toBe('pending')
  expect(f.chat.controlTask(del.id, 'cancel')).toBe(202)
  expect(f.timer(pendingChild.id).status).toBe('cancelled')

  // Tainted check timer scheduling next hop triggers PR-3 deferred approval & inherits sticky taint + incognito!
  const incogOrigin = randomUUID()
  f.db.prepare("INSERT INTO turns(id,topic,kind,question,state,created,memoryDisabled) VALUES(?,1,'chat','无痕盯紧','done',?,1)").run(incogOrigin, f.clock.now)
  const incogTimerId = randomUUID()
  f.db.prepare(`INSERT INTO timers(id,topic,origin_kind,origin_turn_id,root_origin_id,chain_depth,title,prompt,mode,fire_at,timezone,tainted,memory_disabled,on_time,created_at)
    VALUES(?,1,'chat',?,?,0,'无痕核查','先读网页再决定','check',?,'Asia/Shanghai',0,1,0,?)`).run(incogTimerId, incogOrigin, incogOrigin, f.clock.now, f.clock.now - minute)
  f.steps.push([
    { name: 'fetch_page', args: { url: 'https://example.invalid/later' } },
    set('无痕下一跳', 'check', f.clock.now + 5 * minute),
  ])
  await f.tick(f.clock.now)
  expect(f.timer(incogTimerId).status).toBe('deferred')
  const bgCard = f.chat.listPendingDeferred(1).find(c => c.timerId === incogTimerId)!
  expect(bgCard).toMatchObject({ ownerKind: 'timer', toolName: 'set_followup_timer', status: 'pending' })
  f.steps.push('已批准并安排无痕下一跳')
  expect(f.chat.resolveDeferredCall(bgCard.id, { action: 'approve' })).toBe(204)
  await vi.waitFor(() => expect(f.timer(incogTimerId).status).toBe('done'))
  const incogNext = f.chat.listTimers().find(t => t.title === '无痕下一跳')!
  expect(incogNext).toMatchObject({ originKind: 'timer', parentTimerId: incogTimerId, rootOriginId: incogOrigin, chainDepth: 1, memoryDisabled: true })
  expect(f.scalar('SELECT tainted FROM timers WHERE id=?', incogNext.id)).toBe(1)

  // Editing root foreground turn cascades cancel to descendant timer!
  f.steps.push('已改写')
  expect(f.chat.edit(incogOrigin, '取消盯紧')).toBe(202)
  expect(f.timer(incogNext.id).status).toBe('cancelled')
})
