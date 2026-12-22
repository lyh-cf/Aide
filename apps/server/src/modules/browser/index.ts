import type Database from 'better-sqlite3'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, type BrowserContext, type Locator, type Page } from 'playwright-core'
import { BrowserOverview, type BrowserSite } from '@aide/contracts'
import type { ProxyLookup } from '../sandbox/index.js'
import { browserNetwork, BrowserGuardError } from './ssrf.js'
import { siteRegistry } from './auth-detect.js'
import {
  forceReapBrowserPid,
  isPidAlive,
  loginHandoff,
  resolvePersistentBrowserPid,
  resolveSystemChromePath,
  settlePage,
} from './handoff.js'
import {
  detectIrreversibleAction,
  extractPageSnapshot,
  wrapUntrustedWebContent,
  type SnapshotRefEntry,
} from './snapshot.js'

export { BrowserGuardError }
export { hasAuthenticatedSession } from './auth-detect.js'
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

export type BrowserActionName =
  'open' | 'snapshot' | 'click' | 'type' | 'scroll' | 'screenshot' | 'press' | 'select' | 'wait' | 'extract'

export type BrowserActionInput = {
  action: BrowserActionName
  url?: string
  ref?: string
  text?: string
  pressEnter?: boolean
  key?: string
  value?: string
  waitMs?: number
  direction?: 'down' | 'up'
  sessionKey?: string
  unattended?: boolean
}

export type BrowserActionResult = {
  text: string
  observation?: { url: string; text: string; origin: 'external_untrusted' }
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
  handoffActive?: boolean
}

export type BrowserPoolOptions = {
  idleMs?: number
  maxConcurrent?: number
  operationTimeoutMs?: number
  closeTimeoutMs?: number
  allowLoopbackTest?: boolean
  lookup?: ProxyLookup
}

