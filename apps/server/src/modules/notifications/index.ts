import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { NotificationOverview, NotificationPreferences } from '@aide/contracts'

type Preferences = typeof NotificationPreferences._output

const formatters = new Map<string, Intl.DateTimeFormat>()
function formatter(timeZone: string) {
  let value = formatters.get(timeZone)
  if (!value) {
    value = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
    formatters.set(timeZone, value)
  }
  return value
}

function localParts(ms: number, timeZone: string) {
  const parts = Object.fromEntries(
    formatter(timeZone)
      .formatToParts(new Date(ms))
      .filter((part) => part.type !== 'literal')
      .map((part) => [part.type, Number(part.value)]),
  )
  return {
    year: parts.year!,
    month: parts.month!,
    day: parts.day!,
    hour: parts.hour!,
    minute: parts.minute!,
  }
}

function zonedToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
) {
  const guess = Date.UTC(year, month - 1, day, hour, minute)
  const local = localParts(guess, timeZone)
  const asUtc = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute)
  return guess + (guess - asUtc)
}

function minutes(value: string) {
  const [hour, minute] = value.split(':').map(Number) as [number, number]
  return hour * 60 + minute
}

export function nextAllowedDeliveryAt(at: number, preferences: Preferences) {
  return nextAllowed(at, preferences)
}

function nextAllowed(at: number, preferences: Preferences) {
  const start = minutes(preferences.dndStart)
  const end = minutes(preferences.dndEnd)
  if (start === end) return at
  const local = localParts(at, preferences.timezone)
  const current = local.hour * 60 + local.minute
  const overnight = start > end
  const inside = overnight
    ? current >= start || current < end
    : current >= start && current < end
  if (!inside) return at
  const dayOffset = overnight && current >= start ? 1 : 0
  const date = new Date(Date.UTC(local.year, local.month - 1, local.day + dayOffset))
  const [, minute] = preferences.dndEnd.split(':').map(Number) as [number, number]
  const [hour] = preferences.dndEnd.split(':').map(Number) as [number, number]
  return zonedToUtc(
    date.getUTCFullYear(),
    date.getUTCMonth() + 1,
    date.getUTCDate(),
    hour,
    minute,
    preferences.timezone,
  )
}

