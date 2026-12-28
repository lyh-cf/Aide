import { readJsonBody } from './json-body.js'
import { Hono } from 'hono'
import { ConfigureSchedule } from '@aide/contracts'
import type { SchedulerService } from '../modules/scheduler/index.js'

export function scheduleRoutes(scheduler: SchedulerService) {
  const api = new Hono()
  api.put('/:delegation', async (c) => {
    const body = ConfigureSchedule.safeParse(await readJsonBody(c.req.raw))
    if (!body.success) return c.body(null, 400)
    return c.body(
      null,
      scheduler.configure(c.req.param('delegation'), body.data.plan) ? 204 : 422,
    )
  })
  return api
}
