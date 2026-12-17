import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { GrantInput, Search } from '@aide/contracts'
import type { ResourceService } from '../modules/resources/index.js'
export function resourceRoutes(service: ResourceService) {
  const api = new Hono()
  api.use('*', bodyLimit({ maxSize: 20971520 }))
  api.get('/:delegation', (c) =>
    c.json(service.list(c.req.param('delegation'))),
  )
  api.post('/', async (c) => {
    const data = GrantInput.safeParse(await c.req.json().catch(() => null))
    if (!data.success) return c.body(null, 400)
    try {
      return c.body(null, (await service.grant(data.data)) ? 204 : 422)
    } catch {
      return c.body(null, 422)
    }
  })
  api.post('/:id/search', async (c) => {
    const data = Search.safeParse(await c.req.json().catch(() => null))
    if (!data.success) return c.body(null, 400)
    try {
      const matches = service.search(c.req.param('id'), data.data)
      return matches ? c.json(matches) : c.body(null, 403)
    } catch {
      return c.body(null, 410)
    }
  })
  api.post('/:id/revoke', (c) =>
    c.body(null, service.revoke(c.req.param('id')) ? 204 : 404),
  )
  return api
}
