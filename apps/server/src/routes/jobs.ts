import { Hono } from 'hono'
import { JobFeedbackInput, JobMatches, JobProfile, JobProfileInput } from '@aide/contracts'
import type { JobService } from '../modules/jobs/index.js'

export function jobRoutes(jobs: JobService) {
  const api = new Hono()
  api.get('/:delegation', (c) =>
    c.json(JobMatches.parse(jobs.list(c.req.param('delegation'), c.req.query('all') === '1'))),
  )
  api.get('/:delegation/profile', (c) => {
    const view = jobs.profileView(c.req.param('delegation'))
    return view ? c.json(JobProfile.parse(view)) : c.body(null, 404)
  })
  api.post('/profile', async (c) => {
    const body = JobProfileInput.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.body(null, 400)
    return c.body(null, jobs.configure(body.data) ? 204 : 422)
  })
  api.post('/:delegation/rematch', (c) => c.json(jobs.evaluate(c.req.param('delegation'))))
  api.post('/feedback', async (c) => {
    const body = JobFeedbackInput.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.body(null, 400)
    return c.body(null, jobs.reject(body.data) ? 204 : 404)
  })
  return api
}
