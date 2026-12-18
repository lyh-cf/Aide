import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openJobs } from '../apps/server/src/modules/jobs/index.js'
import { openMaterials } from '../apps/server/src/modules/materials/index.js'
import { openNotifications } from '../apps/server/src/modules/notifications/index.js'
import { openObservations } from '../apps/server/src/modules/observations/index.js'

test('删除委托会清理观察、岗位、追踪、通知与其他外键关联，但保留上传资料', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-delegation-cleanup-'))
  const db = openDatabase(home)
  try {
    const tasks = openDelegations(db)
    const materials = openMaterials(db, home)
    const notifications = openNotifications(db)
    notifications.configure({ ...notifications.preferences(), dndStart: '00:00', dndEnd: '00:00' })
    const observations = openObservations(db, { notifications })
    const jobs = openJobs(db, { materials, observations, notifications })

    const makeDelegation = (question: string) => {
      const origin = randomUUID()
      tasks.propose({ id: origin, question })
      const draft = tasks.list().find((item) => item.origin === origin)!
      tasks.confirm(draft.id, { ...draft.terms, source: 'cleanup@1' })
      return draft.id
    }
    const target = makeDelegation('请研究项目 alpha 的源码')
    const neighbor = makeDelegation('请研究项目 beta 的源码')

    const material = materials.create({
      name: '脱敏资料',
      text: '仅用于删除清理测试的资料',
      source: 'test',
      purpose: 'cleanup',
      allowModel: true,
    })
    const source = observations.configure({
      delegation: target,
      kind: 'jobs',
      url: 'https://example.test/jobs',
      label: '清理测试来源',
      firstBehavior: 'baseline',
      notifyPolicy: 'manual',
    })!
    expect(source).toBeTruthy()

    const at = Date.now()
    const job = (title: string) => ({
      id: 'job-1',
      title,
      company: 'Example',
      city: '上海',
      url: 'https://example.test/jobs/1',
      summary: 'TypeScript Agent',
      updatedAt: at,
    })
    await observations.checkDelegation(
      target,
      at,
      async () => ({ state: 'complete' as const, items: [job('Engineer')] }),
    )
    await observations.checkDelegation(
      target,
      at + 1,
      async () => ({ state: 'complete' as const, items: [job('Senior Engineer')] }),
    )
    expect(
      observations.overview(target).changes.length,
    ).toBeGreaterThan(0)
    expect(
      jobs.configure({
        delegation: target,
        source,
        material,
        materialVersion: null,
        cities: ['上海'],
        directions: ['Engineer'],
      }),
    ).toBe(true)
    jobs.evaluate(target, at + 2)
    jobs.reject({ delegation: target, jobId: 'job-1', feedback: 'rejected', note: '合成反馈' })

    for (const [title, key] of [
      ['清理通知一', 'cleanup:notification:1'],
      ['清理通知二', 'cleanup:notification:2'],
    ] as const) {
      expect(
        notifications.enqueue(
          {
            delegation: target,
            kind: 'tracking-impact',
            title,
            body: '合成通知正文',
            dedupeKey: key,
            action: 'continue:cleanup',
          },
          at,
        ),
      ).toBeTruthy()
    }
    expect(notifications.dispatch(at + 10)).toBe(2)
    const inbox = notifications.overview().items
    expect(inbox).toHaveLength(2)

    const trackId = randomUUID()
    db.prepare(
      `INSERT INTO report_tracks
       (delegation,id,reportDelegation,reportVersion,conclusion,keywords,created)
       VALUES(?,?,?,?,?,?,?)`,
    ).run(target, trackId, target, randomUUID(), '旧结论', '[]', at)
    db.prepare(
      `INSERT INTO report_tracks
       (delegation,id,reportDelegation,reportVersion,conclusion,keywords,created)
       VALUES(?,?,?,?,?,?,?)`,
    ).run(neighbor, randomUUID(), target, randomUUID(), '其他委托引用旧报告', '[]', at)
    db.prepare(
      'INSERT INTO tracking_continues(notification,delegation,origin) VALUES(?,?,?)',
    ).run(inbox[0]!.id, target, randomUUID())
    db.prepare(
      'INSERT INTO tracking_continues(notification,delegation,origin) VALUES(?,?,?)',
    ).run(inbox[1]!.id, neighbor, randomUUID())

    const run = db
      .prepare('SELECT id FROM runs WHERE delegation=? ORDER BY rowid DESC LIMIT 1')
      .pluck()
      .get(target) as string
    db.prepare(
      "INSERT INTO notifications(delegation,run,kind,text,created) VALUES(?,?, 'complete','旧站内消息',?)",
    ).run(target, run, at)
    db.prepare(
      "UPDATE runs SET state='cancelled' WHERE delegation=?",
    ).run(target)
    db.prepare(
      "UPDATE delegations SET state='Cancelled' WHERE id=?",
    ).run(target)
    db.prepare(
      "UPDATE schedules SET status='cancelled' WHERE delegation=?",
    ).run(target)

    const impact = tasks.impact(target)!
    expect(impact.canDelete).toBe(true)
    expect(impact.notices).toBe(5)
    expect(impact.effects.join('\n')).toContain('1 个观察来源')
    expect(impact.effects.join('\n')).toContain('1 条岗位配置')
    expect(impact.effects.join('\n')).toContain('2 条报告追踪')

    expect(tasks.remove(target, true)).toBe(204)
    expect(
      db.prepare('SELECT id FROM delegations').pluck().all(),
    ).toEqual([neighbor])
    for (const table of [
      'observation_checks',
      'observation_objects',
      'observation_changes',
      'observation_sources',
      'job_profiles',
      'job_matches',
      'job_feedback',
      'report_tracks',
      'tracking_continues',
      'notification_queue',
      'inbox_notifications',
      'notifications',
    ]) {
      expect(
        db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get(),
        table,
      ).toBe(0)
    }
    expect(
      db.prepare('SELECT COUNT(*) FROM materials').pluck().get(),
    ).toBe(1)
    expect(
      db.prepare('SELECT COUNT(*) FROM turns').pluck().get(),
    ).toBe(2)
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
