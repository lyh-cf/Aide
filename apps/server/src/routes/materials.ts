import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { MaterialInput, MaterialModelAccess, MaterialReferenceInput, MaterialResolve } from '@aide/contracts'
import type { MaterialService } from '../modules/materials/index.js'

export function materialRoutes(materials: MaterialService) {
  const api = new Hono()
  // 正文达到长度上限且全部采用 JSON Unicode 转义时占 3 MiB，另留 1 MiB 容纳元数据和格式开销。
  api.use('*', bodyLimit({ maxSize: 4 * 1024 * 1024 }))
  api.get('/', (c) => c.json(materials.list()))
  api.post('/', async (c) => {
    const body = MaterialInput.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.body(null, 400)
    const id = materials.create(body.data)
    const versionId = materials.list().find((item) => item.id === id)?.current?.id ?? null
    return c.json({ id, versionId }, 201)
  })
  api.post('/:id/versions', async (c) => {
    const body = MaterialInput.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.body(null, 400)
    const id = materials.update(c.req.param('id'), body.data)
    return id ? c.json({ id }, 201) : c.body(null, 404)
  })
  api.post('/:id/model-access', async (c) => {
    const body = MaterialModelAccess.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.body(null, 400)
    const id = materials.setModelAccess(c.req.param('id'), body.data.allowModel)
    return id ? c.json({ id }, 201) : c.body(null, 409)
  })
  api.post('/versions/:id/revoke', (c) =>
    c.body(null, materials.revoke(c.req.param('id')) ? 204 : 404),
  )
  api.get('/references', (c) => c.json(materials.references()))
  api.post('/references', async (c) => {
    const body = MaterialReferenceInput.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.body(null, 400)
    const id = materials.addReference(body.data)
    return id ? c.json({ id }, 201) : c.body(null, 422)
  })
  api.post('/references/:id/resolve', async (c) => {
    const body = MaterialResolve.safeParse(await c.req.json().catch(() => null))
    if (!body.success) return c.body(null, 400)
    const result = materials.resolve(c.req.param('id'), body.data.run, {
      forModel: body.data.forModel,
    })
    return result ? c.json(result) : c.body(null, 409)
  })
  return api
}
