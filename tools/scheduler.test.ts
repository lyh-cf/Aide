import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { nextRunFor, openScheduler } from '../apps/server/src/modules/scheduler/index.js'
import { SchedulePlan } from '@aide/contracts'

import { openChat } from '../apps/server/src/modules/chat/index.js'

const start = Date.parse('2026-12-17T00:00:00Z')
const hour = 3600000

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'aide-schedules-'))
  const db = openDatabase(home)
  const tasks = openDelegations(db)
  const chat = openChat(db, openAccount(home, db).model, tasks)
  const scheduler = openScheduler(db)
  const calls: string[] = []
  scheduler.register('agent', (id) => {
    calls.push(id)
    return true
  })
  function create(plan: typeof SchedulePlan._input, origin = randomUUID()) {
    db.prepare("INSERT OR IGNORE INTO turns(id,question,state,created) VALUES(?,?,'done',?)").run(origin, '安排简报', start)
    return tasks.createScheduled(origin,
      { goal: '简报', source: '对话', budget: 0, deliverable: '要闻', acceptance: '附链接', stop: '取消时停止' },
      plan, start,
    )
  }
  return {
    db, chat, tasks, scheduler, create, calls,
    close() {
      db.close()
      rmSync(home, { recursive: true, force: true })
    },
  }
}

test('计划与首版约定只保存一次，并发扫描与重启不会重复派发', async () => {
  const { db, scheduler, create, calls, close } = fixture()
  try {
    const origin = randomUUID()
    const at = start + hour
    const task = create({ kind: 'at', at }, origin)!
    expect(create({ kind: 'at', at }, origin)).toBeNull()
    expect(db.prepare('SELECT COUNT(*) FROM delegation_revisions').pluck().get()).toBe(1)
    expect(scheduler.state(task.id)).toMatchObject({ kind: 'at', nextRun: at, status: 'active' })
    expect((await scheduler.tick(at - 1)).triggered).toEqual([])
    await Promise.all([scheduler.tick(at), scheduler.tick(at)])
    expect(calls).toEqual([task.id])
    expect(openScheduler(db).state(task.id)).toMatchObject({ nextRun: null, lastRun: at })
    expect((await scheduler.tick(at + hour)).triggered).toEqual([])
  } finally {
    close()
  }
})

test.each(['at', 'once'] as const)('%s 在领取事务中入队，处理器启动即中断也保留唯一待执行记录', async kind => {
  const { db, scheduler, chat, create, close } = fixture()
  try {
    const at = start + hour
    const { id, nextRun } = create(kind === 'at' ? { kind, at } : { kind })!
    const stages: unknown[] = []
    scheduler.register('agent', (delegation, when, runId) => {
      stages.push([db.inTransaction, delegation, when, runId])
      throw Error('模拟提交后中断')
    }, {
      onClaim(delegation, when) {
        stages.push([db.inTransaction, scheduler.state(delegation)?.nextRun])
        return chat.claimScheduledRun(delegation, when)
      },
    })
    await Promise.all([scheduler.tick(at), scheduler.tick(at)])
    expect(db.prepare('SELECT delegation,scheduledAt,state,attempts FROM task_runs').all())
      .toEqual([{ delegation: id, scheduledAt: at, state: 'queued', attempts: 0 }])
    const runId = db.prepare('SELECT id FROM task_runs').pluck().get()
    expect(stages).toEqual([[true, nextRun], [false, id, at, runId]])
    expect(scheduler.state(id)).toMatchObject({ nextRun: null, lastRun: at })
    expect(chat.claimScheduledRun(id, at)).toBeNull()
  } finally {
    close()
  }
})

test('退避期间连续 50 次拒绝领取，不写计划或推进轮询版本', async () => {
  const { db, scheduler, chat, create, calls, close } = fixture()
  try {
    const { id, nextRun } = create({ kind: 'fixed_interval', everyMs: hour })!
    const run = chat.claimScheduledRun(id, start)!
    db.prepare("UPDATE task_runs SET state='running',attempts=1 WHERE id=?").run(run)
    db.prepare("UPDATE task_runs SET state='retry',retryAt=? WHERE id=?").run(nextRun + 60_000, run)
    const before = scheduler.state(id)
    const version = db.prepare('SELECT version FROM progress').pluck()
    const initial = version.get()
    scheduler.register('agent', task => { calls.push(task); return true }, { onClaim: chat.claimScheduledRun })
    for (let i = 0; i < 50; i++) await scheduler.tick(nextRun + i * 1000)
    expect(calls).toEqual([])
    expect(scheduler.state(id)).toEqual(before)
    expect(version.get()).toBe(initial)
  } finally {
    close()
  }
})

