import { Hono } from 'hono'
import {
  HistoryAsk,
  HistoryDecisionInput,
  HistoryRebuild,
  HistoryReferences,
  HistoryResult,
} from '@aide/contracts'
import type { HistoryService } from '../modules/history/index.js'

export function historyRoutes(history: HistoryService) {
  const api = new Hono()
  api.get('/references', (c) =>
    c.json(HistoryReferences.parse(history.references())),
  )
  api.post('/ask', async (c) => {
    const body = HistoryAsk.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.body(null, 400)
    return c.json(HistoryResult.parse(history.ask(body.data)))
  })
  api.post('/rebuild', (c) =>
    c.json(HistoryRebuild.parse(history.rebuild())),
  )
  api.post('/decisions', async (c) => {
    const body = HistoryDecisionInput.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.body(null, 400)
    return c.body(null, history.recordDecision(body.data) ? 204 : 404)
  })
  return api
}
