import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openNotifications } from '../apps/server/src/modules/notifications/index.js'
import { notificationRoutes } from '../apps/server/src/routes/notifications.js'

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'aide-continuous-notifications-'))
  const db = openDatabase(home)
  const tasks = openDelegations(db)
  const origin = randomUUID()
  db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, '请研究项目 notes 的源码', Date.now())
  tasks.draft(origin, 'research', '请研究项目 notes 的源码', '')
  const draft = tasks.list().find((item) => item.origin === origin)!
  tasks.confirm(draft.id, { ...draft.terms, source: 'notes@1' })
  return {
    home,
    db,
    delegation: draft.id,
    close() {
      db.close()
      rmSync(home, { recursive: true, force: true })
    },
  }
}

test('自动摘要与立即汇总不合并可操作通知，保留动作和证据关联', () => {
  const fixture = setup()
  const notifications = openNotifications(fixture.db)
  try {
    notifications.configure({
      timezone: 'Asia/Shanghai',
      dndStart: '22:00',
      dndEnd: '07:00',
      digestMinutes: 60,
    })
    const at = Date.parse('2026-12-16T02:00:00Z')
    const changeIds = Object.fromEntries(
      ['a', 'b', 'c', 'd'].map((key) => [key, randomUUID()]),
    ) as Record<'a' | 'b' | 'c' | 'd', string>
    for (const [key, title] of [
      ['a', '追踪更新 A'],
      ['b', '追踪更新 B'],
    ] as const) {
      notifications.enqueue(
        {
          delegation: fixture.delegation,
          changeId: changeIds[key],
          kind: 'tracking-impact',
          title,
          body: `证据 ${key}`,
          dedupeKey: `tracking:${key}`,
          digestGroup: fixture.delegation,
          action: `continue:track-${key}`,
        },
        at,
      )
    }
    expect(notifications.dispatch(at + 60 * 60000 + 1)).toBe(2)
    const dispatched = new Map(
      notifications.overview().items.map((item) => [item.changeId, item]),
    )
    expect(dispatched.get(changeIds.a)).toMatchObject({
      action: 'continue:track-a',
      kind: 'tracking-impact',
    })
    expect(dispatched.get(changeIds.b)).toMatchObject({
      action: 'continue:track-b',
      kind: 'tracking-impact',
    })

    for (const [key, title] of [
      ['c', '追踪更新 C'],
      ['d', '追踪更新 D'],
    ] as const) {
      notifications.enqueue(
        {
          delegation: fixture.delegation,
          changeId: changeIds[key],
          kind: 'tracking-impact',
          title,
          body: `证据 ${key}`,
          dedupeKey: `summary:${key}`,
          digestGroup: fixture.delegation,
          action: `continue:track-${key}`,
        },
        at + 60 * 60000,
      )
    }
    expect(notifications.summary(at + 120 * 60000)).toBe(2)
    const summarized = new Map(
      notifications.overview().items.map((item) => [item.changeId, item]),
    )
    expect(summarized.get(changeIds.c)).toMatchObject({
      action: 'continue:track-c',
      kind: 'tracking-impact',
    })
    expect(summarized.get(changeIds.d)).toMatchObject({
      action: 'continue:track-d',
      kind: 'tracking-impact',
    })
  } finally {
    fixture.close()
  }
})

test('通知设置拒绝非法 IANA 时区并返回 422', async () => {
  const fixture = setup()
  const notifications = openNotifications(fixture.db)
  try {
    const invalid = {
      timezone: 'Invalid/Zone',
      dndStart: '22:00',
      dndEnd: '07:00',
      digestMinutes: 30,
    }
    expect(notifications.configure(invalid)).toBe(false)
    expect(notifications.preferences().timezone).toBe('Asia/Shanghai')
    const api = new Hono()
    api.route('/notifications', notificationRoutes(notifications))
    const response = await api.request('http://localhost/notifications/preferences', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(invalid),
    })
    expect(response.status).toBe(422)
  } finally {
    fixture.close()
  }
})