test('领取后推进计划被数据库忽略时，排队记录也回滚', async () => {
  const { db, scheduler, chat, create, calls, close } = fixture()
  try {
    const { id, nextRun } = create({ kind: 'once' })!
    db.exec('CREATE TRIGGER block_advance BEFORE UPDATE OF nextRun ON schedules BEGIN SELECT RAISE(IGNORE); END')
    scheduler.register('agent', task => { calls.push(task); return true }, { onClaim: chat.claimScheduledRun })
    await expect(scheduler.tick(nextRun)).rejects.toThrow()
    expect(calls).toEqual([])
    expect(scheduler.state(id)).toMatchObject({ nextRun, lastRun: null })
    expect(db.prepare('SELECT id FROM task_runs').all()).toEqual([])
  } finally {
    close()
  }
})

test('领取被拒不消耗到期提醒，领取抛错同时回滚入队和计划，下一次扫描可重试', async () => {
  const { db, scheduler, chat, create, calls, close } = fixture()
  try {
    const at = start + hour
    const { id } = create({ kind: 'at', at })!
    const handler = (task: string) => { calls.push(task); return true }
    scheduler.register('agent', handler, { onClaim: () => null })
    await scheduler.tick(at)
    expect(calls).toEqual([])
    expect(scheduler.state(id)).toMatchObject({ nextRun: at, lastRun: null, missed: 0 })
    scheduler.register('agent', handler, {
      onClaim(task, when) {
        chat.claimScheduledRun(task, when)
        throw Error('模拟入队后事务失败')
      },
    })
    await expect(scheduler.tick(at)).rejects.toThrow('模拟入队后事务失败')
    expect(calls).toEqual([])
    expect(db.prepare('SELECT id FROM task_runs').all()).toEqual([])
    expect(scheduler.state(id)).toMatchObject({ nextRun: at, lastRun: null, missed: 0 })
    scheduler.register('agent', handler, { onClaim: chat.claimScheduledRun })
    await scheduler.tick(at)
    expect(calls).toEqual([id])
    expect(db.prepare('SELECT state FROM task_runs').all()).toEqual([{ state: 'queued' }])
  } finally {
    close()
  }
})

test('单个委托入队失败不阻塞同轮其他提醒，重扫只补失败的委托', async () => {
  const { db, chat, scheduler, create, calls, close } = fixture()
  try {
    const at = start + hour
    const ids = [create({ kind: 'at', at })!.id, create({ kind: 'at', at })!.id]
    let failed: string | undefined
    scheduler.register('agent', id => { calls.push(id); return true }, {
      onClaim(id, when) {
        if (!failed) {
          failed = id
          throw Error('模拟第一项写入失败')
        }
        return chat.claimScheduledRun(id, when)
      },
    })
    await expect(scheduler.tick(at)).rejects.toThrow('模拟第一项写入失败')
    expect(calls).toEqual(ids.filter(id => id !== failed))
    expect(db.prepare('SELECT delegation FROM task_runs').pluck().all()).toEqual(calls)
    await scheduler.tick(at)
    expect(calls).toEqual([ids.find(id => id !== failed), failed])
  } finally {
    close()
  }
})

