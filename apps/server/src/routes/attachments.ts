import { stream } from 'hono/streaming'
import type { HttpBindings } from '@hono/node-server'
import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { AttachmentInput, ImageText, inferAttachmentType } from '@aide/contracts'
import type { AttachmentService } from '../modules/attachments/index.js'

export function attachmentRoutes(store: AttachmentService, valid: (token: string) => boolean) {
  const api = new Hono<{ Bindings: HttpBindings }>()
  api.get('/', (c) => c.json(store.list()))
  api.post('/', async (c) => {
    let name: string
    try {
      name = decodeURIComponent(c.req.header('x-aide-filename') ?? '')
    } catch {
      return c.body(null, 400)
    }
    const resolvedType = inferAttachmentType(name, c.req.header('content-type'))
    const input = AttachmentInput.safeParse({
      name,
      type: resolvedType ?? c.req.header('content-type'),
      bytes: Number(c.req.header('content-length')),
    })
    if (!input.success) return c.body(null, 400)
    const token = getCookie(c, 'aide') ?? ''
    const stream = c.env.incoming.iterator({ destroyOnReturn: false })
    const result = await store.save(input.data, stream, () => valid(token))
    if (result === 'expired') return c.body(null, 401)
    if (result === 'size') return c.body(null, 400)
    if (result === 'full') return c.body(null, 413)
    if (result === 'busy') return c.body(null, 409)
    if (result === 'unavailable') return c.body(null, 503)
    return c.json(result, 201)
  })
  for (const kind of ['image', 'video'] as const) {
    api.get(`/:id/${kind}-header`, async (c) => {
      const header = await store[`${kind}Header`](c.req.param('id'))
      if (!valid(getCookie(c, 'aide') ?? '')) return c.body(null, 401)
      if (!header) return c.body(null, 404)
      if (header === 'unknown') return c.body(null, 422)
      return c.json(header)
    })
  }
  api.get('/:id/thumbnail', async (c) => {
    const picture = await store.picture(c.req.param('id'), 'thumbnail', c.req.raw.signal)
    if (!valid(getCookie(c, 'aide') ?? '')) return c.body(null, 401)
    if (typeof picture === 'string' || picture.mode !== 'vision') return c.body(null, 404)
    c.header('Content-Type', picture.mimeType ?? 'image/jpeg')
    c.header('X-Content-Type-Options', 'nosniff')
    return c.body(new Uint8Array(Buffer.from(picture.jpeg, 'base64')))
  })
  api.post('/:id/text', async (c) => {
    const picture = await store.picture(c.req.param('id'), 'text', c.req.raw.signal)
    if (!valid(getCookie(c, 'aide') ?? '')) return c.body(null, 401)
    if (typeof picture === 'string') return c.json({ message: picture }, 422)
    return c.json(ImageText.parse(picture))
  })
  api.get('/:id', async (c) => {
    const item = await store.download(c.req.param('id'))
    if (!item) return c.body(null, 404)
    if (!valid(getCookie(c, 'aide') ?? '')) {
      item.stream.destroy()
      return c.body(null, 401)
    }
    const extFromName = /\.([a-zA-Z0-9]{1,10})$/.exec(item.file.name)?.[1]?.toLowerCase()
    const extension = extFromName || item.file.type.split('/')[1]?.replace(/[^a-z0-9]+/gi, '') || 'bin'
    const safeImage =
      item.file.type === 'image/png' ||
      item.file.type === 'image/jpeg' ||
      item.file.type === 'image/webp'
    c.header('Content-Disposition', `attachment; filename="aide-${item.file.id}.${extension}"`)
    c.header('Content-Type', safeImage ? item.file.type : 'application/octet-stream')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Content-Length', String(item.file.bytes))
    return stream(c, async (output) => {
      for await (const chunk of item.stream) {
        if (output.aborted) break
        await output.write(chunk)
      }
    })
  })
  api.post('/:id/delete', (c) => c.body(null, store.remove(c.req.param('id')) ? 204 : 404))
  return api
}
