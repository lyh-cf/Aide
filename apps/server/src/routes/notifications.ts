import { emptyCommand, readJsonBody } from './json-body.js'
import { Hono } from 'hono'
import { MarkNotificationsRead, NotificationOverview, NotificationPreferencesPatch } from '@aide/contracts'
import type { NotificationService } from '../modules/notifications/index.js'

export function notificationRoutes(notifications: NotificationService) {
  const api = new Hono()
  api.get('/', (c) => c.json(NotificationOverview.parse(notifications.overview())))
  api.put('/preferences', async (c) => {
    const body = NotificationPreferencesPatch.safeParse(await readJsonBody(c.req.raw))
    if (!body.success) return c.body(null, 400)
    return c.body(null, notifications.configure(body.data) ? 204 : 422)
  })
  api.post('/dispatch', emptyCommand, (c) => c.json({ delivered: notifications.dispatch() }))
  api.post('/summary', emptyCommand, (c) => c.json({ delivered: notifications.summary() }))
  api.post('/read', async (c) => {
    const body = MarkNotificationsRead.safeParse(await readJsonBody(c.req.raw))
    if (!body.success) return c.body(null, 400)
    return c.json({ marked: notifications.markRead(Date.now(), body.data.ids) })
  })
  return api
}