test('慢巡检不阻塞新到期的提醒，同一委托的下一时隙仍等当前执行结束', async () => {
  const { scheduler, create, calls, close } = fixture()
  const at = start + hour
  const patrol = create({ kind: 'fixed_interval', everyMs: hour })!
  const reminder = create({ kind: 'at', at: at + hour, expiresAt: at + hour + 1_000 })!
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let nested!: ReturnType<typeof scheduler.tick>
  scheduler.register('agent', async id => {
    calls.push(id)
    if (calls.length === 1) {
      nested = scheduler.tick(at + hour)
      await gate
    }
    return true
  })
  const first = scheduler.tick(at)
  try {
    expect(calls).toEqual([patrol.id, reminder.id])
    expect((await nested).triggered).toEqual([{ delegation: reminder.id, kind: 'agent' }])
    expect((await scheduler.tick(at + hour)).triggered).toEqual([])
    expect(scheduler.state(patrol.id)?.nextRun).toBe(at + hour)
    release()
    await first
    await scheduler.tick(at + hour + 2_000)
    expect(calls).toEqual([patrol.id, reminder.id, patrol.id])
  } finally {
    release()
    await Promise.all([first, nested])
    close()
  }
})

test('处理器抛错仍释放委托，旧时隙不重跑，下个时隙可领取', async () => {
  const { scheduler, create, calls, close } = fixture()
  try {
    const patrol = create({ kind: 'fixed_interval', everyMs: hour })!
    scheduler.register('agent', async id => {
      calls.push(id)
      if (calls.length === 1) throw Error('上游中断')
      return true
    })
    expect((await scheduler.tick(start + hour)).triggered).toEqual([])
    expect((await scheduler.tick(start + hour)).triggered).toEqual([])
    expect((await scheduler.tick(start + 2 * hour)).triggered).toEqual([{ delegation: patrol.id, kind: 'agent' }])
    expect(calls).toEqual([patrol.id, patrol.id])
  } finally {
    close()
  }
})

test.each(['pause', 'cancel', 'stop_future', 'configure'] as const)('首个处理器等待期间 %s 后原扫描和重入扫描都不派发旧时隙', async action => {
  const { db, scheduler, chat, create, calls, close } = fixture()
  const at = start + hour
  const ids = [create({ kind: 'at', at })!.id, create({ kind: 'at', at })!.id]
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  scheduler.register('agent', async id => {
    calls.push(id)
    if (calls.length === 1) await gate
    return true
  }, { onClaim: chat.claimScheduledRun })
  const first = scheduler.tick(at)
  try {
    expect(calls).toHaveLength(1)
    const other = ids.find(id => id !== calls[0])!
    if (action === 'configure') {
      expect(scheduler.configure(other, SchedulePlan.parse({ kind: 'at', at: at + hour }), at)).toBe(true)
    } else expect(chat.controlTask(other, action, at)).toBe(202)
    const concurrent = scheduler.tick(at)
    release()
    const results = await Promise.all([first, concurrent])
    expect(results.map(r => r.triggered.length)).toEqual([1, 0])
    expect(scheduler.state(other)?.lastRun).toBeNull()
    expect(calls).toHaveLength(1)
    expect(db.prepare('SELECT delegation FROM task_runs').pluck().all()).toEqual(calls)
  } finally {
    release()
    await first
    close()
  }
})

test.each(['改约', '改期'])('等待首个处理器时%s且时刻不变，旧快照跳过，新扫描仅领取新版', async edit => {
  const { db, scheduler, chat, tasks, create, calls, close } = fixture()
  const at = start + hour
  const ids = [create({ kind: 'at', at })!.id, create({ kind: 'at', at })!.id]
  scheduler.register('agent', id => { calls.push(id); return true }, { onClaim: chat.claimScheduledRun })
  try {
    const pending = scheduler.tick(at)
    expect(calls).toHaveLength(1)
    const other = ids.find(id => id !== calls[0])!
    if (edit === '改约') {
      expect(tasks.reviseTask(other, { goal: '新版', deliverable: '摘要', acceptance: '按时' })).toBe(204)
    } else {
      expect(scheduler.configure(other, SchedulePlan.parse({ kind: 'after_completion', everyMs: hour }), at)).toBe(true)
    }
    await pending
    expect(scheduler.state(other)).toMatchObject({ nextRun: at, lastRun: null })
    expect(calls).toHaveLength(1)
    await scheduler.tick(at)
    expect(calls[1]).toBe(other)
    expect(db.prepare('SELECT claimed_revision,claimed_schedule_version FROM task_runs WHERE delegation=?').all(other))
      .toEqual([{ claimed_revision: edit === '改约' ? 2 : 1, claimed_schedule_version: edit === '改期' ? 2 : 1 }])
  } finally {
    close()
  }
})

