import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { streamSSE } from 'hono/streaming'
import type { ProgressSnapshot } from '@aide/contracts'

export function progressRoutes(
  readProgress: () => ProgressSnapshot | number,
  valid: (token: string) => boolean,
) {
  return new Hono().get('/', (c) =>
    streamSSE(c, async (stream) => {
      const token = getCookie(c, 'aide') ?? ''
      let last: string | undefined
      let sent = 0
      while (!stream.aborted && valid(token)) {
        const current = JSON.stringify(readProgress())
        if (current !== last || Date.now() - sent >= 15000) {
          await stream.writeSSE({ data: current })
          last = current
          sent = Date.now()
        }
        await stream.sleep(300)
      }
    }),
  )
}
