import type Database from 'better-sqlite3'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readlinkSync, rmSync } from 'node:fs'
import { isIP } from 'node:net'
import { join } from 'node:path'
import {
  chromium,
  type BrowserContext,
  type Cookie,
  type Locator,
  type Page,
} from 'playwright-core'
import {
  BrowserOverview,
  BrowserSite,
  BrowserSiteStatus,
  type BrowserAddSiteInput,
  type BrowserHandoffInput,
  type BrowserHandoffResult,
} from '@aide/contracts'
import {
  resolvePublicProxyTarget,
  type ProxyLookup,
} from '../sandbox/index.js'
import {
  detectIrreversibleAction,
  extractPageSnapshot,
  wrapUntrustedWebContent,
  type SnapshotRefEntry,
} from './snapshot.js'

export {
  detectIrreversibleAction,
  detectPageGate,
  extractPageSnapshot,
  formatSemanticSnapshot,
  wrapUntrustedWebContent,
  type ExtractedPageSnapshot,
  type PageGateDetection,
  type SnapshotRefEntry,
  type SnapshotRefRole,
} from './snapshot.js'

export const DEFAULT_BROWSER_IDLE_MS = 5 * 60 * 1000
export const DEFAULT_BROWSER_MAX_CONCURRENT = 2
export const DEFAULT_BROWSER_OP_TIMEOUT_MS = 25_000
const MAX_CACHED_TABS = 6

export class BrowserGuardError extends Error {}

export type BrowserActionName = 'open' | 'snapshot' | 'click' | 'type' | 'scroll' | 'screenshot'

export type BrowserActionInput = {
  action: BrowserActionName
  url?: string
  ref?: string
  text?: string
  pressEnter?: boolean
  direction?: 'down' | 'up'
  sessionKey?: string
  unattended?: boolean
}

export type BrowserActionResult = {
  text: string
  image?: {
    data: string
    mimeType: 'image/jpeg'
  }
  gated?: {
    site: BrowserSite
    kind: 'needs_login' | 'verification_required'
    mode: 'desktop_handoff' | 'remote_fallback'
  }
  blockedIrreversible?: boolean
}

export type HandoffSessionHandle = {
  close: () => Promise<void>
}

export type BrowserPoolOptions = {
  idleMs?: number
  maxConcurrent?: number
  operationTimeoutMs?: number
  closeTimeoutMs?: number
  allowLoopbackTest?: boolean
  lookup?: ProxyLookup
  handoffMode?: 'headed' | 'mock'
  handoffLauncher?: (input: {
    site: BrowserSite
    profileDir: string
  }) => Promise<HandoffSessionHandle>
}

type TabState = {
  page: Page
  refs: Map<string, SnapshotRefEntry>
  lastUsedAt: number
}

type BrowserSiteRow = {
  siteKey: string
  label: string
  domain: string
  url: string
  preset: number
  status: BrowserSiteStatus
  pendingReminder: number
  pendingReason: string | null
  cookieCount: number
  lastCheckedAt: number | null
  updatedAt: number
}