test('重复间隔跳过积压，过期后只通知一次，单次委托立即触发', async () => {
  const { scheduler, calls, create, close } = fixture()
  try {
    const daily = create({ kind: 'fixed_interval', everyMs: hour, expiresAt: start + hour * 5 })!
    const once = create({ kind: 'once' })!
    const expired: string[] = []
    scheduler.onExpire((id) => expired.push(id))
    await scheduler.tick(start)
    await scheduler.tick(start + hour * 3 + 1)
    expect(calls).toEqual([once.id, daily.id])
    expect(scheduler.state(daily.id)).toMatchObject({ nextRun: start + hour * 4, missed: 2 })
    await scheduler.tick(start + hour * 5)
    await scheduler.tick(start + hour * 6)
    expect(expired).toEqual([daily.id])
    expect(calls).toHaveLength(2)
    expect(scheduler.state(daily.id)).toMatchObject({ status: 'expired', nextRun: null })
  } finally {
    close()
  }
})

test.each(['succeeded', 'failed'])('等待首个处理器期间另一项手动运行 %s，领取前重算完成后间隔', async outcome => {
  const { db, scheduler, chat, create, close } = fixture()
  const ids = [0, 1].map(() => create({ kind: 'after_completion', everyMs: hour })!.id)
  const claims: string[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  scheduler.register('agent', async () => { await gate; return true }, {
    onClaim(id, at) {
      claims.push(id)
      return chat.claimScheduledRun(id, at)
    },
  })
  const at = start + 50
  const tick = scheduler.tick(at)
  try {
    expect(claims).toHaveLength(1)
    const other = ids.find(id => id !== claims[0])!
    const finished = at + 25
    db.prepare("INSERT INTO task_runs(id,delegation,scheduledAt,state,created,manual) VALUES('manual',?,?,'queued',?,1)")
      .run(other, start + 1, start + 1)
    db.exec("UPDATE task_runs SET state='running',attempts=1 WHERE id='manual'")
    db.prepare("UPDATE task_runs SET state=?,finished=? WHERE id='manual'").run(outcome, finished)
    release()
    await tick
    expect(claims).toHaveLength(1)
    expect(scheduler.state(other)).toMatchObject({ nextRun: finished + hour, missed: 0 })
    expect(db.prepare('SELECT count(*) FROM task_runs WHERE delegation=? AND manual=0').pluck().get(other)).toBe(0)
    await scheduler.tick(finished + hour - 1)
    expect(claims).toHaveLength(1)
    await scheduler.tick(finished + hour)
    expect(claims[1]).toBe(other)
  } finally {
    release()
    await tick
    close()
  }
})

test('完成后间隔只从成功结束时刻起算，失败和重试不触发新一轮', async () => {
  const { scheduler, calls, create, db, close } = fixture()
  try {
    const task = create({ kind: 'after_completion', everyMs: hour })!
    await scheduler.tick(start)
    const id = randomUUID()
    db.prepare("INSERT INTO task_runs(id,delegation,scheduledAt,state,created) VALUES(?,?,?,'retry',?)")
      .run(id, task.id, start, start)
    const finished = start + hour * 2
    await scheduler.tick(finished)
    expect(calls).toEqual([task.id])
    db.prepare("UPDATE task_runs SET state='succeeded',finished=? WHERE id=?").run(finished, id)
    await scheduler.tick(finished + hour - 1)
    expect(scheduler.state(task.id)?.nextRun).toBe(finished + hour)
    await scheduler.tick(finished + hour)
    expect(calls).toEqual([task.id, task.id])
  } finally {
    close()
  }
})

test('相同日历计划按时区和星期推算，暂停后跳过旧时刻，只停未来后不再派发', async () => {
  const { scheduler, chat, calls, create, close } = fixture()
  try {
    const plan = SchedulePlan.parse({ kind: 'calendar', timeOfDay: '09:00', weekdays: [4] })
    expect(nextRunFor({ ...plan, timezone: 'America/New_York' }, start)).toBe(start + 14 * hour)
    const task = create(plan)!
    expect(task.nextRun).toBe(start + hour)
    expect(chat.controlTask(task.id, 'pause', start)).toBe(202)
    await scheduler.tick(start + hour)
    expect(calls).toEqual([])
    expect(chat.controlTask(task.id, 'resume', start + 2 * hour)).toBe(202)
    const future = task.nextRun + 7 * 24 * hour
    expect(scheduler.state(task.id)?.nextRun).toBe(future)
    await scheduler.tick(future)
    expect(calls).toEqual([task.id])
    chat.controlTask(task.id, 'stop_future', future + 1)
    await scheduler.tick(future + 7 * 24 * hour)
    expect(scheduler.state(task.id)?.status).toBe('future_stopped')
    expect(calls).toEqual([task.id])
  } finally {
    close()
  }
})

test('启动扫描达到并发上限时同步停止调度，定时器和排队的待领取计划都不再领取', async () => {
  const { db, create, close } = fixture()
  const scheduler = openScheduler(db, { clock: () => start + hour, maxSlowConcurrency: 1 })
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  const claims: string[] = []
  scheduler.register('agent', async () => { await blocked; return true }, {
    onClaim(id) { claims.push(id); return randomUUID() },
  })
  const tasks = [create({ kind: 'at', at: start + hour })!, create({ kind: 'at', at: start + hour })!]
  const pending = scheduler.startup()
  try {
    await pending
    expect(claims).toHaveLength(1)
    scheduler.stop()
    release()
    await scheduler.drain()
    expect((await scheduler.tick()).triggered).toEqual([])
    expect(claims).toHaveLength(1)
    expect(scheduler.state(tasks.find(t => !claims.includes(t.id))!.id)?.nextRun).toBe(start + hour)
  } finally {
    release()
    ;(await pending)()
    await scheduler.drain()
    close()
  }
})

test('解耦派发不阻塞 startup，快车道优先零模型提醒并严格受控慢并发上限', async () => {
  const { db, chat, create, close } = fixture()
  let now = start + hour
  const scheduler = openScheduler(db, { clock: () => now, maxSlowConcurrency: 3 })
  const gates: Array<() => void> = []
  let activeSlow = 0
  let maxActiveSlow = 0
  const startedOrder: string[] = []
  scheduler.register('agent', async (id) => {
    activeSlow++
    maxActiveSlow = Math.max(maxActiveSlow, activeSlow)
    startedOrder.push('slow:' + id)
    await new Promise<void>(resolve => { gates.push(resolve) })
    activeSlow--
    return true
  }, { onClaim: chat.claimScheduledRun })
  const remindStarted: string[] = []
  scheduler.registerTimer(async (id) => {
    remindStarted.push(id)
    startedOrder.push('fast:' + id)
    return true
  }, { onClaim: chat.claimTimerRun })

  const delegations = Array.from({ length: 5 }, () => create({ kind: 'at', at: now })!.id)
  const remindId = randomUUID()
  db.prepare(`INSERT INTO timers(id,topic,title,prompt,mode,fire_at,tainted,memory_disabled,on_time,created_at)
    VALUES(?,1,'快提醒','喝水','remind',?,0,0,1,?)`).run(remindId, now, start)

  const t0 = performance.now()
  const stop = await scheduler.startup()
  const startupMs = performance.now() - t0
  try {
    expect(startupMs).toBeLessThan(100)
    await Promise.resolve()
    expect(remindStarted).toEqual([remindId])
    expect(startedOrder[0]).toBe('fast:' + remindId)
    expect(maxActiveSlow).toBe(3)
    expect(activeSlow).toBe(3)
    // Pause one unclaimed delegation before releasing slots
    const unclaimed = delegations.find(id => !startedOrder.includes('slow:' + id))!
    expect(chat.controlTask(unclaimed, 'pause', now)).toBe(202)
    while (gates.length || activeSlow > 0) {
      const release = gates.shift()
      release?.()
      await new Promise(r => setTimeout(r, 5))
    }
    await scheduler.drain()
    expect(maxActiveSlow).toBe(3)
    expect(startedOrder).not.toContain('slow:' + unclaimed)
    expect(startedOrder.filter(s => s.startsWith('slow:'))).toHaveLength(4)
  } finally {
    stop()
    while (gates.length) gates.shift()?.()
    await scheduler.drain()
    close()
  }
})
