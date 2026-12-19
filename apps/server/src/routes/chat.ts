import { getCookie } from 'hono/cookie'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import {
  Ask, MemoryTurnTimes, RateDelivery, SuggestionAction, TimelineMatches, TimelinePage, TimelineQuery, TimelineSearch,
} from '@aide/contracts'
import type { Chat } from '../modules/chat/index.js'

export function chatRoutes(chat: Chat, valid: (token: string) => boolean) {
  const routes = new Hono()
  routes.get('/', (c) => c.json(chat.timeline()))
  routes.get('/page', (c) => {
    const query = TimelineQuery.safeParse(c.req.query())
    if (!query.success) return c.body(null, 400)
    const page = chat.page(query.data)
    return page ? c.json(TimelinePage.parse(page)) : c.body(null, 404)
  })
  routes.post('/search', async (c) => {
    const input = TimelineSearch.safeParse(await c.req.json().catch(() => null))
    if (!input.success) return c.body(null, 400)
    return c.json(TimelineMatches.parse(chat.searchTimeline(input.data)))
  })
  routes.get('/memory-times', (c) => c.json(MemoryTurnTimes.parse(chat.memoryTurnTimes())))
  routes.post('/', async (c) => {
    const input = Ask.safeParse(await c.req.json().catch(() => null))
    if (!input.success) return c.body(null, 400)
    return c.body(null, chat.ask(input.data))
  })
  routes.post('/:id/retry', (c) => c.body(null, chat.retry(c.req.param('id'))))
  routes.post('/:id/stop', (c) => c.body(null, chat.stop(c.req.param('id'))))
  routes.post('/:id/suggestions/:index', async (c) => {
    const input = SuggestionAction.safeParse(await c.req.json().catch(() => null))
    const index = Number(c.req.param('index'))
    if (!input.success || !Number.isInteger(index) || index < 0) return c.body(null, 400)
    const result = chat.resolveSuggestion(c.req.param('id'), index, input.data.action, input.data.text)
    if (!result) return c.body(null, 409)
    return c.json(result, result.status === 'stored' || result.status === 'dismissed' ? 200 : 422)
  })
  routes.post('/:id/feedback', async (c) => {
    const input = RateDelivery.safeParse(await c.req.json().catch(() => null))
    if (!input.success) return c.body(null, 400)
    const { rating, note } = input.data
    return c.body(null, chat.rateDelivery(c.req.param('id'), rating ? { rating, note } : null))
  })
  routes.get('/:id/events', (c) =>
    streamSSE(c, async (stream) => {
      let last = ''
      const token = getCookie(c, 'aide') ?? ''
      while (!stream.aborted && valid(token)) {
        const turn = chat.get(c.req.param('id'))
        if (!turn) break
        const current = JSON.stringify(turn)
        if (current !== last) await stream.writeSSE({ data: current })
        last = current
        if (turn.state !== 'writing') break
        await stream.sleep(100)
      }
    }),
  )
  return routes
}