test('按上海时间跨夜免打扰，随机入队后到点只投递一次', () => {
  const fixture = setup()
  try {
    const notifications = openNotifications(fixture.db)
    let seed = 1216
    for (let i = 0; i < 128; i++) {
      seed = (seed * 16807) % 2147483647
      const minute = [419, 420, 1319, 1320][i] ?? seed % 1440
      const day = Date.parse('2026-12-16T00:00:00+08:00') + i * 86400000
      const at = day + minute * 60000
      const due = day + (minute < 420 ? 420 : minute >= 1320 ? 1860 : minute) * 60000
      notifications.enqueue({
        delegation: fixture.delegation,
        kind: 'tracking-impact',
        title: '变更',
        body: String(i),
        dedupeKey: 'clock:' + i,
      }, at)
      if (due > at) expect(notifications.dispatch(due - 1)).toBe(0)
      expect(notifications.dispatch(due)).toBe(1)
      expect(notifications.dispatch(due)).toBe(0)
    }
  } finally {
    fixture.close()
  }
})

test('未读计数：送达后计为未读，标记已读后清零，之后的新通知重新计数；标记只影响已送达的通知', () => {
  const fixture = setup()
  const notifications = openNotifications(fixture.db)
  try {
    const at = Date.parse('2026-12-17T04:00:00Z')
    for (const key of ['a', 'b'])
      notifications.enqueue({ delegation: fixture.delegation, kind: 'task', title: '结果 ' + key, body: '内容', dedupeKey: 'unread:' + key, action: null }, at)
    notifications.dispatch(at)
    expect(notifications.overview()).toMatchObject({ unread: 2 })
    expect(notifications.overview().items.every((item) => item.read === false)).toBe(true)
    expect(notifications.markRead(at + 1000)).toBe(2)
    expect(notifications.overview()).toMatchObject({ unread: 0 })
    expect(notifications.overview().items.every((item) => item.read)).toBe(true)
    notifications.enqueue({ delegation: fixture.delegation, kind: 'task', title: '结果 c', body: '内容', dedupeKey: 'unread:c', action: null }, at + 2000)
    expect(notifications.markRead(at + 2500)).toBe(0)
    notifications.dispatch(at + 3000)
    expect(notifications.overview()).toMatchObject({ unread: 1 })
  } finally {
    fixture.close()
  }
})

test('按编号标记已读：只标记列出的通知，重复标记不再计数；不带编号时全部标记；编号无效时拒绝', async () => {
  const fixture = setup()
  const notifications = openNotifications(fixture.db)
  const api = new Hono()
  api.route('/notifications', notificationRoutes(notifications))
  const read = (body: unknown) =>
    api.request('http://localhost/notifications/read', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  try {
    const at = Date.parse('2026-12-18T04:00:00Z')
    for (const key of ['a', 'b', 'c'])
      notifications.enqueue({ delegation: fixture.delegation, kind: 'task', title: '结果 ' + key, body: '内容', dedupeKey: 'ids:' + key, onTime: true }, at)
    notifications.dispatch(at)
    const byTitle = new Map(notifications.overview().items.map((item) => [item.title, item.id]))
    const a = byTitle.get('结果 a')!
    const b = byTitle.get('结果 b')!

    expect(await (await read({ ids: [a, b] })).json()).toEqual({ marked: 2 })
    expect(await (await read({ ids: [a] })).json()).toEqual({ marked: 0 })
    const after = notifications.overview()
    expect(after.unread).toBe(1)
    expect(after.items.filter((item) => !item.read).map((item) => item.title)).toEqual(['结果 c'])

    expect((await read({ ids: ['not-an-id'] })).status).toBe(400)
    expect(notifications.overview().unread).toBe(1)
    expect(await (await read({})).json()).toEqual({ marked: 1 })
    expect(notifications.overview().unread).toBe(0)
  } finally {
    fixture.close()
  }
})
