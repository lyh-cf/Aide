import { Hono } from 'hono'
import { ReportTrack, ReportTrackCreated, ReportTrackInput, TrackingContinueResult } from '@aide/contracts'
import type { TrackingService } from '../modules/tracking/index.js'

export function trackingRoutes(tracking: TrackingService) {
  const api = new Hono()
  api.post('/', async (c) => {
    const body = ReportTrackInput.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.body(null, 400)
    const created = tracking.configure(body.data)
    return created ? c.json(ReportTrackCreated.parse(created), 201) : c.body(null, 422)
  })
  api.get('/:delegation', (c) => {
    const track = tracking.list(c.req.param('delegation'))
    return track ? c.json(ReportTrack.parse(track)) : c.body(null, 404)
  })
  api.post('/continue/:notification', (c) => {
    const result = tracking.continueFromNotification(c.req.param('notification'))
    return result ? c.json(TrackingContinueResult.parse(result), 201) : c.body(null, 404)
  })
  return api
}
