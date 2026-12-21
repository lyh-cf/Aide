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
    db, chat, scheduler, create, calls,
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
