import type { BrowserContext, Page, Request, Route } from 'playwright-core'
import { resolvePublicProxyTarget, type ProxyLookup } from '../sandbox/index.js'
import { bounded, guardChildTargets, guardDeadline, type ChromiumChannel } from './chromium.js'

export class BrowserGuardError extends Error {}

type Navigation = { blocked?: BrowserGuardError; lastDenied?: BrowserGuardError }
const navigations = new WeakMap<Page, Navigation>()
// Only an explicit navigation started after installation, or a local bootstrap commit,
// can establish a protected first document. Fetch.enable completing is not evidence
// that Chromium intercepted a popup request already in flight.
const protectedDocuments = new WeakSet<Page>()

function recordDenial(navigation: Navigation, mainDocument: boolean, error: unknown) {
  const denial = error instanceof BrowserGuardError ? error : new BrowserGuardError('网页请求校验失败')
  navigation.lastDenied = denial
  if (mainDocument) navigation.blocked = denial
}

export function lastBlockedRequest(page: Page) {
  return navigations.get(page)?.lastDenied
}

// The session serializes actions. A late failure must never be attributed to the next action.
export async function guardedNavigation<T>(page: Page, action: () => Promise<T>, explicitOpen = false): Promise<T> {
  if (explicitOpen) protectedDocuments.add(page)
  const navigation: Navigation = {}
  navigations.set(page, navigation)
  try {
    const result = await action()
    // Click and key events can succeed even though the resulting navigation was denied.
    if (navigation.blocked) throw navigation.blocked
    return result
  } catch (error) {
    throw navigation.blocked ?? error
  }
}

export function isLoopbackHost(rawHost: string): boolean {
  const bare = rawHost
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .trim()
    .toLowerCase()
  if (bare === 'localhost' || bare === '::1') return true
  if (/^127(?:\.\d{1,3}){3}$/.test(bare)) return true
  return false
}

