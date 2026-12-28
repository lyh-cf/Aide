import type { MiddlewareHandler } from 'hono'
import { HTTPException } from 'hono/http-exception'

const COMMAND_BYTES = 256 * 1024

async function readObject(request: Request, limit: number, optional: boolean): Promise<Record<string, unknown>> {
  const length = request.headers.get('content-length')
  if (length !== null && !/^\d+$/.test(length)) throw new HTTPException(400)
  if (Number(length) > limit) throw new HTTPException(413)

  let bytes = Buffer.alloc(0)
  let size = 0
  try {
    const reader = request.body?.getReader()
    if (reader) {
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          const end = size + value.byteLength
          if (end > limit) {
            void reader.cancel().catch(() => {})
            throw new HTTPException(413)
          }
          // Keep a bounded buffer even if a sender delivers one byte at a time.
          if (end > bytes.length) {
            const grown = Buffer.allocUnsafe(Math.min(limit, Math.max(4096, end, bytes.length * 2)))
            bytes.copy(grown, 0, 0, size)
            bytes = grown
          }
          bytes.set(value, size)
          size = end
        }
      } finally {
        reader.releaseLock()
      }
    }
    if (length !== null && size !== Number(length)) throw new HTTPException(400)
    if (optional && !size) return {}
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size))
    const value: unknown = JSON.parse(text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HTTPException(400)
    return value as Record<string, unknown>
  } catch (error) {
    if (error instanceof HTTPException) throw error
    throw new HTTPException(400)
  }
}

export function readJsonBody(request: Request, limit = COMMAND_BYTES) {
  return readObject(request, limit, false)
}

// Commands without arguments accept either an empty body or an explicit empty object.
export const emptyCommand: MiddlewareHandler = async (c, next) => {
  const body = await readObject(c.req.raw, COMMAND_BYTES, true)
  if (Object.keys(body).length) return c.body(null, 400)
  await next()
}
