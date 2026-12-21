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
      delegation: string
      changeId?: string | null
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
        `INSERT OR IGNORE INTO notification_queue
         (id,delegation,changeId,kind,title,body,dedupeKey,digestGroup,created,visibleAt,deliveredAt,action)
         VALUES(?,?,?,?,?,?,?,?,?,?,NULL,?)`,
      )
      .run(
        id,
        input.delegation,
        input.changeId ?? null,
        input.kind,
        input.title,
        input.body,
        input.dedupeKey,
        prefs.digestMinutes > 0
          ? input.digestGroup ?? input.delegation
          : null,
        at,
        visibleAt,
        input.action ?? null,
      )
    return result.changes ? id : null
  }

  function dispatch(now = Date.now()) {
    return db.transaction(() => {
      const rows = db
        .prepare(
          `SELECT id,delegation,changeId,kind,title,body,dedupeKey,digestGroup,created,action
           FROM notification_queue
           WHERE deliveredAt IS NULL AND visibleAt<=?
           ORDER BY created,rowid`,
        )
        .all(now) as {
        id: string
        delegation: string
        changeId: string | null
        kind: string
        title: string
        body: string
        dedupeKey: string
        digestGroup: string | null
        created: number
        action: string | null
      }[]
      const groups = new Map<string, typeof rows>()
      for (const row of rows) {
        // Actionable notifications must keep their own changeId so that the
        // continue-research draft can recover the exact evidence.
        const key = row.action ? `action:${row.id}` : row.digestGroup ?? row.id
        groups.set(key, [...(groups.get(key) ?? []), row])
      }
      let delivered = 0
      for (const [group, items] of groups) {
        const first = items[0]!
        const dedupeKey = 'inbox:' + group + ':' + items.map((item) => item.id).join(',')
        const title =
          items.length === 1 ? first.title : `${items.length} 条更新摘要`
        const body =
          items.length === 1
            ? first.body
            : items.map((item) => `${item.title}：${item.body}`).join('\n')
        const inserted = db
          .prepare(
            `INSERT OR IGNORE INTO inbox_notifications
             (id,delegation,changeId,kind,title,body,dedupeKey,created,action)
             VALUES(?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            randomUUID(),
            first.delegation,
            items.length === 1 ? first.changeId : null,
            items.length === 1 ? first.kind : 'digest',
            title,
            body,
            dedupeKey,
            now,
            items.length === 1 ? first.action : null,
          )
        if (inserted.changes) delivered += 1
        db.prepare(
          `UPDATE notification_queue SET deliveredAt=? WHERE id IN (${items.map(() => '?').join(',')})`,
        ).run(now, ...items.map((item) => item.id))
      }
      return delivered
    }).immediate()
  }

  function summary(now = Date.now()) {
    return db.transaction(() => {
      const rows = db
        .prepare(
          `SELECT id,delegation,changeId,kind,title,body,dedupeKey,created,action
           FROM notification_queue WHERE deliveredAt IS NULL ORDER BY created,rowid`,
        )
        .all() as {
        id: string
        delegation: string
        changeId: string | null
        kind: string
        title: string
        body: string
        dedupeKey: string
        created: number
        action: string | null
      }[]
      if (!rows.length) return 0
      const groups = new Map<string, typeof rows>()
      for (const row of rows) {
        const key = row.action
          ? `action:${row.id}`
          : `summary:${row.delegation}`
        const group = groups.get(key) ?? []
        group.push(row)
        groups.set(key, group)
      }
      let delivered = 0
      for (const items of groups.values()) {
        const first = items[0]!
        // 只有一条时原样送达，多条才合并成摘要
        const keepAction = items.length === 1
        const dedupeKey = 'summary:' + items.map((item) => item.id).sort().join(',')
        const title = keepAction
          ? first.title
          : `${items.length} 条待发送通知摘要`
        const body = keepAction
          ? first.body
          : items
              .map((item) => `${item.title}：${item.body}`)
              .join('\n')
        const inserted = db
          .prepare(
            `INSERT OR IGNORE INTO inbox_notifications
             (id,delegation,changeId,kind,title,body,dedupeKey,created,action)
             VALUES(?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            randomUUID(),
            first.delegation,
            keepAction ? first.changeId : null,
            keepAction ? first.kind : 'summary',
            title,
            body,
            dedupeKey,
            now,
            keepAction ? first.action : null,
          )
        if (inserted.changes) delivered += 1
        db.prepare(
          `UPDATE notification_queue SET deliveredAt=? WHERE id IN (${items.map(() => '?').join(',')})`,
        ).run(now, ...items.map((item) => item.id))
      }
      return delivered
    }).immediate()
  }

  function overview() {
    const items = db
      .prepare(
        `SELECT id,delegation,kind,title,body,changeId,action,created,readAt IS NOT NULL AS read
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
