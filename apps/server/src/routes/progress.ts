import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { streamSSE } from 'hono/streaming'

export function progressRoutes(
  version: () => number,
  valid: (token: string) => boolean,
) {
  return new Hono().get('/', (c) =>
    streamSSE(c, async (stream) => {
      const token = getCookie(c, 'aide') ?? ''
      let last = -1
      let sent = 0
      while (!stream.aborted && valid(token)) {
        const current = version()
        if (current !== last || Date.now() - sent >= 15000) {
          await stream.writeSSE({ data: String(current) })
          last = current
          sent = Date.now()
        }
        await stream.sleep(300)
      }
    }),
  )
}
