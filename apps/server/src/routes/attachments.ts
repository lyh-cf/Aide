import { emptyCommand, readJsonBody } from './json-body.js'
import { isMarkedAsUntransferable } from 'node:worker_threads'
import { stream } from 'hono/streaming'
import type { HttpBindings } from '@hono/node-server'
import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { MAX_LIBRARY_NOTE_CHARS, AttachmentInput, ImageText, LibraryNoteInput, LibraryPatchInput, inferAttachmentType } from '@aide/contracts'
import type { AttachmentService } from '../modules/attachments/index.js'

// This route is the sole consumer of the HTTP body. The store finishes hashing
// and writing before requesting the next block. Never detach a slab or a slice.
async function* uploadBody(incoming: HttpBindings['incoming']) {
  const body: AsyncIterable<Buffer> = incoming.iterator({ destroyOnReturn: false })
  for await (const chunk of body) {
    try {
      yield chunk
    } finally {
      const { buffer, byteOffset, byteLength } = chunk
      if (buffer instanceof ArrayBuffer && byteOffset === 0 && byteLength === buffer.byteLength &&
          !isMarkedAsUntransferable(buffer) && 'transfer' in buffer && typeof buffer.transfer === 'function')
        buffer.transfer(0)
    }
  }
}

function byteRanges(header: string, size: number) {
  if (!/^bytes=/i.test(header)) return []
  const spans = header.slice(6).split(',')
  if (spans.length > 16) return []
  const ranges: { start: number; end: number }[] = []
  for (const span of spans) {
    const match = /^(\d*)-(\d*)$/.exec(span.trim())
    if (!match || (!match[1] && !match[2])) return []
    const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
    const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
    if (start <= end && start < size) ranges.push({ start, end })
  }
  return ranges
}

export function attachmentRoutes(store: AttachmentService, valid: (token: string) => boolean) {
  const api = new Hono<{ Bindings: HttpBindings }>()
  api.get('/', (c) => c.json(c.req.query('library') === '1' ? store.listLibrary() : store.list()))
  api.post('/note', async (c) => {
    // A JSON escape can occupy six bytes per UTF-16 code unit, plus title, note and object syntax.
    const input = LibraryNoteInput.safeParse(await readJsonBody(c.req.raw, 6 * MAX_LIBRARY_NOTE_CHARS + 4096))
    if (!input.success) return c.body(null, 400)
    const token = getCookie(c, 'aide') ?? ''
    const result = await store.createNote(input.data, () => valid(token))
    if (result === 'expired') return c.body(null, 401)
    if (result === 'size') return c.body(null, 400)
    if (result === 'full') return c.body(null, 413)
    return c.json(result, 201)
  })
  api.patch('/:id', async (c) => {
    const input = LibraryPatchInput.safeParse(await readJsonBody(c.req.raw))
    if (!input.success) return c.body(null, 400)
    const file = store.updateLibraryMeta(c.req.param('id'), input.data, { publicOnly: true })
    if (file === 'full') return c.body(null, 413)
    return file ? c.json(file) : c.body(null, 404)
  })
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
    const result = await store.save(input.data, uploadBody(c.env.incoming), () => valid(token), {
      inLibrary: c.req.query('library') === '1',
    })
    if (result === 'expired') return c.body(null, 401)
    if (result === 'size') return c.body(null, 400)
    if (result === 'full') return c.body(null, 413)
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
    return c.body(Buffer.from(picture.jpeg, 'base64'))
  })
  api.post('/:id/text', emptyCommand, async (c) => {
    const picture = await store.picture(c.req.param('id'), 'text', c.req.raw.signal)
    if (!valid(getCookie(c, 'aide') ?? '')) return c.body(null, 401)
    if (typeof picture === 'string') return c.json({ message: picture }, 422)
    return c.json(ImageText.parse(picture))
  })
  api.get('/:id', async (c) => {
    if (!valid(getCookie(c, 'aide') ?? '')) return c.body(null, 401)
    const id = c.req.param('id')
    const file = store.find(id)
    if (!file) return c.body(null, 404)
    c.header('Accept-Ranges', 'bytes')
    const etag = `"${file.digest}"`
    c.header('ETag', etag)
    const ifRange = c.req.header('If-Range')
    const header = ifRange && ifRange !== etag ? undefined : c.req.header('Range')
    const ranges = header === undefined ? [{ start: 0, end: file.bytes - 1 }] : byteRanges(header, file.bytes)
    if (!ranges.length) {
      c.header('Content-Range', `bytes */${file.bytes}`)
      return c.body(null, 416)
    }
    const first = await store.download(id, ranges[0])
    if (!first) return c.body(null, 404)
    const extFromName = /\.([a-zA-Z0-9]{1,10})$/.exec(file.name)?.[1]?.toLowerCase()
    const extension = extFromName || file.type.split('/')[1]?.replace(/[^a-z0-9]+/gi, '') || 'bin'
    const safeImage = ['image/png', 'image/jpeg', 'image/webp'].includes(file.type)
    const playable = /^(video|audio)\//.test(file.type)
    const mime = safeImage || playable ? file.type : 'application/octet-stream'
    const disposition = playable && c.req.query('download') !== '1' ? 'inline' : 'attachment'
    c.header('Content-Disposition', `${disposition}; filename="aide-${file.id}.${extension}"`)
    c.header('X-Content-Type-Options', 'nosniff')
    if (header !== undefined) c.status(206)
    const boundary = ranges.length > 1 ? crypto.randomUUID() : null
    if (boundary) {
      c.header('Content-Type', `multipart/byteranges; boundary=${boundary}`)
    } else {
      const { start, end } = ranges[0]!
      c.header('Content-Type', mime)
      if (header !== undefined) c.header('Content-Range', `bytes ${start}-${end}/${file.bytes}`)
      c.header('Content-Length', String(end - start + 1))
    }
    if (c.req.method === 'HEAD') {
      first.stream.destroy()
      return c.body(null)
    }
    return stream(c, async (output) => {
      let current = first.stream
      output.onAbort(() => {
        current.destroy()
      })
      try {
        for (const [i, range] of ranges.entries()) {
          if (output.aborted) return
          if (i > 0) {
            const next = await store.download(id, range)
            if (!next) return
            current = next.stream
          }
          if (boundary)
            await output.write(
              `--${boundary}\r\nContent-Type: ${mime}\r\nContent-Range: bytes ${range.start}-${range.end}/${file.bytes}\r\n\r\n`,
            )
          for await (const chunk of current) {
            if (output.aborted) return
            await output.write(chunk)
          }
          if (boundary) await output.write('\r\n')
        }
        if (boundary) await output.write(`--${boundary}--\r\n`)
      } finally {
        current.destroy()
      }
    })
  })
  api.post('/:id/delete', emptyCommand, (c) => {
    const result = store.remove(c.req.param('id'))
    return c.body(null, result === 'in-use' ? 409 : result ? 204 : 404)
  })
  return api
}
