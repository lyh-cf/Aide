import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openResources } from '../apps/server/src/modules/resources/index.js'
import { openResearch } from '../apps/server/src/modules/research/index.js'
import { nextRunFor, openScheduler } from '../apps/server/src/modules/scheduler/index.js'
import { SchedulePlan } from '@aide/contracts'

test('确认原子保存计划，指定时间只触发一次且重启不重复', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-schedule-once-'))
  const db = openDatabase(home)
  const account = openAccount(home, db)
  const tasks = openDelegations(db)
  const resources = openResources(db, home, account.model.info)
  const research = openResearch(db, resources, account.model, tasks)
  const scheduler = openScheduler(db)
  try {
    const origin = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, '请研究项目 alpha 的源码', Date.now())
    tasks.draft(origin, 'research', '请研究项目 alpha 的源码', '')
    const draft = tasks.list().find((item) => item.origin === origin)!
    const due = Date.now() + 3600000
    const plan = SchedulePlan.parse({
      kind: 'at',
      at: due,
      timezone: 'Asia/Shanghai',
    })
    expect(tasks.confirm(draft.id, { ...draft.terms, source: 'alpha@1' }, plan)).toBe(204)
    const saved = tasks.list().find((item) => item.id === draft.id)!
    expect(saved.schedule).toMatchObject({
      kind: 'at',
      nextRun: due,
      status: 'active',
    })
    expect(db.prepare('SELECT COUNT(*) FROM agreements WHERE delegation=?').pluck().get(draft.id)).toBe(1)
    expect(db.prepare('SELECT COUNT(*) FROM schedules WHERE delegation=?').pluck().get(draft.id)).toBe(1)

    const initial = db.prepare('SELECT id FROM runs WHERE delegation=?').pluck().get(draft.id) as string
    db.prepare("UPDATE runs SET state='succeeded',finished=? WHERE id=?").run(due - 10, initial)
    expect((await scheduler.tick(due - 1)).triggered).toHaveLength(0)
    const fired = await scheduler.tick(due)
    expect(fired.triggered).toHaveLength(1)
    expect(db.prepare("SELECT COUNT(*) FROM runs WHERE delegation=? AND state='queued'").pluck().get(draft.id)).toBe(1)
    expect(scheduler.state(draft.id)).toMatchObject({ nextRun: null, lastRun: due, status: 'active' })
    const restarted = openScheduler(db)
    expect((await restarted.tick(due)).triggered).toHaveLength(0)
    expect(scheduler.state(draft.id)?.status).toBe('active')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('固定间隔跳过积压只触发一次，日历按指定时区计算，完成后间隔等待成功', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-schedule-interval-'))
  const db = openDatabase(home)
  const account = openAccount(home, db)
  const tasks = openDelegations(db)
  const resources = openResources(db, home, account.model.info)
  openResearch(db, resources, account.model, tasks)
  let now = Date.parse('2026-12-16T00:00:00Z')
  const scheduler = openScheduler(db, { clock: () => now })
  try {
    const origin = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, '请研究项目 beta 的源码', Date.now())
    tasks.draft(origin, 'research', '请研究项目 beta 的源码', '')
    const draft = tasks.list().find((item) => item.origin === origin)!
    tasks.confirm(draft.id, { ...draft.terms, source: 'beta@1' })
    const initial = db.prepare('SELECT id FROM runs WHERE delegation=?').pluck().get(draft.id) as string
    db.prepare("UPDATE runs SET state='succeeded',finished=? WHERE id=?").run(now, initial)

    const base = now + 60000
    expect(
      scheduler.configure(draft.id, {
        purpose: 'research',
        kind: 'fixed_interval',
        at: base,
        everyMs: 60000,
        timezone: 'Asia/Shanghai',
        firstBehavior: 'baseline',
      }),
    ).toBe(true)
    const first = await scheduler.tick(base + 180000)
    expect(first.triggered).toHaveLength(1)
    expect(scheduler.state(draft.id)).toMatchObject({
      nextRun: base + 240000,
      missed: 3,
      lastRun: base + 180000,
    })

    const calendar = SchedulePlan.parse({
      kind: 'calendar',
      timeOfDay: '09:00',
      weekdays: [1],
      timezone: 'Asia/Shanghai',
    })
    expect(new Date(nextRunFor(calendar, Date.parse('2026-12-16T02:00:00Z'), false)!).toISOString()).toBe(
      '2026-12-21T01:00:00.000Z',
    )

    const after = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(after, '请研究项目 gamma 的源码', Date.now())
    tasks.draft(after, 'research', '请研究项目 gamma 的源码', '')
    const draftAfter = tasks.list().find((item) => item.origin === after)!
    tasks.confirm(draftAfter.id, { ...draftAfter.terms, source: 'gamma@1' })
    const afterRun = db.prepare('SELECT id FROM runs WHERE delegation=?').pluck().get(draftAfter.id) as string
    db.prepare("UPDATE runs SET state='succeeded',finished=? WHERE id=?").run(now, afterRun)
    expect(
      scheduler.configure(draftAfter.id, {
        purpose: 'research',
        kind: 'after_completion',
        everyMs: 60000,
        timezone: 'Asia/Shanghai',
        firstBehavior: 'baseline',
      }),
    ).toBe(true)
    expect(scheduler.state(draftAfter.id)?.nextRun).toBeNull()
    now += 60000
    expect((await scheduler.tick(now)).triggered).toHaveLength(1)
    expect(scheduler.state(draftAfter.id)?.lastRun).toBe(now)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('暂停竞争、只停未来和自然到期不会产生未经许可的运行', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-schedule-stop-'))
  const db = openDatabase(home)
  const account = openAccount(home, db)
  const tasks = openDelegations(db)
  const resources = openResources(db, home, account.model.info)
  const research = openResearch(db, resources, account.model, tasks)
  const scheduler = openScheduler(db)
  try {
    const due = Date.now() + 3600000
    const origin = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, '请研究项目 stop 的源码', Date.now())
    tasks.draft(origin, 'research', '请研究项目 stop 的源码', '')
    const draft = tasks.list().find((item) => item.origin === origin)!
    tasks.confirm(draft.id, { ...draft.terms, source: 'stop@1' }, {
      kind: 'at',
      at: due,
      timezone: 'Asia/Shanghai',
      firstBehavior: 'notify',
    })
    const first = db.prepare('SELECT id FROM runs WHERE delegation=?').pluck().get(draft.id) as string
    db.prepare("UPDATE runs SET state='succeeded',finished=? WHERE id=?").run(due - 10, first)
    expect(research.control(draft.id, 'stop_future')).toBe(202)
    expect((await scheduler.tick(due)).triggered).toHaveLength(0)

    const expiredOrigin = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(expiredOrigin, '请研究项目 expire 的源码', Date.now())
    tasks.draft(expiredOrigin, 'research', '请研究项目 expire 的源码', '')
    const expiredDraft = tasks.list().find((item) => item.origin === expiredOrigin)!
    tasks.confirm(expiredDraft.id, { ...expiredDraft.terms, source: 'expire@1' }, {
      kind: 'at',
      at: due + 5000,
      expiresAt: due + 1000,
      timezone: 'Asia/Shanghai',
    })
    expect((await scheduler.tick(due + 2000)).triggered).toHaveLength(0)
    expect(scheduler.state(expiredDraft.id)?.status).toBe('expired')
    expect((await scheduler.tick(due + 5000)).triggered).toHaveLength(0)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('非研究用途按计划只调用用途处理器一次，不创建模型 Run', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-schedule-handler-'))
  const db = openDatabase(home)
  const tasks = openDelegations(db)
  let now = 100000
  const scheduler = openScheduler(db, { clock: () => now })
  try {
    const origin = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, '请研究项目 observe 的源码', Date.now())
    tasks.draft(origin, 'research', '请研究项目 observe 的源码', '')
    const draft = tasks.list()[0]!
    tasks.confirm(draft.id, { ...draft.terms, source: 'observe@1' })
    expect(
      scheduler.configure(draft.id, {
        purpose: 'observe',
        kind: 'fixed_interval',
        everyMs: 10000,
        timezone: 'Asia/Shanghai',
        firstBehavior: 'baseline',
      }, now),
    ).toBe(true)
    const runs = db.prepare('SELECT COUNT(*) FROM runs WHERE delegation=?').pluck().get(draft.id)
    const calls: string[] = []
    scheduler.register('observe', (delegation) => {
      calls.push(delegation)
      return true
    })
    now += 10000
    expect((await scheduler.tick(now)).triggered).toEqual([
      { delegation: draft.id, kind: 'observe' },
    ])
    expect(calls).toEqual([draft.id])
    expect(db.prepare('SELECT COUNT(*) FROM runs WHERE delegation=?').pluck().get(draft.id)).toBe(runs)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('非研究用途尊重暂停意图并在恢复后按计划继续', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-schedule-pause-'))
  const db = openDatabase(home)
  const account = openAccount(home, db)
  const tasks = openDelegations(db)
  const resources = openResources(db, home, account.model.info)
  const research = openResearch(db, resources, account.model, tasks)
  let now = Date.now()
  const scheduler = openScheduler(db, { clock: () => now })
  try {
    const origin = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, '请研究项目 pause 的源码', Date.now())
    tasks.draft(origin, 'research', '请研究项目 pause 的源码', '')
    const draft = tasks.list()[0]!
    tasks.confirm(draft.id, { ...draft.terms, source: 'pause@1' })
    scheduler.configure(draft.id, {
      purpose: 'observe', kind: 'fixed_interval', everyMs: 10000,
      timezone: 'Asia/Shanghai', firstBehavior: 'baseline',
    }, now)
    let calls = 0
    scheduler.register('observe', () => { calls += 1; return true })
    expect(research.control(draft.id, 'pause')).toBe(202)
    now += 20000
    expect((await scheduler.tick(now)).triggered).toHaveLength(0)
    expect(calls).toBe(0)
    await research.scan()
    now += 10000
    expect((await scheduler.tick(now)).triggered).toHaveLength(0)
    expect(research.control(draft.id, 'resume')).toBe(202)
    await research.scan()
    now += 10000
    expect((await scheduler.tick(now)).triggered).toHaveLength(1)
    expect(calls).toBe(1)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test.each(['pause', 'cancel'] as const)(
  '两计划异步交错：%s 意图阻止旧快照继续派发',
  async (action) => {
    const home = mkdtempSync(join(tmpdir(), `aide-schedule-${action}-interleave-`))
    const db = openDatabase(home)
    const account = openAccount(home, db)
    const tasks = openDelegations(db)
    const resources = openResources(db, home, account.model.info)
    const research = openResearch(db, resources, account.model, tasks)
    let now = 1_000_000
    const scheduler = openScheduler(db, { clock: () => now })
    try {
      const makeDelegation = (label: string) => {
        const origin = randomUUID()
        db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, `请研究项目 ${label} 的源码`, Date.now())
        tasks.draft(origin, 'research', `请研究项目 ${label} 的源码`, '')
        const draft = tasks.list().find((item) => item.origin === origin)!
        tasks.confirm(draft.id, { ...draft.terms, source: `${label}@1` })
        return draft.id
      }
      const delegations = [makeDelegation('one'), makeDelegation('two')]
      const due = now + 10_000
      for (const delegation of delegations) {
        scheduler.configure(
          delegation,
          {
            purpose: 'observe',
            kind: 'fixed_interval',
            everyMs: 10_000,
            timezone: 'Asia/Shanghai',
            firstBehavior: 'baseline',
          },
          now,
        )
      }
      let releaseFirst!: () => void
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      const called: string[] = []
      scheduler.register('observe', async (delegation) => {
        called.push(delegation)
        if (called.length === 1) await firstGate
        return true
      })

      now = due + 1_000
      const ticking = scheduler.tick(now)
      await Promise.resolve()
      expect(called).toHaveLength(1)
      const first = called[0]!
      const other = delegations.find((delegation) => delegation !== first)!
      expect(research.control(other, action)).toBe(202)
      releaseFirst()

      const result = await ticking
      expect(called).toEqual([first])
      expect(result.triggered.map((item) => item.delegation)).toEqual([first])
      expect(scheduler.state(other)).toMatchObject({ nextRun: due, lastRun: null })
      expect(
        db
          .prepare('SELECT control FROM runs WHERE delegation=? ORDER BY rowid DESC LIMIT 1')
          .pluck()
          .get(other),
      ).toBe(action)
    } finally {
      db.close()
      rmSync(home, { recursive: true, force: true })
    }
  },
)
