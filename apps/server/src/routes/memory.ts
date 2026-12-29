import { emptyCommand, readJsonBody } from './json-body.js'
import { Hono } from 'hono'
import {
  DeleteMemoryScope,
  MemoryDeletionImpact,
  MemoryInlineUpdate,
  MemoryInput,
  MemoryPromoteInput,
  MemoryScopeTarget,
  MemorySupersede,
} from '@aide/contracts'
import type { MemoryService } from '../modules/memory/index.js'

export function memoryRoutes(memory: MemoryService, options: Omit<Parameters<MemoryService['runDream']>[0], 'trigger'> = {}) {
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
  api.get('/dream', c => c.json(memory.dreamSummary()))
  api.post('/dream', emptyCommand, async c => {
    await memory.runDream({ ...options, trigger: 'manual' })
    return c.json(memory.dreamSummary())
  })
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
    const body = DeleteMemoryScope.safeParse(await readJsonBody(c.req.raw))
    if (!body.success) return c.body(null, 400)
    return c.body(null, memory.remove(body.data, body.data.confirm))
  })
  api.post('/consider', async (c) => {
    const body = MemoryInput.safeParse(await readJsonBody(c.req.raw))
    if (!body.success) return c.body(null, 400)
    await memory.prepareTextEmbedding(body.data.text, body.data.triggers)
    return c.json(memory.consider(body.data, { fresh: true, origin: 'owner' }))
  })
  api.patch('/:id', async (c) => {
    const body = MemoryInlineUpdate.safeParse(await readJsonBody(c.req.raw))
    if (!body.success) return c.body(null, 400)
    await memory.prepareTextEmbedding(body.data.text, body.data.triggers)
    const item = memory.updateInline(c.req.param('id'), body.data)
    return item ? c.json(item) : c.body(null, 404)
  })
  api.post('/:id/promote', async (c) => {
    const body = MemoryPromoteInput.safeParse(await readJsonBody(c.req.raw))
    if (!body.success) return c.body(null, 400)
    if (body.data.text) {
      await memory.prepareTextEmbedding(body.data.text)
    }
    const item = memory.promote(c.req.param('id'), body.data)
    return item ? c.json(item) : c.body(null, 404)
  })
  api.post('/:id/supersede', async (c) => {
    const body = MemorySupersede.safeParse(await readJsonBody(c.req.raw))
    if (!body.success) return c.body(null, 400)
    await memory.prepareTextEmbedding(body.data.text, body.data.triggers)
    const item = memory.supersede(c.req.param('id'), body.data.text, body.data.quote, {
      topicKey: body.data.topicKey,
      category: body.data.category,
      triggers: body.data.triggers,
    })
    return item ? c.json(item) : c.body(null, 404)
  })
  api.post('/:id/forget', emptyCommand, (c) =>
    c.body(null, memory.forget(c.req.param('id')) ? 204 : 404),
  )
  api.post('/:id/delete', emptyCommand, (c) =>
    c.body(null, memory.removeOne(c.req.param('id')) ? 204 : 404),
  )
  api.post('/:id/restore', emptyCommand, (c) => {
    const item = memory.restore(c.req.param('id'))
    return item ? c.json(item) : c.body(null, 409)
  })
  return api
}