type TabState = {
  page: Page
  refs: Map<string, SnapshotRefEntry>
  lastUsedAt: number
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

async function resolveRefLocator(page: Page, entry: SnapshotRefEntry): Promise<Locator> {
  const attrLocator = page.locator(entry.selector).first()
  const attrCount = await attrLocator.count().catch(() => 0)
  if (attrCount > 0) return attrLocator
  const fallback = page.getByRole(entry.role, { name: entry.label }).first()
  const fallbackCount = await fallback.count().catch(() => 0)
  if (fallbackCount > 0) return fallback
  throw Error(`页面已更新，未找到元素 [ref=${entry.ref}]（${entry.label}），请重新调用 snapshot 查看最新元素编号`)
}

export function openBrowserPool(db: Database.Database, home: string, options: BrowserPoolOptions = {}) {
  const profileDir = join(home, 'browser-profile')
  const idleMs = options.idleMs ?? DEFAULT_BROWSER_IDLE_MS
  const maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_BROWSER_MAX_CONCURRENT)
  const operationTimeoutMs = options.operationTimeoutMs ?? DEFAULT_BROWSER_OP_TIMEOUT_MS
  const closeTimeoutMs = Math.max(50, options.closeTimeoutMs ?? 2000)
  const allowLoopbackTest = options.allowLoopbackTest ?? process.env.AIDE_BROWSER_ALLOW_LOOPBACK_TEST === '1'

  let headlessContext: BrowserContext | null = null
  let headlessPid: number | null = null
  let openingContext: Promise<BrowserContext> | null = null
  let closingContext: Promise<void> | null = null
  const tabs = new Map<string, TabState>()
  const documentStatus = new WeakMap<Page, number>()

  let activeTasks = 0
  const waitQueue: {
    resolve: () => void
    reject: (reason: unknown) => void
    cleanup: () => void
  }[] = []
  let idleTimer: ReturnType<typeof setTimeout> | null = null

  let shuttingDown = false

  const network = browserNetwork(allowLoopbackTest, options.lookup)
  const { assertAllowedBrowserUrl, assertAllowedWebSocketUrl, installNetworkGuards } = network
  const sites = siteRegistry(db, allowLoopbackTest)
  const { listSites, recordSiteGate, addSite, removeSite } = sites
  const login = loginHandoff(db, profileDir, closeTimeoutMs, sites, network, {
    allowLoopbackTest,
    runInPool,
    ensureHeadlessContext,
    closeHeadlessContext,
    tabs,
    shuttingDown: () => shuttingDown,
  })
  const loginMessage = '用户正在受控浏览器窗口登录，请等待完成或先用 web_search / fetch_page 查询公开资料。'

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
    const combined = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal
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

  async function ensureHeadlessContext(): Promise<BrowserContext> {
    if (closingContext) {
      await closingContext.catch(() => {})
    }
    if (login.busy()) throw new BrowserGuardError(loginMessage)
    if (shuttingDown) throw Error('浏览器池已关闭')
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
        args: ['--no-first-run', '--no-default-browser-check', '--disable-dev-shm-usage'],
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
    if (openingContext) await openingContext.catch(() => {})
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

  async function newPage(ctx: BrowserContext) {
    const page = await ctx.newPage()
    page.setDefaultTimeout(Math.min(operationTimeoutMs, 15_000))
    // Navigations also happen after clicks and form submissions. Subframes, redirects and
    // no-content responses do not replace the document being observed.
    page.on('response', (response) => {
      if (!response.request().isNavigationRequest() || response.frame() !== page.mainFrame()) return
      const status = response.status()
      if (status >= 400 || (status >= 200 && status < 300 && status !== 204 && status !== 205)) {
        documentStatus.set(page, status)
      }
    })
    return page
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
    const created: TabState = {
      page: await newPage(ctx),
      refs: new Map(),
      lastUsedAt: Date.now(),
    }
    tabs.set(sessionKey, created)
    return created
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

  async function executeAction(input: BrowserActionInput, signal?: AbortSignal): Promise<BrowserActionResult> {
    const sessionKey = input.sessionKey ?? 'default'
    const unattended = Boolean(input.unattended)

    if (input.action === 'open') {
      if (!input.url?.trim()) throw Error('browser open 动作必须提供 url')
      await assertAllowedBrowserUrl(input.url.trim())
    }

    return runInPool(async () => {
      if (login.busy()) return { handoffActive: true, text: loginMessage }
      const ctx = await ensureHeadlessContext()
      const tab = await getOrCreateTab(ctx, sessionKey)
      let { page } = tab
      let summary = '当前页面最新语义快照'
      const gated = (snap: Awaited<ReturnType<typeof extractPageSnapshot>>) => {
        if (snap.gate.kind === 'none') return
        tab.refs.clear()
        const site = recordSiteGate(snap.url, snap.gate, unattended)
        return formatGateResult(site, snap.gate, snap.url, unattended)
      }
      if (input.action === 'open') {
        const targetUrl = input.url!.trim()
        tab.refs.clear()
        const currentUrl = page.url()
        if (currentUrl && currentUrl !== 'about:blank') {
          const hostOf = (raw: string) => {
            try {
              return new URL(raw).hostname
            } catch {
              return ''
            }
          }
          const prevHost = hostOf(currentUrl)
          const nextHost = hostOf(targetUrl)
          if (prevHost && nextHost && prevHost !== nextHost) {
            const fresh = await newPage(ctx)
            await page.close().catch(() => {})
            tab.page = fresh
            page = fresh
          }
        }
        const gotoTimeout = Math.min(operationTimeoutMs, 20_000)
        try {
          await page.goto(targetUrl, {
            waitUntil: 'domcontentloaded',
            timeout: gotoTimeout,
          })
        } catch (err) {
          if (!(err instanceof Error) || !/ERR_ABORTED|frame was detached/i.test(err.message)) throw err
          const fresh = await newPage(ctx)
          await page.close().catch(() => {})
          tab.page = fresh
          page = fresh
          await page.goto(targetUrl, {
            waitUntil: 'domcontentloaded',
            timeout: gotoTimeout,
          })
        }
        summary = '已打开页面并提取紧凑语义快照'
        await settlePage(page)
      } else {
        if (page.url() === 'about:blank') return { text: '当前会话尚未打开任何网页，请先调用 browser open。' }
        await assertAllowedBrowserUrl(page.url())
        if (input.action === 'scroll') {
          await page.mouse.wheel(0, input.direction === 'up' ? -640 : 640)
          await page.waitForTimeout(120)
          summary = '已滚动页面，动作后最新页面快照'
        } else if (input.action === 'wait') {
          const timeout = Math.min(10_000, Math.max(0, input.waitMs ?? (input.text ? 5000 : 300)))
          if (input.text)
            await page
              .getByText(input.text)
              .first()
              .waitFor({ timeout: Math.max(1, timeout) })
          else await page.waitForTimeout(timeout)
        } else if (['click', 'type', 'press', 'select'].includes(input.action)) {
          const previous = tab.refs
          const before = await extractPageSnapshot(page, documentStatus.get(page))
          const guard = gated(before)
          if (guard) return guard
          const key = input.key ?? input.text ?? ''
          if (
            input.action === 'press' &&
            !/^(Enter|Escape|Tab|Arrow(Left|Right|Up|Down)|Page(Up|Down)|Home|End)$/.test(key)
          )
            throw Error('不支持该按键')
          const focused =
            input.action === 'press' && !input.ref
              ? ((await page.evaluate('document.activeElement?.getAttribute("data-aide-ref")')) as string | null)
              : null
          const refId = normalizeRefId(input.ref ?? focused ?? undefined)
          const old = previous.get(refId)
          const entry = before.refs.find((item) => item.ref === refId)
          if (input.action === 'press' && !input.ref && key !== 'Enter') {
            await page.keyboard.press(key)
          } else if (
            !entry ||
            !old ||
            entry.label !== old.label ||
            entry.role !== old.role ||
            entry.href !== old.href
          ) {
            return { text: `未找到引用 [ref=${refId}] 或页面已更新，请先调用 snapshot 查看当前编号。` }
          } else {
            const irreversible = entry.irreversibleReason ?? detectIrreversibleAction(entry)
            if (irreversible || entry.inputType === 'password')
              return {
                blockedIrreversible: true,
                text: wrapUntrustedWebContent(
                  page.url(),
                  `已拦截不可逆外部写操作或密码输入（${irreversible ?? '密码'}）`,
                ),
              }
            const locator = await resolveRefLocator(page, entry)
            if (input.pressEnter || (input.action === 'press' && key === 'Enter')) {
              const submit = await locator.evaluate((el) => {
                const form = el.closest('form')
                return form?.querySelector('button:not([type]), [type=submit]')?.textContent ?? ''
              })
              if (detectIrreversibleAction({ role: 'button', label: submit, tagName: 'button' }))
                return { blockedIrreversible: true, text: '已拦截不可逆外部写操作。' }
            }
            const timeout = 6000
            if (input.action === 'click') {
              await locator.evaluate((el) => {
                if (el.tagName === 'A' && el.getAttribute('target') === '_blank') el.removeAttribute('target')
              })
              await locator.click({ timeout })
            } else if (input.action === 'type') {
              if (typeof input.text !== 'string') throw Error('type 必须提供 text 字符串')
              await locator.fill(input.text, { timeout })
              if (input.pressEnter) await locator.press('Enter', { timeout })
            } else if (input.action === 'select') {
              const value = input.value ?? input.text
              if (value === undefined || entry.tagName !== 'select') throw Error('select 需要下拉框引用和 value')
              await locator.selectOption(value, { timeout })
            } else {
              await locator.press(key, { timeout })
            }
          }
          await settlePage(page)
          summary = '动作后最新页面快照'
        }
      }
      await assertAllowedBrowserUrl(page.url())
      const httpStatus = documentStatus.get(page)
      const snap = await extractPageSnapshot(page, httpStatus)
      const guard = gated(snap)
      if (guard) return guard
      await sites.observe(ctx, snap)
      tab.refs = new Map(snap.refs.map((item) => [item.ref, item]))
      const observation = {
        origin: 'external_untrusted' as const,
        url: snap.url,
        text: input.action === 'extract' ? [...snap.headings, ...snap.textBlocks].join('\n') : snap.formatted,
      }
      const failed = (httpStatus ?? 0) >= 400
      const text = wrapUntrustedWebContent(snap.url, observation.text, failed ? `主文档 HTTP ${httpStatus}，无法作为有效观察` : summary)
      const result = failed ? { text } : { text, observation }
      if (input.action !== 'screenshot') return result
      const jpeg = await page.screenshot({ type: 'jpeg', quality: 75, fullPage: false, scale: 'css' })
      return { ...result, image: { data: jpeg.toString('base64'), mimeType: 'image/jpeg' as const } }
    }, signal)
  }

  async function refreshSites() {
    if (!login.busy() && (existsSync(profileDir) || headlessContext))
      await runInPool(async () => sites.refresh(await ensureHeadlessContext()))
    return overview()
  }

  function overview(): BrowserOverview {
    return BrowserOverview.parse({
      sites: listSites(),
      activeTasks,
      queuedTasks: waitQueue.length,
      browserAwake: headlessContext !== null,
      handoffActive: login.busy(),
      handoffSiteKey: login.siteKey(),
    })
  }

  async function shutdown(): Promise<void> {
    shuttingDown = true
    clearIdleTimer()
    for (const item of waitQueue.splice(0)) item.reject(Error('浏览器池已关闭'))
    await login.close()
    await closeHeadlessContext()
  }

  return {
    profileDir,
    overview,
    listSites,
    addSite,
    addCustomSite: addSite,
    removeSite,
    refreshSites,
    handoff: login.handoff,
    verifySite: login.verifySite,
    clearSiteCookies: login.clearSiteCookies,
    async addCookies(cookies: Parameters<BrowserContext['addCookies']>[0]) {
      await runInPool(async () => (await ensureHeadlessContext()).addCookies(cookies))
    },
    executeAction,
    async executeTool(input: BrowserActionInput, signal?: AbortSignal) {
      const result = await executeAction(input, signal)
      return { ...result, snapshot: result.text }
    },
    assertAllowedBrowserUrl,
    assertAllowedWebSocketUrl,
    getBrowserPid: () => headlessPid ?? resolvePersistentBrowserPid(profileDir),
    isAwake: () => headlessContext !== null,
    closeIdleNow: closeHeadlessContext,
    close: shutdown,
    shutdown,
  }
}

export type BrowserService = ReturnType<typeof openBrowserPool>

export function openBrowser({
  db,
  home,
  allowLoopbackForTest,
  ...options
}: {
  db: Database.Database
  home: string
  allowLoopbackForTest?: boolean
} & Omit<BrowserPoolOptions, 'allowLoopbackTest'>) {
  return openBrowserPool(db, home, { ...options, allowLoopbackTest: allowLoopbackForTest })
}
