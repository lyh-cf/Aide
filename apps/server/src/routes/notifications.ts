import { Hono } from 'hono'
import { MarkNotificationsRead, NotificationOverview, NotificationPreferences } from '@aide/contracts'
import type { NotificationService } from '../modules/notifications/index.js'

export function notificationRoutes(notifications: NotificationService) {
  const api = new Hono()
  api.get('/', (c) => c.json(NotificationOverview.parse(notifications.overview())))
  api.put('/preferences', async (c) => {
    const body = NotificationPreferences.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.body(null, 400)
    return c.body(null, notifications.configure(body.data) ? 204 : 422)
  })
  api.post('/dispatch', (c) => c.json({ delivered: notifications.dispatch() }))
  api.post('/summary', (c) => c.json({ delivered: notifications.summary() }))
  api.post('/read', async (c) => {
    const body = MarkNotificationsRead.safeParse(await c.req.json().catch(() => ({})))
    if (!body.success) return c.body(null, 400)
    return c.json({ marked: notifications.markRead(Date.now(), body.data.ids) })
  })
  return api
}
