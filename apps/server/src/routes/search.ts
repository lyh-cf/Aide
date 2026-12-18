import { Hono } from 'hono'
import { SearchConfig, SearchInfo } from '@aide/contracts'
import type { SearchService } from '../modules/search/index.js'

export function searchRoutes(search: SearchService) {
  const routes = new Hono()
  routes.get('/', (c) => c.json(SearchInfo.parse(search.info())))
  routes.post('/', async (c) => {
    const input = SearchConfig.safeParse(await c.req.json().catch(() => null))
    if (!input.success) return c.body(null, 400)
    return c.body(null, await search.configure(input.data))
  })
  routes.delete('/', (c) => {
    search.remove()
    return c.body(null, 204)
  })
  return routes
}
