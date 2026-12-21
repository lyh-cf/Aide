import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { openNotifications } from '../apps/server/src/modules/notifications/index.js'

test('删除委托清理尝试、计划与通知，保留资料、交付和其他委托', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-delegation-cleanup-'))
  const db = openDatabase(home)
  try {
    const tasks = openDelegations(db)
    const files = openAttachments(db, home)
    const note = await files.createNote({ title: '行程', content: '合成样本' })
    const notifications = openNotifications(db)
    notifications.configure({ ...notifications.preferences(), dndStart: '00:00', dndEnd: '00:00' })
    function create(goal: string) {
      const origin = randomUUID()
      db.prepare("INSERT INTO turns(id,question,state) VALUES(?,?,'done')").run(origin, goal)
      return tasks.createScheduled(origin, {
        goal, deliverable: '摘要', acceptance: '附链接', source: '公开网页', budget: 0, stop: '随时取消',
      }, { kind: 'calendar', timeOfDay: '08:00' })!.id
    }
    const target = create('每日整理')
    const neighbor = create('每日提醒')
    const run = randomUUID()
    const delivery = randomUUID()
    db.prepare("INSERT INTO task_runs(id,delegation,scheduledAt,state,created) VALUES(?,?,1,'queued',1)").run(run, target)
    db.prepare("UPDATE task_runs SET state='running',attempts=1 WHERE id=?").run(run)
    db.prepare("INSERT INTO turns(id,question,answer,kind,state) VALUES(?,'整理','已交付','task','done')").run(delivery)
    db.prepare("UPDATE task_runs SET state='succeeded',turn=?,finished=2 WHERE id=?").run(delivery, run)
    notifications.enqueue({ delegation: target, kind: 'task', title: '整理', body: '已交付', dedupeKey: run, action: delivery })
    expect(notifications.dispatch(Date.now() + 1)).toBe(1)
    expect(tasks.impact(target)).toMatchObject({ canDelete: true, runs: 1, attempts: 1, notices: 1 })
    expect(tasks.remove(target, false)).toBe(400)
    expect(tasks.remove(target, true)).toBe(204)
    expect(tasks.remove(target, true)).toBe(404)
    expect(tasks.listScheduled().map(item => item.id)).toEqual([neighbor])
    for (const table of ['delegation_attempts', 'task_runs', 'notification_queue', 'inbox_notifications'])
      expect(db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get(), table).toBe(0)
    expect(db.pragma('foreign_key_check')).toEqual([])
    expect(db.prepare('SELECT COUNT(*) FROM turns').pluck().get()).toBe(3)
    expect(files.listLibrary()).toEqual([note])
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('执行过的后台委托可以删除，执行记录一并清理；正在执行时不能删除', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-delegation-cleanup-'))
  const db = openDatabase(home)
  try {
    const tasks = openDelegations(db)
    const at = Date.now()
    const origin = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, '每天整理新闻', at)
    const created = tasks.createScheduled(
      origin,
      { goal: '每日整理', source: '联网搜索与已授权资料', budget: 0, deliverable: '整理新闻', acceptance: '附链接', stop: '取消时停止' },
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '09:00', firstBehavior: 'notify' },
      at,
    )!
    const run = (state: string, scheduledAt: number) =>
      db
        .prepare('INSERT INTO task_runs(id,delegation,scheduledAt,state,created) VALUES(?,?,?,?,?)')
        .run(randomUUID(), created.id, scheduledAt, state, at)
    run('succeeded', at)
    run('running', at + 1)

    const busy = tasks.impact(created.id)!
    expect(busy.canDelete).toBe(false)
    expect(busy.reason).toContain('尚未停止')
    expect(tasks.remove(created.id, true)).toBe(409)

    db.prepare("UPDATE task_runs SET state='cancelled' WHERE state='running'").run()
    const idle = tasks.impact(created.id)!
    expect(idle.canDelete).toBe(true)
    expect(idle.effects.join('\n')).toContain('删除 2 条后台执行记录')
    expect(tasks.remove(created.id, true)).toBe(204)
    expect(db.prepare('SELECT COUNT(*) FROM task_runs').pluck().get()).toBe(0)
    expect(db.prepare('SELECT COUNT(*) FROM delegations').pluck().get()).toBe(0)
    expect(db.prepare('SELECT COUNT(*) FROM turns').pluck().get()).toBe(1)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})
