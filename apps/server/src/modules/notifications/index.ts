import type Database from 'better-sqlite3'
import { NotificationOverview, NotificationPreferences } from '@aide/contracts'
import { dispatchWeb, enqueueWeb, preferencesFor, reschedulePending } from '../outbox/index.js'
export { nextAllowedDeliveryAt } from '../outbox/index.js'

export function openNotifications(db: Database.Database) {
  const preferences = () => preferencesFor(db)
  function configure(input: Partial<typeof NotificationPreferences._input>) {
    const value = NotificationPreferences.parse({ ...preferences(), ...input })
    try {
      new Intl.DateTimeFormat('en-GB', { timeZone: value.timezone })
    } catch {
      return false
    }
    return db.transaction(() => {
      const ok = db.prepare(`UPDATE notification_preferences SET timezone=?,dndStart=?,dndEnd=?,digestMinutes=?,quietThreshold=?
        WHERE id=1`).run(value.timezone, value.dndStart, value.dndEnd, value.digestMinutes, value.quietThreshold).changes === 1
      if (ok) {
        const now = Date.now()
        reschedulePending(db, true, value, now)
        reschedulePending(db, false, value, now)
      }
      return ok
    }).immediate()
  }

  const enqueue = (input: Parameters<typeof enqueueWeb>[1], at?: number) => enqueueWeb(db, input, at)
  const dispatch = (now = Date.now()) => dispatchWeb(db, now)
  const summary = (now = Date.now()) => dispatchWeb(db, now, true)

  function overview() {
    const items = db
      .prepare(
        `SELECT id,delegation,timer_id AS timerId,topic,kind,title,body,action,created,readAt IS NOT NULL AS read
         FROM inbox_notifications ORDER BY created DESC, rowid DESC LIMIT 100`,
      )
      .all()
    const pending = Number(
      db
        .prepare("SELECT COUNT(*) FROM outbox WHERE surface='web' AND state IN ('pending','retry')")
        .pluck()
        .get(),
    )
    const unread = Number(
      db.prepare('SELECT COUNT(*) FROM inbox_notifications WHERE readAt IS NULL').pluck().get(),
    )
    const nextAt = db
      .prepare("SELECT MIN(deliver_at) FROM outbox WHERE surface='web' AND state IN ('pending','retry')")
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
