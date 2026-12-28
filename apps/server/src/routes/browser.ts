import { emptyCommand, readJsonBody } from './json-body.js'
import { Hono } from 'hono'
import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { ServerType } from '@hono/node-server'
import WebSocket, { WebSocketServer } from 'ws'
import type { Account } from '../modules/account/index.js'
import {
  BrowserAddSiteInput,
  BrowserClientMessage,
  type BrowserServerMessage,
  BrowserHandoffInput,
  BrowserHandoffResult,
  BrowserOverview,
  BrowserSite,
  BrowserVerifySiteInput,
} from '@aide/contracts'
import {
  BrowserGuardError,
  type BrowserService,
} from '../modules/browser/index.js'

export function browserRoutes(browser: BrowserService) {
  const routes = new Hono()

  routes.get('/', async (c) => {
    const data =
      c.req.query('refresh') === '1'
        ? await browser.refreshSites()
        : browser.overview()
    return c.json(BrowserOverview.parse(data))
  })

  routes.get('/sites', async (c) => {
    const data =
      c.req.query('refresh') === '1'
        ? await browser.refreshSites()
        : browser.overview()
    return c.json(BrowserOverview.parse(data))
  })

  routes.post('/sites', async (c) => {
    const input = BrowserAddSiteInput.safeParse(await readJsonBody(c.req.raw))
    if (!input.success) return c.body(null, 400)
    try {
      const site = browser.addSite(input.data)
      return c.json(BrowserSite.parse(site), 201)
    } catch (error) {
      if (error instanceof BrowserGuardError) {
        return c.json({ error: error.message }, 422)
      }
      return c.body(null, 400)
    }
  })

  routes.post('/refresh', emptyCommand, async (c) => {
    const updated = await browser.refreshSites()
    return c.json(BrowserOverview.parse(updated))
  })

  routes.post('/handoff', async (c) => {
    const input = BrowserHandoffInput.safeParse(await readJsonBody(c.req.raw))
    if (!input.success) return c.body(null, 400)
    try {
      const result = await browser.handoff(input.data)
      return c.json(BrowserHandoffResult.parse(result))
    } catch (error) {
      if (error instanceof BrowserGuardError) {
        return c.json({ error: error.message }, 422)
      }
      return c.json(
        { error: error instanceof Error ? error.message : '无法打开受控浏览器分栏' },
        404,
      )
    }
  })

  routes.post('/verify-site', async (c) => {
    const input = BrowserVerifySiteInput.safeParse(await readJsonBody(c.req.raw))
    if (!input.success) return c.body(null, 400)
    const updated = await browser.verifySite(
      input.data.siteKey,
      Boolean(input.data.checkLive),
    )
    if (!updated) return c.body(null, 404)
    return c.json(BrowserSite.parse(updated))
  })

  routes.post('/sites/:key/clear', emptyCommand, async (c) => {
    const cleared = await browser.clearSiteCookies(c.req.param('key'))
    if (!cleared) return c.body(null, 404)
    return c.json(BrowserSite.parse(cleared))
  })

  routes.delete('/sites/:key', emptyCommand, (c) => {
    const ok = browser.removeSite(c.req.param('key'))
    return c.body(null, ok ? 204 : 404)
  })

  return routes
}

export function attachBrowserLiveWebSocket(server: ServerType, browser: BrowserService, account: Account) {
  const live = new WebSocketServer({ noServer: true, maxPayload: 8192, perMessageDeflate: false })
  const sessions = new Map<string, Set<() => void>>()
  const removeListener = account.onRevokeSession((digest) => {
    for (const revoke of sessions.get(digest) ?? []) revoke()
  })
  server.once('close', () => {
    removeListener()
    for (const connections of sessions.values()) for (const revoke of connections) revoke()
    live.close()
  })
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    function reject(status: string) {
      socket.end(`HTTP/1.1 ${status}\r\n\r\n`, () => socket.destroy())
    }
    const host = req.headers.host
    const { remoteAddress, localPort } = req.socket
    if (req.method !== 'GET' || req.url?.split('?')[0] !== '/api/private/browser/live') return reject('404 Not Found')
    if (
      !remoteAddress || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remoteAddress) ||
      !localPort || (host !== `127.0.0.1:${localPort}` && host !== `localhost:${localPort}`) ||
      req.headers.origin !== `http://${host}`
    ) return reject('403 Forbidden')
    const token = /(?:^|;\s*)aide=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1]
    if (!token || !account.valid(token)) return reject('401 Unauthorized')

    live.handleUpgrade(req, socket, head, (ws) => {
      const digest = account.digest(token)
      const connections = sessions.get(digest) ?? new Set<() => void>()
      sessions.set(digest, connections)
      function send(message: BrowserServerMessage) {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message))
      }
      const connection = browser.connectLive({
        connectionId: randomUUID(),
        get bufferedAmount() { return ws.bufferedAmount },
        send,
        close() {
          disconnect()
          ws.terminate()
        },
      })
      const timer = setInterval(() => {
        if (!account.valid(token)) revoke()
      }, 10_000)
      timer.unref()
      function disconnect() {
        clearInterval(timer)
        connection.disconnect()
        connections.delete(revoke)
        if (!connections.size && sessions.get(digest) === connections) sessions.delete(digest)
      }
      function revoke() {
        disconnect()
        ws.close(1008, 'Session logged out')
      }
      connections.add(revoke)
      ws.on('close', disconnect)
      ws.on('error', disconnect)
      let tail = Promise.resolve()
      ws.on('message', (raw, binary) => {
        let body: unknown
        if (!binary) {
          try { body = JSON.parse(raw.toString()) } catch {}
        }
        const parsed = BrowserClientMessage.safeParse(body)
        if (!parsed.success) {
          send({ type: 'error', message: '无效的浏览器操作' })
          return
        }
        tail = tail.then(() => connection.receive(parsed.data)).catch(() => {
          send({ type: 'error', message: '操作未完成，请检查页面和接管状态。' })
        })
      })
    })
  })
}