export function browserNetwork(allowLoopbackTest: boolean, lookup?: ProxyLookup, guardTimeoutMs?: number) {
  const guards = new WeakMap<Page, Promise<void>>()
  const pages = new Map<string, Page>()
  const resolving = new Map<string, Promise<unknown>>()

  async function validateTargetHostAndPort(bareHost: string, port: number): Promise<void> {
    if (!bareHost) {
      throw new BrowserGuardError('网页主机名无效')
    }
    if (isLoopbackHost(bareHost)) {
      if (!allowLoopbackTest) {
        throw new BrowserGuardError(`已拦截本机或回环地址访问（防 SSRF）：${bareHost}`)
      }
      return
    }
    try {
      // Share simultaneous lookups only. Never cache a previous positive DNS decision.
      const key = `${bareHost}:${port}`
      let pending = resolving.get(key)
      if (!pending) {
        let timer: NodeJS.Timeout
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error('目标主机解析超时')), 5000)
          timer.unref()
        })
        pending = Promise.race([resolvePublicProxyTarget(bareHost, port, lookup), timeout]).finally(() => {
          clearTimeout(timer)
          resolving.delete(key)
        })
        resolving.set(key, pending)
      }
      await pending
    } catch (error) {
      const msg = `已拦截受限或私网地址访问（防 SSRF）：${error instanceof Error ? error.message : bareHost}`
      throw new BrowserGuardError(msg)
    }
  }

  async function assertAllowedBrowserUrl(rawUrl: string): Promise<URL> {
    let parsed: URL
    try {
      parsed = new URL(rawUrl)
    } catch {
      throw new BrowserGuardError('网页地址格式无效')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new BrowserGuardError(`已拦截受限协议：${parsed.protocol}`)
    }
    if (parsed.username || parsed.password) {
      throw new BrowserGuardError('网页地址禁止携带账号或密码凭据')
    }
    const bareHost = parsed.hostname
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, '')
      .trim()
      .toLowerCase()
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80
    await validateTargetHostAndPort(bareHost, port)
    return parsed
  }

  async function assertAllowedWebSocketUrl(rawUrl: string): Promise<URL> {
    let parsed: URL
    try {
      parsed = new URL(rawUrl)
    } catch {
      throw new BrowserGuardError('WebSocket 地址格式无效')
    }
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      throw new BrowserGuardError(`已拦截受限 WebSocket 协议：${parsed.protocol}`)
    }
    if (parsed.username || parsed.password) {
      throw new BrowserGuardError('WebSocket 地址禁止携带账号或密码凭据')
    }
    const bareHost = parsed.hostname
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, '')
      .trim()
      .toLowerCase()
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'wss:' ? 443 : 80
    await validateTargetHostAndPort(bareHost, port)
    return parsed
  }

  function localResource(url: string, document: boolean) {
    return url === 'about:blank' || (!document && /^(data|blob):/.test(url))
  }

  async function checkRedirect(url: string, headers: { name: string; value: string }[]) {
    const locations = headers.filter(header => header.name.toLowerCase() === 'location')
    if (!locations.length) return
    const location = locations[0]!.value
    const prefix = '已拦截受限或私网地址重定向（防 SSRF）：'
    let target: URL
    try {
      if (locations.length !== 1 || !location.trim() || /[\r\n\0]/.test(location)) throw Error()
      target = new URL(location, url)
    } catch {
      throw new BrowserGuardError(prefix + 'Location 无效')
    }
    try {
      await assertAllowedBrowserUrl(target.href)
    } catch {
      // Never echo credentials, paths, query parameters or raw header text to the caller.
      throw new BrowserGuardError(prefix + (target.host || target.protocol))
    }
  }

  async function installFetch(cdp: ChromiumChannel, owner: () => Page | undefined, main: boolean, frameId?: string) {
    cdp.on('Fetch.requestPaused', async event => {
      const { requestId, responseStatusCode: status, request, resourceType } = event
      const document = !resourceType || resourceType === 'Document'
      const page = owner()
      const navigation = page && navigations.get(page)
      let allowed = false
      try {
        if (status === undefined) {
          if (!localResource(request.url, document)) await assertAllowedBrowserUrl(request.url)
        } else if (status >= 300 && status < 400) await checkRedirect(request.url, event.responseHeaders ?? [])
        allowed = true
      } catch (error) {
        const mainDocument = main && document && (!frameId || !event.frameId || frameId === event.frameId)
        if (navigation) recordDenial(navigation, mainDocument, error)
      } finally {
        // A closed target or an already-cancelled request can reject any of these commands.
        if (!allowed) await cdp.send('Fetch.failRequest', { requestId, errorReason: 'AccessDenied' }).catch(() => {})
        else if (status !== undefined) await cdp.send('Fetch.continueResponse', { requestId }).catch(() => {})
        else await cdp.send('Fetch.continueRequest', { requestId }).catch(() => {})
      }
    })
    await cdp.send('Fetch.enable', { patterns: [
      { urlPattern: '*', requestStage: 'Request' }, { urlPattern: '*', requestStage: 'Response' },
    ] })
  }

  function guardChild(cdp: ChromiumChannel, ownerId: string | undefined, main: boolean) {
    return installFetch(cdp, () => ownerId ? pages.get(ownerId) : undefined, main, ownerId)
  }

  async function attach(ctx: BrowserContext, wait: ReturnType<typeof guardDeadline>, page?: Page) {
    if (page) navigations.set(page, {})
    const opening = page ? ctx.newCDPSession?.(page) : ctx.browser?.()?.newBrowserCDPSession?.()
    if (!opening) return
    let id: string | undefined
    let release: (() => void) | undefined
    let disposed = false
    const cleanup = () => {
      disposed = true
      page?.off?.('close', cleanup)
      page?.off?.('crash', cleanup)
      if (id && pages.get(id) === page) pages.delete(id)
      release?.()
    }
    try {
      const cdp = await wait(opening)
      if (!cdp) return
      if (page) {
        id = (await wait(cdp.send('Page.getFrameTree')))?.frameTree?.frame?.id
        if (id) pages.set(id, page)
        page.once?.('close', cleanup)
        page.once?.('crash', cleanup)
        await wait(installFetch(cdp, () => page, true, id))
        if (disposed) throw Error('页面已关闭')
      }
      release = await guardChildTargets(cdp, guardChild, pages, wait, id)
      if (!page) ctx.once?.('close', cleanup)
      else if (disposed || page.isClosed()) cleanup()
    } catch (error) {
      cleanup()
      // The session itself may arrive after the deadline. Never wait for it during shutdown.
      void opening.then(cdp => cdp?.detach?.()).catch(() => {})
      throw error
    }
  }

  function guardPage(ctx: BrowserContext, page: Page, wait = guardDeadline(guardTimeoutMs)) {
    let ready = guards.get(page)
    if (!ready) {
      ready = attach(ctx, wait, page).catch(async () => {
        await bounded(page.close(), guardTimeoutMs).catch(() => {})
        throw new BrowserGuardError('无法启用网页网络防护，已停止加载页面。')
      })
      guards.set(page, ready)
    }
    return ready
  }

  function requestFrame(request: Request) {
    try {
      return request.frame?.()
    } catch { /* Playwright may not have reported the popup yet. */ }
  }

  // A popup can appear during DNS validation or only after its first response commits.
  // Recheck before subscribing, then commit locally without waiting for the page.
  async function openGuardedPopup(ctx: BrowserContext, route: Route, page?: Page) {
    const request = route.request()
    const opened = page ?? requestFrame(request)?.page() ?? ctx.waitForEvent('page', {
      timeout: 5000,
      predicate: page => requestFrame(request)?.page() === page,
    }).catch(() => undefined)
    await route.fulfill({
      status: 200, contentType: 'text/html', body: '',
      headers: { 'cache-control': 'no-store', 'content-security-policy': "sandbox; default-src 'none'" },
    })
    const popup = await opened
    if (!popup || popup.isClosed()) return
    await guardPage(ctx, popup)
    if (popup.url().split('#')[0] !== request.url())
      await popup.waitForURL(url => url.href.split('#')[0] === request.url(), { waitUntil: 'commit', timeout: 5000 })
    if (popup.isClosed() || popup.url().split('#')[0] !== request.url()) return
    await guardedNavigation(popup, () => popup.reload({ waitUntil: 'commit' }), true).catch(async error => {
      if (error instanceof BrowserGuardError) await popup.close().catch(() => {})
    })
  }

  async function installNetworkGuards(ctx: BrowserContext) {
    const wait = guardDeadline(guardTimeoutMs)
    ctx.on?.('page', page => { void guardPage(ctx, page).catch(() => {}) })
    await wait(ctx.route(
      () => true,
      async (route) => {
        const req = route.request()
        const url = req.url()
        const document = req.resourceType() === 'document'
        if (localResource(url, document)) return route.continue().catch(() => {})
        const frame = requestFrame(req)
        const page = frame?.page()
        const mainDocument = document && (!page || frame === page.mainFrame())
        const navigation = page && navigations.get(page)
        const early = typeof ctx.newCDPSession === 'function' && typeof req.frame === 'function'
          && (!page || !protectedDocuments.has(page))
        try {
          await assertAllowedBrowserUrl(url)
          if (early) {
            if (!mainDocument || !req.isNavigationRequest()) throw new BrowserGuardError('页面网络防护尚未就绪，已拦截请求。')
            await openGuardedPopup(ctx, route, page)
            return
          }
          await route.continue().catch(() => {})
        } catch (error) {
          if (navigation) recordDenial(navigation, mainDocument, error)
          await route.abort('accessdenied').catch(() => {})
        }
      },
    ))
    await wait(ctx.routeWebSocket(
      () => true,
      async (ws) => {
        try {
          await assertAllowedWebSocketUrl(ws.url())
          ws.connectToServer()
        } catch {
          await ws.close({ code: 1008, reason: 'Blocked by Aide SSRF guard' }).catch(() => {})
        }
      },
    ))
    await attach(ctx, wait)
    await Promise.all((ctx.pages?.() ?? []).map(page => guardPage(ctx, page, wait)))
  }

  return { assertAllowedBrowserUrl, assertAllowedWebSocketUrl, installNetworkGuards, guardPage }
}