export function openNotifications(db: Database.Database) {
  function preferences() {
    return NotificationPreferences.parse(
      db.prepare('SELECT timezone,dndStart,dndEnd,digestMinutes FROM notification_preferences WHERE id=1').get(),
    )
  }

  function configure(input: Preferences) {
    const value = NotificationPreferences.parse(input)
    try {
      formatter(value.timezone)
    } catch {
      return false
    }
    db.prepare(
      'UPDATE notification_preferences SET timezone=?,dndStart=?,dndEnd=?,digestMinutes=? WHERE id=1',
    ).run(value.timezone, value.dndStart, value.dndEnd, value.digestMinutes)
    return true
  }

  function enqueue(
    input: {
      delegation?: string | null
      timerId?: string | null
      topic?: number
      kind: string
      title: string
      body: string
      dedupeKey: string
      important?: boolean
      digestGroup?: string | null
      action?: string | null
      // 用户指定了时刻的提醒：不受免打扰与摘要合并延后
      onTime?: boolean
    },
    at = Date.now(),
  ) {
    if ((input.delegation != null) === (input.timerId != null)) throw Error('通知只能归属一个委托或跟进')
    if (input.important === false) return null
    const prefs = preferences()
    const allowed = nextAllowed(at, prefs)
    const visibleAt = input.onTime
      ? at
      : prefs.digestMinutes > 0
        ? Math.max(allowed, at + prefs.digestMinutes * 60000)
        : allowed
    const id = randomUUID()
    const result = db
      .prepare(
        `INSERT INTO notification_queue
         (id,delegation,timer_id,topic,kind,title,body,dedupeKey,digestGroup,created,visibleAt,deliveredAt,action)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL,?) ON CONFLICT(dedupeKey) DO NOTHING`,
      )
      .run(
        id,
        input.delegation ?? null,
        input.timerId ?? null,
        input.topic ?? 1,
        input.kind,
        input.title,
        input.body,
        input.dedupeKey,
        prefs.digestMinutes > 0
          ? input.digestGroup ?? input.delegation ?? input.timerId
          : null,
        at,
        visibleAt,
        input.action ?? null,
      )
    if (!result.changes && !db.prepare('SELECT 1 FROM notification_queue WHERE dedupeKey=?').get(input.dedupeKey))
      throw Error('通知未入队')
    return result.changes ? id : null
  }

  type Queued = {
    id: string; delegation: string | null; timerId: string | null; topic: number
    kind: string; title: string; body: string; digestGroup: string | null; action: string | null
  }

  function deliver(now: number, immediate: boolean) {
    return db.transaction(() => {
      const rows = db.prepare<[number, number], Queued>(
        `SELECT id,delegation,timer_id AS timerId,topic,kind,title,body,digestGroup,action
         FROM notification_queue WHERE deliveredAt IS NULL AND (? OR visibleAt<=?) ORDER BY created,rowid`,
      ).all(Number(immediate), now)
      const groups = new Map<string, Queued[]>()
      for (const row of rows) {
        const owner = row.delegation ? 'd:' + row.delegation : 't:' + row.timerId
        const key = row.action ? 'action:' + row.id : immediate ? 'summary:' + owner
          : row.digestGroup ? owner + ':' + row.topic + ':' + row.digestGroup : row.id
        const group = groups.get(key) ?? []
        group.push(row)
        groups.set(key, group)
      }
      let delivered = 0
      for (const [group, items] of groups) {
        const first = items[0]!
        const ids = items.map(item => item.id)
        const dedupeKey = immediate ? 'summary:' + ids.sort().join(',') : 'inbox:' + group + ':' + ids.join(',')
        const single = items.length === 1
        const title = single ? first.title : items.length + (immediate ? ' 条待发送通知摘要' : ' 条更新摘要')
        const body = single ? first.body : items.map(item => `${item.title}：${item.body}`).join('\n')
        const inserted = db.prepare(
          `INSERT INTO inbox_notifications(id,delegation,timer_id,topic,kind,title,body,dedupeKey,created,action)
           VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(dedupeKey) DO NOTHING`,
        ).run(randomUUID(), first.delegation, first.timerId, first.topic,
          single ? first.kind : immediate ? 'summary' : 'digest', title, body, dedupeKey, now, single ? first.action : null)
        if (inserted.changes === 1) delivered++
        else if (!db.prepare('SELECT 1 FROM inbox_notifications WHERE dedupeKey=?').get(dedupeKey))
          throw Error('站内通知未送达')
        const marked = db.prepare(`UPDATE notification_queue SET deliveredAt=?
          WHERE deliveredAt IS NULL AND id IN (SELECT value FROM json_each(?))`).run(now, JSON.stringify(ids))
        if (marked.changes !== ids.length) throw Error('通知投递状态未完整提交')
      }
      return delivered
    }).immediate()
  }

  function dispatch(now = Date.now()) { return deliver(now, false) }
  function summary(now = Date.now()) { return deliver(now, true) }

  function overview() {
    const items = db
      .prepare(
        `SELECT id,delegation,timer_id AS timerId,topic,kind,title,body,action,created,readAt IS NOT NULL AS read
         FROM inbox_notifications ORDER BY created DESC, rowid DESC LIMIT 100`,
      )
      .all()
    const pending = Number(
      db
        .prepare('SELECT COUNT(*) FROM notification_queue WHERE deliveredAt IS NULL')
        .pluck()
        .get(),
    )
    const unread = Number(
      db.prepare('SELECT COUNT(*) FROM inbox_notifications WHERE readAt IS NULL').pluck().get(),
    )
    const nextAt = db
      .prepare('SELECT MIN(visibleAt) FROM notification_queue WHERE deliveredAt IS NULL')
      .pluck()
      .get() as number | null
    return NotificationOverview.parse({ preferences: preferences(), items, pending, unread, nextAt })
  }

  /** 把已送达的通知标为已读（给了编号就只标这几条），返回本次标记的条数。 */
  function markRead(now = Date.now(), ids?: readonly string[]) {
    if (!ids) return db.prepare('UPDATE inbox_notifications SET readAt=? WHERE readAt IS NULL').run(now).changes
    return db
      .prepare('UPDATE inbox_notifications SET readAt=? WHERE readAt IS NULL AND id IN (SELECT value FROM json_each(?))')
      .run(now, JSON.stringify(ids)).changes
  }

  return { preferences, configure, enqueue, dispatch, summary, overview, markRead }
}
export type NotificationService = ReturnType<typeof openNotifications>
