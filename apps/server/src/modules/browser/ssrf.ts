import type { BrowserContext } from 'playwright-core'
import { resolvePublicProxyTarget, type ProxyLookup } from '../sandbox/index.js'

export class BrowserGuardError extends Error {}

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

export function browserNetwork(allowLoopbackTest: boolean, lookup?: ProxyLookup) {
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
      await resolvePublicProxyTarget(bareHost, port, lookup)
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

  async function installNetworkGuards(ctx: BrowserContext) {
    await ctx.route(
      () => true,
      async (route) => {
        const req = route.request()
        const url = req.url()
        const resourceType = req.resourceType()
        if (resourceType !== 'document' && (url.startsWith('data:') || url.startsWith('blob:'))) {
          await route.continue().catch(() => {})
          return
        }
        if (url === 'about:blank') {
          await route.continue().catch(() => {})
          return
        }
        try {
          await assertAllowedBrowserUrl(url)
          await route.continue().catch(() => {})
        } catch {
          await route.abort('accessdenied').catch(() => {})
        }
      },
    )
    await ctx.routeWebSocket(
      () => true,
      async (ws) => {
        try {
          await assertAllowedWebSocketUrl(ws.url())
          ws.connectToServer()
        } catch {
          await ws.close({ code: 1008, reason: 'Blocked by Aide SSRF guard' }).catch(() => {})
        }
      },
    )
  }

  return { assertAllowedBrowserUrl, assertAllowedWebSocketUrl, installNetworkGuards }
}