const PRESET_ALIAS_DOMAINS: Record<string, string> = {
  'xhslink.com': 'xiaohongshu',
  'b23.tv': 'bilibili',
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function isLoopbackHost(rawHost: string): boolean {
  const bare = rawHost.replace(/^\[|\]$/g, '').replace(/\.$/, '').trim().toLowerCase()
  if (bare === 'localhost' || bare === '::1') return true
  if (/^127(?:\.\d{1,3}){3}$/.test(bare)) return true
  return false
}

function extractRootDomain(hostname: string): string {
  const bare = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').trim().toLowerCase()
  if (!bare || isIP(bare) || bare === 'localhost') return bare
  const parts = bare.split('.').filter(Boolean)
  if (parts.length <= 2) return bare
  const twoPartSuffixes = new Set(['com.cn', 'net.cn', 'org.cn', 'gov.cn', 'co.uk', 'co.jp'])
  const tail2 = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`
  if (twoPartSuffixes.has(tail2) && parts.length >= 3) {
    return `${parts[parts.length - 3]}.${tail2}`
  }
  return tail2
}

function cookieMatchesSiteDomain(cookieDomain: string, siteDomain: string): boolean {
  const cleanCookie = cookieDomain.replace(/^\./, '').toLowerCase()
  const cleanSite = siteDomain.split(':')[0]!.replace(/^\./, '').toLowerCase()
  if (!cleanCookie || !cleanSite) return false
  return cleanCookie === cleanSite || cleanCookie.endsWith(`.${cleanSite}`) || cleanSite.endsWith(`.${cleanCookie}`)
}

function parseSiteRow(row: BrowserSiteRow): BrowserSite {
  return BrowserSite.parse({
    siteKey: row.siteKey,
    label: row.label,
    domain: row.domain,
    url: row.url,
    preset: Boolean(row.preset),
    status: row.status,
    pendingReminder: Boolean(row.pendingReminder),
    pendingReason: row.pendingReason,
    cookieCount: row.cookieCount,
    lastCheckedAt: row.lastCheckedAt,
    updatedAt: row.updatedAt,
  })
}

function resolveSystemChromePath(): string | undefined {
  const bundled = chromium.executablePath()
  if (bundled && existsSync(bundled)) return bundled
  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : [
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
        ]
  return candidates.find((candidate) => existsSync(candidate))
}

function normalizeRefId(rawRef?: string): string {
  if (!rawRef) return ''
  return rawRef
    .trim()
    .replace(/^\[?ref=/i, '')
    .replace(/\]$/, '')
    .trim()
    .toLowerCase()
}

async function settlePage(page: Page): Promise<void> {
  await Promise.race([
    page.waitForLoadState('load').catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 700)),
  ])
  await page.waitForTimeout(120).catch(() => {})
}

async function resolveRefLocator(page: Page, entry: SnapshotRefEntry): Promise<Locator> {
  const attrLocator = page.locator(entry.selector).first()
  const attrCount = await attrLocator.count().catch(() => 0)
  if (attrCount > 0) return attrLocator
  const fallback = page.getByRole(entry.role, { name: entry.label }).first()
  const fallbackCount = await fallback.count().catch(() => 0)
  if (fallbackCount > 0) return fallback
  throw Error(`页面已更新，未找到元素 [ref=${entry.ref}]（${entry.label}），请重新调用 snapshot 查看最新元素编号`)
}

function resolvePersistentBrowserPid(profileDir: string): number | null {
  try {
    const lockTarget = readlinkSync(join(profileDir, 'SingletonLock'))
    const match = /-(\d+)$/.exec(lockTarget)
    if (match) {
      const pid = Number.parseInt(match[1]!, 10)
      if (Number.isInteger(pid) && pid > 1) return pid
    }
  } catch {}
  return null
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

function listChildPids(parentPid: number): number[] {
  try {
    const out = execFileSync('pgrep', ['-P', String(parentPid)], {
      encoding: 'utf8',
      timeout: 1000,
    }).trim()
    if (!out) return []
    return out
      .split(/\s+/)
      .map((s) => Number.parseInt(s, 10))
      .filter((n) => Number.isInteger(n) && n > 1)
  } catch {
    return []
  }
}

async function forceReapBrowserPid(pid: number | null, profileDir: string): Promise<void> {
  if (pid && pid > 1 && pid !== process.pid) {
    const descendants = listChildPids(pid)
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {}
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
    for (const childPid of descendants) {
      if (childPid !== process.pid) {
        try {
          process.kill(childPid, 'SIGKILL')
        } catch {}
      }
    }
    const deadline = Date.now() + 1500
    while (Date.now() < deadline && isPidAlive(pid)) {
      await new Promise((r) => setTimeout(r, 20))
    }
  }
  for (const lockName of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try {
      rmSync(join(profileDir, lockName), { force: true })
    } catch {}
  }
}

export function openBrowserPool(
  db: Database.Database,
  home: string,
  options: BrowserPoolOptions = {},
) {
  const profileDir = join(home, 'browser-profile')
  const idleMs = options.idleMs ?? DEFAULT_BROWSER_IDLE_MS
  const maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_BROWSER_MAX_CONCURRENT)
  const operationTimeoutMs = options.operationTimeoutMs ?? DEFAULT_BROWSER_OP_TIMEOUT_MS
  const closeTimeoutMs = Math.max(50, options.closeTimeoutMs ?? 2000)
  const allowLoopbackTest =
    options.allowLoopbackTest ?? process.env.AIDE_BROWSER_ALLOW_LOOPBACK_TEST === '1'
  const handoffMode: 'headed' | 'mock' =
    options.handoffMode ??
    (process.env.AIDE_BROWSER_HANDOFF_MODE === 'mock' ? 'mock' : 'headed')

  let headlessContext: BrowserContext | null = null
  let headlessPid: number | null = null
  let openingContext: Promise<BrowserContext> | null = null
  let closingContext: Promise<void> | null = null
  const tabs = new Map<string, TabState>()
  const siteLoopbackOrigins = new Map<string, string>()

  let activeTasks = 0
  const waitQueue: {
    resolve: () => void
    reject: (reason: unknown) => void
    cleanup: () => void
  }[] = []
  let idleTimer: ReturnType<typeof setTimeout> | null = null

  let activeHandoff: {
    siteKey: string
    handle: HandoffSessionHandle
  } | null = null
  let shuttingDown = false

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
      await resolvePublicProxyTarget(bareHost, port, options.lookup)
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
    const bareHost = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').trim().toLowerCase()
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
    const bareHost = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').trim().toLowerCase()
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'wss:' ? 443 : 80
    await validateTargetHostAndPort(bareHost, port)
    return parsed
  }

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
  }

  function scheduleIdleSleepIfNeeded() {
    clearIdleTimer()
    if (shuttingDown || activeTasks > 0 || waitQueue.length > 0 || !headlessContext) return
    idleTimer = setTimeout(() => {
      idleTimer = null
      if (activeTasks === 0 && waitQueue.length === 0) {
        void closeHeadlessContext()
      }
    }, idleMs)
    idleTimer.unref?.()
  }

  async function acquireSlot(signal: AbortSignal): Promise<void> {
    if (shuttingDown) throw Error('浏览器池正在关闭')
    if (signal.aborted) throw signal.reason ?? Error('浏览器操作已取消')
    clearIdleTimer()
    if (activeTasks < maxConcurrent) {
      activeTasks += 1
      return
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = waitQueue.indexOf(entry)
        if (idx >= 0) waitQueue.splice(idx, 1)
        scheduleIdleSleepIfNeeded()
        reject(signal.reason ?? Error('浏览器排队已取消'))
      }
      const entry = {
        resolve: () => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        },
        reject: (reason: unknown) => {
          signal.removeEventListener('abort', onAbort)
          reject(reason)
        },
        cleanup: () => signal.removeEventListener('abort', onAbort),
      }
      signal.addEventListener('abort', onAbort, { once: true })
      waitQueue.push(entry)
    })
  }

  function releaseSlot() {
    while (waitQueue.length > 0) {
      const next = waitQueue.shift()!
      next.resolve()
      return
    }
    activeTasks = Math.max(0, activeTasks - 1)
    scheduleIdleSleepIfNeeded()
  }

  async function runInPool<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    callerSignal?: AbortSignal,
    timeoutOverrideMs?: number,
  ): Promise<T> {
    const timeoutSignal = AbortSignal.timeout(timeoutOverrideMs ?? operationTimeoutMs)
    const combined = callerSignal
      ? AbortSignal.any([callerSignal, timeoutSignal])
      : timeoutSignal
    await acquireSlot(combined)
    try {
      if (combined.aborted) throw combined.reason ?? Error('浏览器操作已取消')
      return await fn(combined)
    } catch (error) {
      if (timeoutSignal.aborted && !callerSignal?.aborted) {
        throw Error('受控浏览器操作超时，已自动中止')
      }
      throw error
    } finally {
      releaseSlot()
    }
  }

  async function installNetworkGuards(ctx: BrowserContext) {
    await ctx.route(
      () => true,
      async (route) => {
        const req = route.request()
        const url = req.url()
        const resourceType = req.resourceType()
        if (
          resourceType !== 'document' &&
          (url.startsWith('data:') || url.startsWith('blob:'))
        ) {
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

  async function ensureHeadlessContext(): Promise<BrowserContext> {
    if (closingContext) {
      await closingContext.catch(() => {})
    }
    if (activeHandoff) {
      const handle = activeHandoff.handle
      activeHandoff = null
      await handle.close().catch(() => {})
    }
    if (headlessContext) return headlessContext
    if (openingContext) return openingContext

    openingContext = (async () => {
      mkdirSync(profileDir, { recursive: true, mode: 0o700 })
      const executablePath = resolveSystemChromePath()
      const ctx = await chromium.launchPersistentContext(profileDir, {
        headless: true,
        ...(executablePath ? { executablePath } : {}),
        chromiumSandbox: true,
        acceptDownloads: false,
        serviceWorkers: 'block',
        viewport: { width: 1280, height: 800 },
        locale: 'zh-CN',
        timezoneId: 'Asia/Shanghai',
        args: [
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-dev-shm-usage',
        ],
        timeout: 15_000,
      })
      headlessPid = resolvePersistentBrowserPid(profileDir)
      await installNetworkGuards(ctx)
      ctx.on('close', () => {
        if (headlessContext === ctx) {
          headlessContext = null
          headlessPid = null
          tabs.clear()
        }
      })
      headlessContext = ctx
      return ctx
    })()

    try {
      return await openingContext
    } finally {
      openingContext = null
    }
  }

  async function closeHeadlessContext(): Promise<void> {
    clearIdleTimer()
    if (closingContext) return closingContext
    const ctx = headlessContext
    if (!ctx) return
    const trackedPid = headlessPid ?? resolvePersistentBrowserPid(profileDir)
    headlessContext = null
    headlessPid = null
    tabs.clear()
    closingContext = (async () => {
      let closeTimer: ReturnType<typeof setTimeout> | undefined
      const outcome = await Promise.race([
        ctx
          .close()
          .then(() => 'closed' as const)
          .catch(() => 'closed' as const),
        new Promise<'timed_out'>((resolve) => {
          closeTimer = setTimeout(() => resolve('timed_out'), closeTimeoutMs)
          closeTimer.unref?.()
        }),
      ]).finally(() => {
        if (closeTimer) clearTimeout(closeTimer)
      })
      if (outcome === 'timed_out' || (trackedPid && isPidAlive(trackedPid))) {
        await forceReapBrowserPid(trackedPid, profileDir)
      }
    })().finally(() => {
      closingContext = null
    })
    return closingContext
  }

  async function getOrCreateTab(ctx: BrowserContext, sessionKey: string): Promise<TabState> {
    const existing = tabs.get(sessionKey)
    if (existing && !existing.page.isClosed()) {
      existing.lastUsedAt = Date.now()
      return existing
    }
    tabs.delete(sessionKey)
    if (tabs.size >= MAX_CACHED_TABS) {
      let oldestKey: string | null = null
      let oldestAt = Infinity
      for (const [k, v] of tabs.entries()) {
        if (v.lastUsedAt < oldestAt) {
          oldestAt = v.lastUsedAt
          oldestKey = k
        }
      }
      if (oldestKey) {
        const evicted = tabs.get(oldestKey)
        tabs.delete(oldestKey)
        await evicted?.page.close().catch(() => {})
      }
    }
    const page = await ctx.newPage()
    page.setDefaultTimeout(Math.min(operationTimeoutMs, 15_000))
    const created: TabState = {
      page,
      refs: new Map(),
      lastUsedAt: Date.now(),
    }
    tabs.set(sessionKey, created)
    return created
  }

  function listSiteRows(): BrowserSiteRow[] {
    if (!db.open) return []
    return db
      .prepare(
        'SELECT * FROM browser_sites ORDER BY preset DESC, pendingReminder DESC, updatedAt DESC, siteKey ASC',
      )
      .all() as BrowserSiteRow[]
  }

  function getSiteRow(siteKey: string): BrowserSiteRow | undefined {
    if (!db.open) return undefined
    return db
      .prepare('SELECT * FROM browser_sites WHERE siteKey = ?')
      .get(siteKey) as BrowserSiteRow | undefined
  }

  function listSites(): BrowserSite[] {
    return listSiteRows().map(parseSiteRow)
  }

  function findOrRegisterSiteForUrl(rawUrl: string, preferredLabel?: string): BrowserSite {
    const parsed = new URL(rawUrl)
    const rows = listSiteRows()
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()

    const byExactUrlPrefix = rows.find((row) => {
      try {
        const siteUrl = new URL(row.url)
        return siteUrl.origin === parsed.origin && parsed.pathname.startsWith(siteUrl.pathname.replace(/\/$/, ''))
      } catch {
        return false
      }
    })
    if (byExactUrlPrefix) {
      if (isLoopbackHost(host)) siteLoopbackOrigins.set(byExactUrlPrefix.siteKey, parsed.origin)
      return parseSiteRow(byExactUrlPrefix)
    }

    const aliasKey = PRESET_ALIAS_DOMAINS[extractRootDomain(host)]
    if (aliasKey) {
      const aliased = rows.find((r) => r.siteKey === aliasKey)
      if (aliased) return parseSiteRow(aliased)
    }

    const byDomain = rows.find(
      (row) => host === row.domain.toLowerCase() || host.endsWith(`.${row.domain.toLowerCase()}`),
    )
    if (byDomain) return parseSiteRow(byDomain)

    if (isLoopbackHost(host)) {
      const firstSeg = parsed.pathname.split('/').filter(Boolean)[0]?.toLowerCase() ?? ''
      const matchedPreset = rows.find((row) => row.siteKey.toLowerCase() === firstSeg)
      if (matchedPreset) {
        siteLoopbackOrigins.set(matchedPreset.siteKey, parsed.origin)
        return parseSiteRow(matchedPreset)
      }
    }

    const rootDomain = isLoopbackHost(host)
      ? `${host}${parsed.port ? `:${parsed.port}` : ''}`
      : extractRootDomain(host)
    const siteKey = rootDomain.replace(/[^a-z0-9._:-]/gi, '-').toLowerCase().slice(0, 100)
    const existingByKey = getSiteRow(siteKey)
    if (existingByKey) return parseSiteRow(existingByKey)

    const now = Date.now()
    const label = preferredLabel?.trim() || rootDomain
    const homeUrl = `${parsed.protocol}//${parsed.host}`
    db.prepare(
      `INSERT INTO browser_sites(siteKey,label,domain,url,preset,status,pendingReminder,pendingReason,cookieCount,lastCheckedAt,updatedAt)
       VALUES(?,?,?,?,0,'needs_login',0,NULL,0,?,?)`,
    ).run(siteKey, label, rootDomain, homeUrl, now, now)
    if (isLoopbackHost(host)) siteLoopbackOrigins.set(siteKey, parsed.origin)
    return parseSiteRow(getSiteRow(siteKey)!)
  }

  function recordSiteGate(
    rawUrl: string,
    gate: { kind: 'needs_login' | 'verification_required'; reason: string },
    unattended: boolean,
  ): BrowserSite {
    const site = findOrRegisterSiteForUrl(rawUrl)
    const now = Date.now()
    const pendingReason = unattended
      ? `待回电脑重新登录 ${site.label}：${gate.reason}（远程/后台任务已自动降级改走公开搜索交付）`
      : `待完成 ${site.label} ${gate.kind === 'verification_required' ? '人工验证' : '扫码登录'}：${gate.reason}`
    db.prepare(
      `UPDATE browser_sites
       SET status = ?,
           pendingReminder = 1,
           pendingReason = ?,
           lastCheckedAt = ?,
           updatedAt = ?
       WHERE siteKey = ?`,
    ).run(gate.kind, pendingReason, now, now, site.siteKey)
    return parseSiteRow(getSiteRow(site.siteKey)!)
  }

  async function syncSiteCookieStatusAfterVisit(ctx: BrowserContext, rawUrl: string) {
    if (!db.open) return
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    const rows = listSiteRows()
    let matched: BrowserSiteRow | undefined = rows.find(
      (row) => host === row.domain.toLowerCase() || host.endsWith(`.${row.domain.toLowerCase()}`),
    )
    if (!matched && isLoopbackHost(host)) {
      const firstSeg = parsed.pathname.split('/').filter(Boolean)[0]?.toLowerCase() ?? ''
      matched =
        rows.find((row) => row.siteKey.toLowerCase() === firstSeg) ??
        rows.find((row) => row.domain.toLowerCase() === `${host}${parsed.port ? `:${parsed.port}` : ''}`)
      if (matched) siteLoopbackOrigins.set(matched.siteKey, parsed.origin)
    }
    if (!matched) return
    const cookies = await ctx.cookies(rawUrl).catch(() => [] as Cookie[])
    if (cookies.length > 0) {
      const now = Date.now()
      db.prepare(
        `UPDATE browser_sites
         SET status = 'logged_in',
             pendingReminder = 0,
             pendingReason = NULL,
             cookieCount = ?,
             lastCheckedAt = ?,
             updatedAt = ?
         WHERE siteKey = ?`,
      ).run(cookies.length, now, now, matched.siteKey)
    }
  }

  function formatGateResult(
    site: BrowserSite,
    gate: { kind: 'needs_login' | 'verification_required'; reason: string },
    rawUrl: string,
    unattended: boolean,
  ): BrowserActionResult {
    if (unattended) {
      const fallbackMessage = [
        `[站点需人工恢复登录态 · 已触发远程无人值守优雅降级]`,
        `目标站点：${site.label}（${site.domain}）`,
        `拦截原因：${gate.reason}（${gate.kind === 'verification_required' ? '检测到验证码/人机校验，已按合规红线立即停止自动操作' : '检测到未登录或 Cookie 已过期'}）`,
        `已自动登记待办：「待回电脑重新登录 ${site.label}」，用户回到电脑在 Web 端「主对话」或「资料与记忆 → 受控浏览器登录态」扫一次码即可恢复。`,
        `【立即降级指令】请不要再对 ${site.domain} 调用 browser 重试，立即改用 web_search（免配置公开联网搜索）或 fetch_page 检索公开网页资料，当场为用户先交付一份保底可用的结果，并在回答中温和告知「${site.label} 登录态已过期，已先通过公开渠道整理保底方案，回电脑扫一次码即可恢复专属采集」。`,
      ].join('\n')
      return {
        text: wrapUntrustedWebContent(rawUrl, fallbackMessage),
        gated: { site, kind: gate.kind, mode: 'remote_fallback' },
      }
    }

    const desktopMessage = [
      `[需人工接管完成${gate.kind === 'verification_required' ? '安全验证' : '扫码或账号登录'}]`,
      `目标站点：${site.label}（${site.domain}）`,
      `拦截原因：${gate.reason}`,
      `安全合规保护：Aide 绝不自动点击、破解或绕过任何验证码与登录框，已立即停止在该页面的自动交互。`,
      `界面已为用户展示「打开受控浏览器扫码/登录」与「我已完成登录」接管卡片。请温和提示用户点击「打开受控浏览器扫码/登录」在专属窗口完成后点「我已完成登录」继续；或者你也可以先结合 web_search 公开搜索提供初步参考。`,
    ].join('\n')
    return {
      text: wrapUntrustedWebContent(rawUrl, desktopMessage),
      gated: { site, kind: gate.kind, mode: 'desktop_handoff' },
    }
  }

  async function executeAction(
    input: BrowserActionInput,
    signal?: AbortSignal,
  ): Promise<BrowserActionResult> {
    const sessionKey = input.sessionKey ?? 'default'
    const unattended = Boolean(input.unattended)

    if (input.action === 'open') {
      if (!input.url?.trim()) throw Error('browser open 动作必须提供 url')
      await assertAllowedBrowserUrl(input.url.trim())
    }

    return runInPool(async () => {
      if (shuttingDown) throw Error('浏览器池已关闭')
      const ctx = await ensureHeadlessContext()
      if (shuttingDown) throw Error('浏览器池已关闭')
      const tab = await getOrCreateTab(ctx, sessionKey)
      const { page } = tab

      if (input.action === 'open') {
        const targetUrl = input.url!.trim()
        const response = await page.goto(targetUrl, {
          waitUntil: 'domcontentloaded',
          timeout: Math.min(operationTimeoutMs, 20_000),
        })
        await assertAllowedBrowserUrl(page.url())
        await settlePage(page)
        const snap = await extractPageSnapshot(page, response?.status() ?? null)
        if (snap.gate.kind !== 'none') {
          tab.refs.clear()
          const updatedSite = recordSiteGate(snap.url, snap.gate, unattended)
          return formatGateResult(updatedSite, snap.gate, snap.url, unattended)
        }
        await syncSiteCookieStatusAfterVisit(ctx, snap.url)
        tab.refs = new Map(snap.refs.map((entry) => [entry.ref, entry]))
        return {
          text: wrapUntrustedWebContent(
            snap.url,
            snap.formatted,
            '已打开页面并提取紧凑语义快照：',
          ),
        }
      }

      const currentUrl = page.url()
      if (!currentUrl || currentUrl === 'about:blank') {
        return {
          text: '当前会话尚未打开任何网页，请先调用 browser(action="open", url="https://...") 打开目标页面。',
        }
      }
      await assertAllowedBrowserUrl(currentUrl)

      if (input.action === 'snapshot') {
        const snap = await extractPageSnapshot(page, null)
        if (snap.gate.kind !== 'none') {
          tab.refs.clear()
          const updatedSite = recordSiteGate(snap.url, snap.gate, unattended)
          return formatGateResult(updatedSite, snap.gate, snap.url, unattended)
        }
        await syncSiteCookieStatusAfterVisit(ctx, snap.url)
        tab.refs = new Map(snap.refs.map((entry) => [entry.ref, entry]))
        return {
          text: wrapUntrustedWebContent(snap.url, snap.formatted, '当前页面最新语义快照：'),
        }
      }

      if (input.action === 'click') {
        const refId = normalizeRefId(input.ref)
        if (!refId) throw Error('browser click 动作必须提供有效的 ref（例如 "e1"）')
        const entry = tab.refs.get(refId)
        if (!entry) {
          return {
            text: `未找到引用 [ref=${refId}]，请先调用 browser(action="snapshot") 查看当前页面最新的 [ref=eN] 编号。`,
          }
        }
        const irreversible = entry.irreversibleReason ?? detectIrreversibleAction(entry)
        if (irreversible) {
          return {
            blockedIrreversible: true,
            text: wrapUntrustedWebContent(
              currentUrl,
              `已拦截不可逆外部写操作：元素「${entry.label}」（[ref=${entry.ref}]）涉及${irreversible}。按 Aide 安全边界，受控浏览器仅用于信息检索、偏好采集与阅读整理，严禁自动执行下单付款、公开发帖或发表评论。`,
            ),
          }
        }
        const locator = await resolveRefLocator(page, entry)
        await locator
          .evaluate((el) => {
            if (el.tagName === 'A' && el.getAttribute('target') === '_blank') {
              el.removeAttribute('target')
            }
          })
          .catch(() => {})
        await locator.click({ timeout: 6_000 })
        await settlePage(page)
        await assertAllowedBrowserUrl(page.url())
        const snap = await extractPageSnapshot(page, null)
        if (snap.gate.kind !== 'none') {
          tab.refs.clear()
          const updatedSite = recordSiteGate(snap.url, snap.gate, unattended)
          return formatGateResult(updatedSite, snap.gate, snap.url, unattended)
        }
        await syncSiteCookieStatusAfterVisit(ctx, snap.url)
        tab.refs = new Map(snap.refs.map((item) => [item.ref, item]))
        return {
          text: wrapUntrustedWebContent(
            snap.url,
            snap.formatted,
            `已点击 [ref=${entry.ref}]「${entry.label}」，动作后最新页面快照：`,
          ),
        }
      }

      if (input.action === 'type') {
        const refId = normalizeRefId(input.ref)
        if (!refId) throw Error('browser type 动作必须提供有效的 ref（例如 "e1"）')
        if (typeof input.text !== 'string') throw Error('browser type 动作必须提供 text 字符串')
        const entry = tab.refs.get(refId)
        if (!entry) {
          return {
            text: `未找到输入元素 [ref=${refId}]，请先调用 browser(action="snapshot") 获取最新编号。`,
          }
        }
        if (entry.inputType === 'password') {
          return {
            blockedIrreversible: true,
            text: wrapUntrustedWebContent(
              currentUrl,
              `已拦截密码输入：Aide 严禁自动代填账号密码（[ref=${entry.ref}]），请交由用户在受控浏览器窗口内自行扫码或登录。`,
            ),
          }
        }
        const locator = await resolveRefLocator(page, entry)
        await locator.fill(input.text, { timeout: 6_000 })
        if (input.pressEnter) {
          await locator.press('Enter', { timeout: 6_000 })
        }
        await settlePage(page)
        await assertAllowedBrowserUrl(page.url())
        const snap = await extractPageSnapshot(page, null)
        if (snap.gate.kind !== 'none') {
          tab.refs.clear()
          const updatedSite = recordSiteGate(snap.url, snap.gate, unattended)
          return formatGateResult(updatedSite, snap.gate, snap.url, unattended)
        }
        await syncSiteCookieStatusAfterVisit(ctx, snap.url)
        tab.refs = new Map(snap.refs.map((item) => [item.ref, item]))
        return {
          text: wrapUntrustedWebContent(
            snap.url,
            snap.formatted,
            `已在 [ref=${entry.ref}]「${entry.label}」填入文本${input.pressEnter ? '并按回车提交' : ''}，动作后最新页面快照：`,
          ),
        }
      }

      if (input.action === 'scroll') {
        const direction = input.direction === 'up' ? 'up' : 'down'
        const delta = direction === 'up' ? -640 : 640
        await page.evaluate(`window.scrollBy(0, ${delta})`)
        await page.waitForTimeout(100).catch(() => {})
        const snap = await extractPageSnapshot(page, null)
        if (snap.gate.kind !== 'none') {
          tab.refs.clear()
          const updatedSite = recordSiteGate(snap.url, snap.gate, unattended)
          return formatGateResult(updatedSite, snap.gate, snap.url, unattended)
        }
        tab.refs = new Map(snap.refs.map((item) => [item.ref, item]))
        return {
          text: wrapUntrustedWebContent(
            snap.url,
            snap.formatted,
            `已向${direction === 'up' ? '上' : '下'}滚动页面，动作后最新页面快照：`,
          ),
        }
      }

      const snap = await extractPageSnapshot(page, null)
      if (snap.gate.kind !== 'none') {
        tab.refs.clear()
        const updatedSite = recordSiteGate(snap.url, snap.gate, unattended)
        return formatGateResult(updatedSite, snap.gate, snap.url, unattended)
      }
      tab.refs = new Map(snap.refs.map((item) => [item.ref, item]))
      const jpegBuffer = await page.screenshot({
        type: 'jpeg',
        quality: 75,
        fullPage: false,
        scale: 'css',
      })
      return {
        text: wrapUntrustedWebContent(
          snap.url,
          snap.formatted,
          '已截取当前视口截图（<=1280px JPEG）并附最新页面语义快照：',
        ),
        image: {
          data: jpegBuffer.toString('base64'),
          mimeType: 'image/jpeg',
        },
      }
    }, signal)
  }

  function addSite(input: BrowserAddSiteInput): BrowserSite {
    const raw = input.domainOrUrl.trim()
    const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
    let parsed: URL
    try {
      parsed = new URL(withScheme)
    } catch {
      throw new BrowserGuardError('请输入有效的站点域名或 http(s) 地址')
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new BrowserGuardError('仅支持 http 或 https 站点地址')
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    if (!host) throw new BrowserGuardError('站点域名无效')
    if (isLoopbackHost(host) && !allowLoopbackTest) {
      throw new BrowserGuardError('禁止添加本机回环地址作为外部站点')
    }
    return findOrRegisterSiteForUrl(parsed.toString(), input.label)
  }

  function removeSite(siteKey: string): boolean {
    const row = getSiteRow(siteKey)
    if (!row || row.preset) return false
    db.prepare('DELETE FROM browser_sites WHERE siteKey = ? AND preset = 0').run(siteKey)
    siteLoopbackOrigins.delete(siteKey)
    return true
  }

  async function refreshSites(): Promise<BrowserOverview> {
    const rows = listSiteRows()
    if (!existsSync(profileDir) && !headlessContext) {
      return overview()
    }
    await runInPool(async () => {
      const ctx = await ensureHeadlessContext()
      const allCookies = await ctx.cookies().catch(() => [] as Cookie[])
      const now = Date.now()
      const updateStmt = db.prepare(
        `UPDATE browser_sites
         SET cookieCount = ?,
             status = CASE
               WHEN ? > 0 AND status != 'verification_required' AND pendingReminder = 0 THEN 'logged_in'
               WHEN ? = 0 AND status = 'logged_in' THEN 'needs_login'
               ELSE status
             END,
             lastCheckedAt = ?,
             updatedAt = ?
         WHERE siteKey = ?`,
      )
      for (const row of rows) {
        const loopbackOrigin = siteLoopbackOrigins.get(row.siteKey)
        const count = allCookies.filter((cookie) => {
          if (cookieMatchesSiteDomain(cookie.domain, row.domain)) return true
          if (loopbackOrigin) {
            try {
              const lh = new URL(loopbackOrigin).hostname
              return cookieMatchesSiteDomain(cookie.domain, lh)
            } catch {}
          }
          return false
        }).length
        updateStmt.run(count, count, count, now, now, row.siteKey)
      }
    })
    return overview()
  }

  async function handoff(input: BrowserHandoffInput): Promise<BrowserHandoffResult> {
    let site: BrowserSite
    if (input.siteKey) {
      const found = getSiteRow(input.siteKey)
      if (!found) {
        if (!input.url) throw Error('未找到对应的站点记录')
        site = findOrRegisterSiteForUrl(input.url, input.label)
      } else {
        site = parseSiteRow(found)
      }
    } else {
      await assertAllowedBrowserUrl(input.url!)
      site = findOrRegisterSiteForUrl(input.url!, input.label)
    }

    const targetUrl = input.url ?? site.url
    await assertAllowedBrowserUrl(targetUrl)

    if (activeHandoff) {
      const prev = activeHandoff.handle
      activeHandoff = null
      await prev.close().catch(() => {})
    }

    if (options.handoffLauncher) {
      await closeHeadlessContext()
      mkdirSync(profileDir, { recursive: true, mode: 0o700 })
      const handle = await options.handoffLauncher({
        site: { ...site, url: targetUrl },
        profileDir,
      })
      activeHandoff = { siteKey: site.siteKey, handle }
      return {
        site,
        handoffActive: true,
        mode: 'mock',
        message: `已唤起 ${site.label} 受控登录窗口，完成扫码或验证后点击「我已完成登录」即可恢复自动采集。`,
      }
    }

    if (handoffMode === 'mock') {
      mkdirSync(profileDir, { recursive: true, mode: 0o700 })
      activeHandoff = {
        siteKey: site.siteKey,
        handle: { close: async () => {} },
      }
      return {
        site,
        handoffActive: true,
        mode: 'mock',
        message: `已在受控配置中准备 ${site.label} 登录接管会话，完成后点击「我已完成登录」确认状态。`,
      }
    }

    await closeHeadlessContext()
    mkdirSync(profileDir, { recursive: true, mode: 0o700 })
    const executablePath = resolveSystemChromePath()
    const headedCtx = await chromium.launchPersistentContext(profileDir, {
      headless: false,
      ...(executablePath ? { executablePath } : {}),
      chromiumSandbox: true,
      acceptDownloads: false,
      viewport: null,
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      args: ['--no-first-run', '--no-default-browser-check'],
      timeout: 20_000,
    })
    const headedPid = resolvePersistentBrowserPid(profileDir)
    await installNetworkGuards(headedCtx)
    const page = headedCtx.pages()[0] ?? (await headedCtx.newPage())
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {})
    const handle: HandoffSessionHandle = {
      async close() {
        let timer: ReturnType<typeof setTimeout> | undefined
        const outcome = await Promise.race([
          headedCtx
            .close()
            .then(() => 'closed' as const)
            .catch(() => 'closed' as const),
          new Promise<'timed_out'>((resolve) => {
            timer = setTimeout(() => resolve('timed_out'), closeTimeoutMs)
            timer.unref?.()
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer)
        })
        if (outcome === 'timed_out' || (headedPid && isPidAlive(headedPid))) {
          await forceReapBrowserPid(headedPid, profileDir)
        }
      },
    }
    headedCtx.on('close', () => {
      if (activeHandoff?.handle === handle) {
        activeHandoff = null
      }
    })
    activeHandoff = { siteKey: site.siteKey, handle }
    return {
      site,
      handoffActive: true,
      mode: 'headed',
      message: `已打开 ${site.label} 专属受控浏览器窗口，请在窗口中扫码或完成验证后点击「我已完成登录」。`,
    }
  }

  async function verifySite(siteKey: string, checkLive = false): Promise<BrowserSite | null> {
    const row = getSiteRow(siteKey)
    if (!row) return null
    if (activeHandoff?.siteKey === siteKey) {
      const handle = activeHandoff.handle
      activeHandoff = null
      await handle.close().catch(() => {})
    }
    let cookieCount = row.cookieCount
    let liveStatus: BrowserSiteStatus = 'logged_in'
    let pendingReminder = 0
    let pendingReason: string | null = null

    if (existsSync(profileDir) || headlessContext) {
      await runInPool(async () => {
        const ctx = await ensureHeadlessContext()
        const allCookies = await ctx.cookies().catch(() => [] as Cookie[])
        const loopbackOrigin = siteLoopbackOrigins.get(siteKey)
        const matching = allCookies.filter((cookie) => {
          if (cookieMatchesSiteDomain(cookie.domain, row.domain)) return true
          if (loopbackOrigin) {
            try {
              return cookieMatchesSiteDomain(cookie.domain, new URL(loopbackOrigin).hostname)
            } catch {}
          }
          return false
        })
        cookieCount = matching.length
        if (checkLive) {
          const checkUrl = loopbackOrigin ? `${loopbackOrigin}/${siteKey}` : row.url
          try {
            await assertAllowedBrowserUrl(checkUrl)
            const tab = await getOrCreateTab(ctx, `verify:${siteKey}`)
            const res = await tab.page.goto(checkUrl, {
              waitUntil: 'domcontentloaded',
              timeout: 12_000,
            })
            await settlePage(tab.page)
            const snap = await extractPageSnapshot(tab.page, res?.status() ?? null)
            if (snap.gate.kind !== 'none') {
              liveStatus = snap.gate.kind
              pendingReminder = 1
              pendingReason = `仍未通过 ${row.label} 登录或验证：${snap.gate.reason}`
            }
          } catch {}
        }
      })
    }

    const now = Date.now()
    db.prepare(
      `UPDATE browser_sites
       SET status = ?,
           pendingReminder = ?,
           pendingReason = ?,
           cookieCount = ?,
           lastCheckedAt = ?,
           updatedAt = ?
       WHERE siteKey = ?`,
    ).run(
      liveStatus,
      pendingReminder,
      pendingReason,
      Math.max(cookieCount, liveStatus === 'logged_in' ? Math.max(cookieCount, 1) : 0),
      now,
      now,
      siteKey,
    )
    return parseSiteRow(getSiteRow(siteKey)!)
  }

  async function clearSiteCookies(siteKey: string): Promise<BrowserSite | null> {
    const row = getSiteRow(siteKey)
    if (!row) return null
    if (activeHandoff?.siteKey === siteKey) {
      const handle = activeHandoff.handle
      activeHandoff = null
      await handle.close().catch(() => {})
    }

    if (existsSync(profileDir) || headlessContext) {
      await runInPool(async () => {
        const ctx = await ensureHeadlessContext()
        const domainBase = row.domain.split(':')[0]!
        const domainPattern = new RegExp(`(^|\\.)${escapeRegex(domainBase)}$`, 'i')
        await ctx.clearCookies({ domain: domainPattern }).catch(() => {})
        const loopbackOrigin = siteLoopbackOrigins.get(siteKey)
        if (loopbackOrigin) {
          try {
            const lh = new URL(loopbackOrigin).hostname
            await ctx.clearCookies({ domain: new RegExp(`^${escapeRegex(lh)}$`, 'i') }).catch(() => {})
          } catch {}
        }
        for (const [tabKey, tab] of tabs.entries()) {
          if (tab.page.isClosed()) {
            tabs.delete(tabKey)
            continue
          }
          try {
            const pageHost = new URL(tab.page.url()).hostname.toLowerCase()
            if (
              pageHost === domainBase.toLowerCase() ||
              pageHost.endsWith(`.${domainBase.toLowerCase()}`) ||
              (loopbackOrigin && tab.page.url().startsWith(loopbackOrigin))
            ) {
              await tab.page
                .evaluate('try { localStorage.clear(); sessionStorage.clear(); } catch {}')
                .catch(() => {})
              tabs.delete(tabKey)
              await tab.page.close().catch(() => {})
            }
          } catch {}
        }
      })
    }

    const now = Date.now()
    db.prepare(
      `UPDATE browser_sites
       SET status = 'needs_login',
           pendingReminder = 0,
           pendingReason = NULL,
           cookieCount = 0,
           lastCheckedAt = ?,
           updatedAt = ?
       WHERE siteKey = ?`,
    ).run(now, now, siteKey)
    return parseSiteRow(getSiteRow(siteKey)!)
  }

  async function addCookies(cookies: Parameters<BrowserContext['addCookies']>[0]): Promise<void> {
    await runInPool(async () => {
      const ctx = await ensureHeadlessContext()
      await ctx.addCookies(cookies)
    })
  }

  function overview(): BrowserOverview {
    return BrowserOverview.parse({
      sites: listSites(),
      activeTasks,
      queuedTasks: waitQueue.length,
      browserAwake: headlessContext !== null,
      handoffActive: activeHandoff !== null,
      handoffSiteKey: activeHandoff?.siteKey ?? null,
    })
  }

  async function shutdown(): Promise<void> {
    shuttingDown = true
    clearIdleTimer()
    while (waitQueue.length > 0) {
      const item = waitQueue.shift()!
      item.cleanup()
      item.reject(Error('浏览器池已关闭'))
    }
    if (activeHandoff) {
      const handle = activeHandoff.handle
      activeHandoff = null
      await handle.close().catch(() => {})
    }
    await closeHeadlessContext()
  }

  return {
    profileDir,
    overview,
    listSites,
    addSite,
    removeSite,
    refreshSites,
    handoff,
    verifySite,
    clearSiteCookies,
    addCookies,
    executeAction,
    assertAllowedBrowserUrl,
    assertAllowedWebSocketUrl,
    getBrowserPid: () => headlessPid ?? resolvePersistentBrowserPid(profileDir),
    isAwake: () => headlessContext !== null,
    closeIdleNow: closeHeadlessContext,
    shutdown,
  }
}

export type BrowserService = ReturnType<typeof openBrowserPool>
