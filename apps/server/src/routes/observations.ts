import { Hono } from 'hono'
import { ObservationOverview, ObservationSourceInput } from '@aide/contracts'
import type { ObservationService } from '../modules/observations/index.js'

export function observationRoutes(
  observations: ObservationService,
  afterCheck?: (delegation: string) => void | Promise<void>,
) {
  const api = new Hono()
  api.post('/', async (c) => {
    const body = ObservationSourceInput.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.body(null, 400)
    const id = observations.configure(body.data)
    return id ? c.json({ id }, 201) : c.body(null, 422)
  })
  api.get('/:delegation', (c) =>
    c.json(ObservationOverview.parse(observations.overview(c.req.param('delegation')))),
  )
  api.post('/:delegation/check', async (c) => {
    await observations.checkDelegation(c.req.param('delegation'))
    await afterCheck?.(c.req.param('delegation'))
    return c.json(ObservationOverview.parse(observations.overview(c.req.param('delegation'))))
  })
  return api
}
