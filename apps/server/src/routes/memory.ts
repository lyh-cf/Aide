import { Hono } from 'hono'
import {
  DeleteMemoryScope,
  MemoryDeletionImpact,
  MemoryInput,
  MemoryScopeTarget,
  MemorySupersede,
} from '@aide/contracts'
import type { MemoryService } from '../modules/memory/index.js'

export function memoryRoutes(memory: MemoryService) {
  const api = new Hono()
  api.get('/', (c) =>
    c.json(
      memory.resolve({
        delegation: c.req.query('delegation') || undefined,
        exchange: c.req.query('exchange') || undefined,
        at: c.req.query('at') ? Number(c.req.query('at')) : undefined,
      }),
    ),
  )
  api.get('/all', (c) => c.json(memory.list()))
  api.get('/delete-impact', (c) => {
    const target = MemoryScopeTarget.safeParse({
      scope: c.req.query('scope'),
      scopeRef: c.req.query('scopeRef') || null,
    })
    if (!target.success) return c.body(null, 400)
    return c.json(MemoryDeletionImpact.parse(memory.impact(target.data)))
  })
  api.post('/delete', async (c) => {
    const body = DeleteMemoryScope.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.body(null, 400)
    return c.body(null, memory.remove(body.data, body.data.confirm))
  })
  api.post('/consider', async (c) => {
    const body = MemoryInput.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.body(null, 400)
    return c.json(memory.consider(body.data, { fresh: true }))
  })
  api.post('/:id/supersede', async (c) => {
    const body = MemorySupersede.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.body(null, 400)
    const item = memory.supersede(c.req.param('id'), body.data.text, body.data.quote)
    return item ? c.json(item) : c.body(null, 404)
  })
  api.post('/:id/review', (c) => {
    const item = memory.review(c.req.param('id'))
    return item ? c.json(item) : c.body(null, 404)
  })
  api.post('/:id/forget', (c) =>
    c.body(null, memory.forget(c.req.param('id')) ? 204 : 404),
  )
  api.post('/:id/restore', (c) => {
    const item = memory.restore(c.req.param('id'))
    return item ? c.json(item) : c.body(null, 409)
  })
  return api
}
