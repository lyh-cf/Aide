import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, type BrowserContext, type Page } from 'playwright-core'
import { BrowserOverview, type BrowserSite } from '@aide/contracts'
import type { ProxyLookup } from '../sandbox/index.js'
import { browserNetwork, BrowserGuardError } from './ssrf.js'
import { siteRegistry } from './auth-detect.js'
import {
  bounded,
  forceReapBrowserPid,
  isPidAlive,
  resolvePersistentBrowserPid,
  resolveSystemChromePath,
} from './chromium.js'
import { loginHandoff } from './handoff.js'
import { browserControl } from './control.js'
import { BrowserSession } from './session.js'
import { viewport, type BrowserLivePeer } from './screencast.js'
import {
  normalizeRefId,
  performAction,
  observationResult,
  type BrowserActionInput,
  type BrowserActionResult,
} from './actions.js'
import { wrapUntrustedWebContent } from './snapshot.js'

export type { BrowserActionName, BrowserActionInput, BrowserActionResult } from './actions.js'
export type { BrowserLivePeer } from './screencast.js'
export { BrowserGuardError, resolveSystemChromePath }
export { hasAuthenticatedSession } from './auth-detect.js'
export {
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
const MAX_HARD_TABS = 12

export type BrowserPoolOptions = {
  idleMs?: number
  takeoverWaitTimeoutMs?: number
  takeoverMaxActiveMs?: number
  maxConcurrent?: number
  operationTimeoutMs?: number
  guardTimeoutMs?: number
  closeTimeoutMs?: number
  allowLoopbackTest?: boolean
  lookup?: ProxyLookup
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
  const tabs = new Map<string, BrowserSession>()
  const creating = new Map<string, Promise<BrowserSession>>()
  let activeSessionId: string | null = null
  const documentStatus = new WeakMap<Page, number>()

  let activeTasks = 0
  const waitQueue: {
    resolve: () => void
    reject: (reason: unknown) => void
    cleanup: () => void
  }[] = []
  let idleTimer: ReturnType<typeof setTimeout> | null = null

  let shuttingDown = false

  const network = browserNetwork(allowLoopbackTest, options.lookup, options.guardTimeoutMs)
  const { assertAllowedBrowserUrl, assertAllowedWebSocketUrl, installNetworkGuards } = network
  const sites = siteRegistry(db, allowLoopbackTest)
  const { listSites, addSite, removeSite } = sites
  const control = browserControl(sites, documentStatus, assertAllowedBrowserUrl, options, scheduleIdleSleepIfNeeded)
  const login = loginHandoff(db, profileDir, sites, network, control, {
    runInPool, ensureHeadlessContext, getOrCreateTab, tabs, activate,
  })

  function activate(tab: BrowserSession) {
    activeSessionId = tab.sessionId
    tab.lastUsedAt = Date.now()
  }

  function disposeTabs() {
    for (const tab of tabs.values()) tab.dispose()
    tabs.clear()
    activeSessionId = null
  }

  function idle() {
    return !shuttingDown && !activeTasks && !waitQueue.length && headlessContext &&
      ![...tabs.values()].some((tab) => tab.activePin)
  }

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
  }

  function scheduleIdleSleepIfNeeded() {
    clearIdleTimer()
    if (!idle()) return
    idleTimer = setTimeout(() => {
      idleTimer = null
      if (idle()) {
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
    if (shuttingDown) throw Error('浏览器池已关闭')
    if (headlessContext && headlessPid && !isPidAlive(headlessPid)) {
      await closeHeadlessContext()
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
        viewport,
        locale: 'zh-CN',
        timezoneId: 'Asia/Shanghai',
        args: ['--headless=new', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', '--disable-dev-shm-usage'],
        timeout: Math.max(operationTimeoutMs, 25_000),
      })
      headlessPid = resolvePersistentBrowserPid(profileDir)
      try {
        await installNetworkGuards(ctx)
      } catch (error) {
        await closeContext(ctx, headlessPid)
        headlessPid = null
        throw error
      }
      ctx.on('close', () => {
        if (headlessContext === ctx) {
          headlessContext = null
          headlessPid = null
          disposeTabs()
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

  // Installation failures cannot call closeHeadlessContext: it waits for openingContext itself.
  async function closeContext(ctx: BrowserContext, trackedPid: number | null) {
    const closed = await bounded(ctx.close(), closeTimeoutMs).then(() => true, () => false)
    if (!closed || (trackedPid && isPidAlive(trackedPid))) await forceReapBrowserPid(trackedPid, profileDir)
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
    disposeTabs()
    closingContext = closeContext(ctx, trackedPid).finally(() => {
      closingContext = null
    })
    return closingContext
  }

  function tabClosed(tab: BrowserSession) {
    for (const [key, candidate] of tabs) {
      if (candidate === tab) tabs.delete(key)
    }
    tab.dispose()
    scheduleIdleSleepIfNeeded()
  }

  async function getOrCreateTab(ctx: BrowserContext, key: string) {
    const existing = tabs.get(key)
    if (existing?.healthy) return existing
    if (existing) tabClosed(existing)
    const pending = creating.get(key)
    if (pending) return pending
    const opening = (async () => {
      const count = tabs.size + creating.size
      if (count >= MAX_CACHED_TABS) {
        const evict = [...tabs].filter(([, tab]) => !tab.activePin)
          .sort(([, a], [, b]) => Number(a.needsHuman) - Number(b.needsHuman) || a.lastUsedAt - b.lastUsedAt)
          .slice(0, count - MAX_CACHED_TABS + 1)
        if (count - evict.length >= MAX_HARD_TABS) throw Error('受控浏览器繁忙，请关闭不再使用的分栏后重试。')
        await Promise.all(evict.map(([key, tab]) => {
          tabs.delete(key)
          tab.dispose()
          return tab.page.close().catch(() => {})
        }))
      }
      let context = ctx
      const page = await context.newPage().catch(async () => {
        await closeHeadlessContext()
        context = await ensureHeadlessContext()
        return context.newPage()
      })
      const tab = new BrowserSession(page, {
        timeout: Math.min(operationTimeoutMs, 15_000), documentStatus,
        guardPage: page => network.guardPage(context, page),
        validate: assertAllowedBrowserUrl, findSite: sites.findSite, closed: tabClosed,
      })
      await network.guardPage(context, page)
      if (!tab.healthy) throw Error('浏览器页面已关闭，请重试。')
      tabs.set(key, tab)
      return tab
    })()
    creating.set(key, opening)
    try {
      return await opening
    } finally {
      creating.delete(key)
    }
  }

  function gateResult(site: BrowserSite, fallback: boolean): BrowserActionResult {
    const kind = site.status === 'verification_required' ? 'verification_required' : 'needs_login'
    const title = kind === 'verification_required' ? '人工验证' : '登录'
    const text = fallback
      ? '已保留待处理页面。本轮禁止重试此站点，请立即使用 web_search 或 fetch_page 查询公开资料，先交付保底结果。'
      : '请在右侧受控浏览器分栏点「接管」，完成后点「交还并继续」。'
    return {
      text: text + '\n' + wrapUntrustedWebContent(site.url, `${site.label} 需要${title}。`),
      gated: { site, kind, mode: fallback ? 'remote_fallback' : 'desktop_handoff' },
      handoffActive: !fallback,
    }
  }

  async function thumbnail(tab: BrowserSession) {
    if (tab.state !== 'AGENT_CONTROL' || tab.info.gateKind !== 'none') return
    try {
      const jpeg = await tab.page.screenshot({
        type: 'jpeg', quality: 25, scale: 'css', timeout: 1200,
        mask: [tab.page.locator('input,textarea,[contenteditable],iframe,canvas,video')],
      })
      if (jpeg.length > 72_000 || tab.info.url !== tab.page.url()) return
      const { gate } = await tab.snapshot()
      if (gate.kind === 'none') return 'data:image/jpeg;base64,' + jpeg.toString('base64')
    } catch {}
  }

  type Pause = { waiting: Promise<boolean>; tab: BrowserSession; page: Page; site: BrowserSite }
  async function executeAction(
    input: BrowserActionInput, signal?: AbortSignal, waitForHuman = true,
  ): Promise<BrowserActionResult> {
    const requested = input.sessionKey ?? 'default'
    const key = tabs.get(requested)?.waiting && requested.startsWith('topic:') ? requested+':alt:'+randomUUID() : requested
    if (input.action === 'open' && !input.url?.trim()) throw Error('browser open 动作必须提供 url')
    const target = input.url ? await assertAllowedBrowserUrl(input.url.trim()) : undefined
    const outcome = await runInPool<BrowserActionResult | Pause>(async (operation) => {
      const ctx = await ensureHeadlessContext()
      const previous = tabs.get(key)
      const sameRequest = (tab: BrowserSession) => target &&
        (target.href === tab.requestedUrl || target.href === tab.info.url)
      if (previous?.needsHuman && !previous.waiting && input.action === 'open' && !sameRequest(previous)) {
        tabs.delete(key)
        tabs.set(previous.sessionId, previous)
      }
      const tab = await getOrCreateTab(ctx, key)
      return tab.exclusive(async () => {
        operation.throwIfAborted()
        activate(tab)
        if (tab.state !== 'AGENT_CONTROL' || tab.claiming || tab.checking || tab.waiting) {
          const site = sites.getSite(tab.initialSiteKey ?? tab.info.siteKey)
          if (site && waitForHuman && !input.unattended && tab.state === 'NEEDS_HUMAN' &&
              !tab.claiming && !tab.checking && !tab.waiting && tab.info.gateKind !== 'none' &&
              ((input.action === 'open' && sameRequest(tab)) || input.action === 'request_human_takeover')) {
            tab.controlEpoch++
            input.onActivity?.(tab.activity('等待人工接管'))
            return { waiting: control.wait(tab, signal), tab, page: tab.page, site }
          }
          input.onActivity?.(tab.activity('等待人工操作'))
          if (site && input.unattended) return gateResult(site, true)
          return { handoffActive: true, text: '页面正在等待人工操作，请先使用 web_search 或 fetch_page 查询公开资料。' }
        }
        if (target && input.action === 'open') {
          tab.requestedUrl = target.href
          const site = sites.findSite(target.href)
          input.onActivity?.({
            sessionId: tab.sessionId, url: target.href, domain: target.host, siteLabel: site?.label ?? target.host,
            title: '', controlEpoch: tab.controlEpoch, controlState: tab.state, actionLabel: '正在打开页面',
            gateKind: 'none', gateReason: null,
          })
        } else input.onActivity?.(tab.activity('正在查看页面'))
        const before = tab.page.url()
        // Preserve what the model saw, even if a scroll or snapshot precedes the first click.
        // After an explicit open, the next action starts from the newly opened document.
        tab.beginBatch(input.action === 'open' ? undefined : input.batchKey)
        tab.onNavigation = input.onNavigation
        const action = await performAction(tab, input, assertAllowedBrowserUrl, operationTimeoutMs)
          .finally(() => { tab.onNavigation = undefined })
        if ('text' in action) {
          input.onActivity?.(tab.activity(action.blockedIrreversible ? '已拦截敏感操作' : '操作未完成'))
          return action
        }
        const { snap, summary } = action
        // A later link click is a separate navigation, not a redirect from the last open.
        if (input.action !== 'open' && snap.url !== before) tab.requestedUrl = undefined
        if (snap.gate.kind !== 'none') {
          const site = await control.gated(tab, snap, Boolean(input.unattended))
          input.onActivity?.(tab.activity(input.unattended ? '已改用公开搜索' : '等待人工接管'))
          if (input.unattended || !waitForHuman) return gateResult(site, Boolean(input.unattended))
          return { waiting: control.wait(tab, signal), tab, page: tab.page, site }
        }
        tab.update(snap, sites.findSite(snap.url))
        tab.broadcast()
        await sites.observe(ctx, snap)
        const result = await observationResult(tab, input, snap, summary, documentStatus.get(tab.page))
        if (action.staleRef) result.staleRef = true
        if (input.onActivity) {
          const preview = result.observation && input.action === 'open' && !snap.hasLoggedInIndicator
            ? await thumbnail(tab) : undefined
          input.onActivity(tab.activity(result.observation ? '已读取页面' : '页面无法读取', preview))
        }
        return result
      })
    }, signal)
    if (!('waiting' in outcome)) return outcome

    if(input.deferGate) {
      const result=handback(outcome,{...input,onActivity:undefined,onWaiting:undefined})
        .catch(()=>gateResult(outcome.site,true))
      const pinned=outcome.tab.waiting
      return {...gateResult(outcome.site,false),handback:{result,cancel:()=>pinned?.finish(false)}}
    }
    return handback(outcome,input,signal)
  }
  async function handback(outcome:Pause,input:BrowserActionInput,signal?:AbortSignal) {
    const { waiting, page, tab, site } = outcome
    input.onWaiting?.(true)
    let cleared: boolean
    try {
      cleared = await waiting
    } finally {
      input.onWaiting?.(false)
    }
    signal?.throwIfAborted()
    if (!cleared) {
      input.onActivity?.(tab.activity('已改用公开搜索'))
      return gateResult(site, true)
    }
    return runInPool(() => tab.exclusive(async () => {
      if (tab.page !== page || tab.state !== 'AGENT_CONTROL' || tab.claiming) return gateResult(site, true)
      await assertAllowedBrowserUrl(page.url())
      const snap = await tab.snapshot(page, input.action !== 'extract')
      if (snap.gate.kind !== 'none') {
        const blocked = await control.gated(tab, snap, false)
        input.onActivity?.(tab.activity('仍需验证，已改用公开搜索'))
        return gateResult(blocked, true)
      }
      tab.update(snap, sites.findSite(snap.url))
      tab.broadcast()
      input.onActivity?.(tab.activity('已交还并继续'))
      return observationResult(tab, input, snap, '人工操作后已从同一页面继续读取', documentStatus.get(page))
    }), signal)
  }

  async function refreshSites() {
    if (existsSync(profileDir) || headlessContext)
      await runInPool(async () => sites.refresh(await ensureHeadlessContext()))
    return overview()
  }

  function overview(): BrowserOverview {
    const sessions = [...tabs.values()].filter((tab) => tab.healthy).map((tab) => tab.summary())
    const handoff = sessions.find((session) => session.controlState !== 'AGENT_CONTROL')
    return BrowserOverview.parse({
      sessions,
      activeSessionId: sessions.some((session) => session.sessionId === activeSessionId) ? activeSessionId : null,
      sites: listSites(),
      activeTasks,
      queuedTasks: waitQueue.length,
      browserAwake: headlessContext !== null,
      handoffActive: Boolean(handoff),
      handoffSiteKey: handoff?.siteKey ?? null,
    })
  }

  async function shutdown(): Promise<void> {
    shuttingDown = true
    clearIdleTimer()
    for (const item of waitQueue.splice(0)) item.reject(Error('浏览器池已关闭'))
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
    connectLive(peer: BrowserLivePeer) {
      return control.connect(peer, (id) => [...tabs.values()].find((tab) => tab.sessionId === id))
    },
    handoff: login.handoff,
    verifySite: login.verifySite,
    clearSiteCookies: login.clearSiteCookies,
    async addCookies(cookies: Parameters<BrowserContext['addCookies']>[0]) {
      await runInPool(async () => (await ensureHeadlessContext()).addCookies(cookies))
    },
    executeAction,
    async inspectActionTarget(
      sessionKey: string | undefined,
      input: Pick<BrowserActionInput, 'action' | 'ref' | 'key' | 'text' | 'pressEnter'>,
    ) {
      const tab = tabs.get(sessionKey ?? 'default')
      if (!tab?.healthy || tab.page.url() === 'about:blank') return null
      const key = input.key ?? input.text ?? ''
      const focusedRef = input.action === 'press' && !input.ref
        ? [...tab.references.values()].find((item) => item.focused)?.ref
        : undefined
      const refId = normalizeRefId(input.ref ?? focusedRef)
      const entry = refId ? tab.references.get(refId) : undefined
      let formSubmitLabel: string | null = null
      if (entry?.handle && (input.pressEnter || (input.action === 'press' && key === 'Enter'))) {
        formSubmitLabel = await entry.handle
          .evaluate((el) => {
            const form = el.closest('form')
            const btn = form?.querySelector('button:not([type]), [type=submit]')
            return btn?.textContent?.replace(/\s+/g, ' ').trim().slice(0, 120) ?? null
          })
          .catch(() => null)
      }
      return {
        url: tab.info.url || tab.page.url(),
        title: tab.info.title,
        hasLoggedInIndicator: tab.hasLoggedInIndicator,
        ...(entry
          ? {
              role: entry.role,
              tagName: entry.tagName,
              label: entry.label,
              inputType: entry.inputType,
              href: entry.href,
            }
          : {}),
        ...(formSubmitLabel ? { formSubmitLabel } : {}),
      }
    },
    endBatch(key: string) {
      for (const tab of tabs.values()) tab.endBatch(key)
    },
    async executeTool(input: BrowserActionInput, signal?: AbortSignal) {
      const result = await executeAction(input, signal, Boolean(input.onWaiting))
      return { ...result, snapshot: result.text }
    },
    assertAllowedBrowserUrl,
    assertAllowedWebSocketUrl,
    getBrowserPid: () => headlessPid ?? resolvePersistentBrowserPid(profileDir),
    isAwake: () => headlessContext !== null,
    async closeIdleNow() {
      if (idle()) await closeHeadlessContext()
    },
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
