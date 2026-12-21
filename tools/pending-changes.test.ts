import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openNotifications } from '../apps/server/src/modules/notifications/index.js'
import { openObservations } from '../apps/server/src/modules/observations/index.js'
import { openResources } from '../apps/server/src/modules/resources/index.js'
import { openResearch } from '../apps/server/src/modules/research/index.js'

function fixture(home: string) {
  const db = openDatabase(home)
  const delegations = openDelegations(db)
  const notifications = openNotifications(db)
  const observations = openObservations(db, { notifications })
  const account = openAccount(home, db)
  const resources = openResources(db, home, account.model.info)
  const research = openResearch(db, resources, account.model, delegations)
  return { db, delegations, notifications, observations, research }
}

function makeResearchDelegation(app: ReturnType<typeof fixture>, question: string, source: string) {
  const origin = randomUUID()
  app.db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, question, Date.now())
  app.delegations.draft(origin, 'research', question, '')
  const draft = app.delegations.list().find((d) => d.origin === origin)!
  app.delegations.confirm(draft.id, { ...draft.terms, source })
  return draft.id
}

for (const action of ['pause', 'cancel', 'stop_future', 'parallel', 'manual', 'revision', 'paused'] as const) {
  test(`分析批次间处理 ${action}，已提交项不重做`, async () => {
    const home = mkdtempSync(join(tmpdir(), 'aide-yield-'))
    const app = fixture(home)
    try {
      const id = makeResearchDelegation(app, '请研究项目 yielding 的源码', 'yielding@1')
      const source = app.observations.configure({
        delegation: id, kind: 'releases', label: '样本', url: 'https://example.test/releases',
        firstBehavior: 'notify', notifyPolicy: 'generic',
      })!
      const items = Array.from({ length: 300 }, (_, n) => ({ id: String(n), title: `公告 ${n}` }))
      const check = app.observations.begin(source, 1000)!
      app.observations.complete(source, check.id, check.token, { state: 'complete', items }, 1000)
      if (action === 'manual') app.db.prepare("UPDATE delegations SET state='Paused' WHERE id=?").run(id)
      const analyze = () => app.observations.analyzePending(id)
      const running = analyze()
      const pending = () => app.observations.pendingChanges(id).length
      const queued = () => app.notifications.overview().pending
      expect(pending()).toBe(172)
      if (action === 'revision') app.db.prepare('UPDATE delegations SET revision=revision+1 WHERE id=?').run(id)
      else if (action === 'paused') app.db.prepare("UPDATE delegations SET state='Paused' WHERE id=?").run(id)
      else if (action === 'parallel') {
        const both = await Promise.all([running, analyze()])
        expect(both[0] + both[1]).toBe(300)
      } else if (action !== 'manual') {
        const control = app.db.prepare(`SELECT d.state,d.revision,r.control FROM delegations d
          JOIN runs r ON r.delegation=d.id WHERE d.id=?`)
        expect(control.get(id)).toEqual({ state: 'Active', revision: 1, control: null })
        expect(app.research.control(id, action)).toBe(202)
        expect(control.get(id)).toEqual({ state: 'Active', revision: 1, control: action })
      }
      await running
      if (action === 'pause' || action === 'cancel' || action === 'stop_future') {
        expect(app.delegations.list().find((task) => task.id === id)).toMatchObject({
          state: 'Active', revision: 1, control: action,
        })
      }
      const stopped = ['pause', 'cancel', 'revision', 'paused'].includes(action)
      expect(pending()).toBe(stopped ? 172 : 0)
      expect(queued()).toBe(stopped ? 128 : 300)
    } finally {
      app.db.close()
      rmSync(home, { recursive: true, force: true })
    }
  })
}

test('通用分析中断后已提交的变化与通知一一对应，重开数据库后按原顺序补齐', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-pending-'))
  let app = fixture(home)
  try {
    const id = makeResearchDelegation(app, '请研究项目 pending 的源码', 'pending@1')
    app.notifications.configure({ ...app.notifications.preferences(), dndStart: '00:00', dndEnd: '00:00' })
    const add = (label: string, start: number, length: number, manual: boolean, at: number) => {
      const source = app.observations.configure({
        delegation: id, kind: 'releases', label, url: 'https://example.test/releases',
        firstBehavior: 'notify', notifyPolicy: manual ? 'manual' : 'generic',
      })!
      const check = app.observations.begin(source, at)!
      const items = Array.from({ length }, (_, i) => ({ id: String(start + i), title: `公告 ${start + i}` }))
      app.observations.complete(source, check.id, check.token, { state: 'complete', items }, at)
    }
    add('手动', 900, 3, true, 1000)
    add('晚批', 260, 5, false, 3000)
    add('甲', 0, 100, false, 2000)
    add('乙', 100, 160, false, 2000)
    const analyze = () => app.observations.analyzePending(id, 4000)
    const committed = () => app.db.prepare(`SELECT objectId FROM observation_changes
      WHERE analysisState='notified' ORDER BY created,rowid`).pluck().all()
    const delivered = () => app.db.prepare(`SELECT c.objectId FROM inbox_notifications n
      JOIN observation_changes c ON n.changeId=c.id ORDER BY n.rowid`).pluck().all()
    const expected = Array.from({ length: 265 }, (_, i) => String(i))
    app.db.exec(`CREATE TEMP TRIGGER fail_analysis BEFORE UPDATE OF analysisState ON main.observation_changes
      WHEN OLD.objectId='150' BEGIN SELECT RAISE(ABORT,'合成中断'); END;`)
    await expect(analyze()).rejects.toThrow('合成中断')
    const saved = committed()
    expect(saved).toHaveLength(128)
    expect(saved).toEqual(expected.slice(0, saved.length))
    app.notifications.dispatch(4000)
    expect(delivered()).toEqual(saved)
    app.db.close()
    app = fixture(home)
    expect(await analyze()).toBe(265 - saved.length)
    expect(await analyze()).toBe(0)
    app.notifications.dispatch(5000)
    expect(app.notifications.dispatch(5000)).toBe(0)
    expect(committed()).toEqual(expected)
    expect(delivered()).toEqual(expected)
    const pending = app.db.prepare("SELECT objectId FROM observation_changes WHERE analysisState='pending' ORDER BY rowid").pluck().all()
    expect(pending).toEqual(['900', '901', '902'])
  } finally {
    if (app.db.open) app.db.close()
    rmSync(home, { recursive: true, force: true })
  }
})
