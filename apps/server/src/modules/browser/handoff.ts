import type Database from 'better-sqlite3'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readlinkSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, type BrowserContext, type Page } from 'playwright-core'
import type { BrowserHandoffInput, BrowserHandoffResult, BrowserSite, BrowserVerifySiteInput } from '@aide/contracts'
import { hasAuthenticatedSession, type siteRegistry } from './auth-detect.js'
import type { browserNetwork } from './ssrf.js'
import { extractPageSnapshot } from './snapshot.js'

const PRESET_LOGIN_ENTRY_URLS: Record<string, string> = {
  'bilibili.com': 'https://passport.bilibili.com/login',
  'xiaohongshu.com': 'https://www.xiaohongshu.com/explore',
  'zhihu.com': 'https://www.zhihu.com/signin',
  'github.com': 'https://github.com/login',
}

function bringProcessToFrontOnMac(pid: number | null) {
  if (process.platform !== 'darwin' || !pid || pid <= 1) return
  try {
    execFileSync(
      'osascript',
      ['-e', `tell application "System Events" to set frontmost of first process whose unix id is ${pid} to true`],
      { timeout: 1500, stdio: 'ignore' },
    )
  } catch {}
}

async function openSiteLoginModalIfNeeded(page: Page, domain: string) {
  try {
    await settlePage(page)
    if (domain === 'bilibili.com') {
      if (new URL(page.url()).hostname === 'passport.bilibili.com') return
      const loginBtn = page.locator('.header-login-entry, .go-login-btn').first()
      if ((await loginBtn.count()) > 0) await loginBtn.click({ timeout: 2500 }).catch(() => {})
      return
    }
    if (domain === 'xiaohongshu.com') {
      const hasDialog = await page
        .locator('.login-container, [class*="login-modal"], [role="dialog"]')
        .first()
        .isVisible()
        .catch(() => false)
      const hasProfile = await page
        .locator('a[href*="/user/profile/"]')
        .first()
        .isVisible()
        .catch(() => false)
      if (!hasDialog && !hasProfile) {
        const btn = page.locator('#login-btn, .login-btn, button:has-text("登录")').first()
        if ((await btn.count()) > 0) await btn.click({ timeout: 2500 }).catch(() => {})
      }
    }
  } catch {}
}

export function resolveSystemChromePath(): string | undefined {
  const bundled = chromium.executablePath()
  if (bundled && existsSync(bundled)) return bundled
  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable']
  return candidates.find((candidate) => existsSync(candidate))
}

export async function settlePage(page: Page): Promise<void> {
  await Promise.race([
    page.waitForLoadState('load').catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 700)),
  ])
  await page.waitForTimeout(120).catch(() => {})
}

export function resolvePersistentBrowserPid(profileDir: string): number | null {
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

export function isPidAlive(pid: number): boolean {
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

export async function forceReapBrowserPid(pid: number | null, profileDir: string): Promise<void> {
  const owner = resolvePersistentBrowserPid(profileDir)
  if (owner && owner !== pid) return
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
  const current = resolvePersistentBrowserPid(profileDir)
  if (current && (current !== pid || isPidAlive(current))) return
  for (const lockName of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try {
      rmSync(join(profileDir, lockName), { force: true })
    } catch {}
  }
}

export function loginHandoff(
  db: Database.Database,
  profileDir: string,
  closeTimeoutMs: number,
  sites: ReturnType<typeof siteRegistry>,
  network: ReturnType<typeof browserNetwork>,
  pool: {
    allowLoopbackTest?: boolean
    closeHeadlessContext(): Promise<void>
    ensureHeadlessContext(): Promise<BrowserContext>
    runInPool<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T>
    tabs: Map<string, { page: Page }>
    shuttingDown(): boolean
  },
) {
  const { getSiteRow, findOrRegisterSiteForUrl, gatedPages } = sites
  const { assertAllowedBrowserUrl, installNetworkGuards } = network
  const headlessHandoff = Boolean(pool.allowLoopbackTest && process.env.AIDE_FORCE_HEADED_HANDOFF !== '1')
  let activeHandoff: { siteKey: string; pid: number | null; ctx: BrowserContext; close(): Promise<void> } | null = null
  let opening: Promise<BrowserHandoffResult> | null = null

  async function launch(input: BrowserHandoffInput): Promise<BrowserHandoffResult> {
    const found = input.siteKey && sites.getSite(input.siteKey)
    if (!found && !input.url) throw Error('未找到对应的站点记录')
    if (input.url) await assertAllowedBrowserUrl(input.url)
    const site = found || findOrRegisterSiteForUrl(input.url!, input.label)
    const targetUrl =
      input.url ??
      gatedPages.get(site.siteKey) ??
      (site.preset ? PRESET_LOGIN_ENTRY_URLS[site.domain] : undefined) ??
      site.url
    await assertAllowedBrowserUrl(targetUrl)
    if (activeHandoff) {
      activeHandoff.siteKey = site.siteKey
      const page = activeHandoff.ctx.pages()[0] ?? (await activeHandoff.ctx.newPage())
      const curUrl = page.url()
      if (!curUrl || curUrl === 'about:blank' || curUrl !== targetUrl) {
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 })
      }
      if (!headlessHandoff) {
        await openSiteLoginModalIfNeeded(page, site.domain)
        await page.bringToFront().catch(() => {})
        bringProcessToFrontOnMac(activeHandoff.pid)
      }
      return {
        site,
        handoffActive: true,
        mode: 'headed',
        message: `已打开 ${site.label} 扫码登录页，扫码成功后将自动保存登录态并关闭窗口。`,
      }
    }
    await pool.closeHeadlessContext()
    if (pool.shuttingDown()) throw Error('浏览器池已关闭')
    mkdirSync(profileDir, { recursive: true, mode: 0o700 })
    const executablePath = resolveSystemChromePath()
    const headedCtx = await chromium.launchPersistentContext(profileDir, {
      headless: headlessHandoff,
      serviceWorkers: 'block',
      ...(executablePath ? { executablePath } : {}),
      chromiumSandbox: true,
      acceptDownloads: false,
      viewport: headlessHandoff ? { width: 1280, height: 800 } : null,
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      args: ['--no-first-run', '--no-default-browser-check'],
      timeout: 20_000,
    })
    const headedPid = resolvePersistentBrowserPid(profileDir)
    let autoWatchTimer: ReturnType<typeof setInterval> | null = null
    let autoPolling = false
    const clearAutoWatch = () => {
      if (autoWatchTimer) {
        clearInterval(autoWatchTimer)
        autoWatchTimer = null
      }
    }
    const handle = {
      ctx: headedCtx,
      pid: headedPid,
      siteKey: site.siteKey,
      async close() {
        clearAutoWatch()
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
      clearAutoWatch()
      if (activeHandoff === handle) {
        activeHandoff = null
      }
    })
    activeHandoff = handle
    try {
      await installNetworkGuards(headedCtx)
      // On macOS the browser process can outlive its last window and keep the profile locked.
      const watch = (tab: Page) =>
        tab.once('close', () => {
          if (activeHandoff === handle && !headedCtx.pages().length) void headedCtx.close().catch(() => {})
        })
      headedCtx.pages().forEach(watch)
      headedCtx.on('page', watch)
      const page = headedCtx.pages()[0] ?? (await headedCtx.newPage())
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 })
      if (!headlessHandoff) {
        await openSiteLoginModalIfNeeded(page, site.domain)
        await page.bringToFront().catch(() => {})
        bringProcessToFrontOnMac(headedPid)
        autoWatchTimer = setInterval(() => {
          if (autoPolling || activeHandoff !== handle || !db.open) return
          autoPolling = true
          void (async () => {
            try {
              const row = getSiteRow(handle.siteKey)
              if (!row) return
              const cookies = await headedCtx.cookies(row.url)
              let indicator = false
              const livePage = headedCtx.pages()[0]
              if (livePage && !livePage.isClosed()) {
                const snap = await extractPageSnapshot(livePage).catch(() => null)
                indicator = Boolean(snap?.hasLoggedInIndicator)
              }
              if (hasAuthenticatedSession(row, cookies, indicator, true)) {
                const now = Date.now()
                db.prepare(
                  `UPDATE browser_sites SET cookieCount=?,lastCheckedAt=?,updatedAt=?,
                   status='logged_in',pendingReminder=0,pendingReason=NULL WHERE siteKey=?`,
                ).run(cookies.length, now, now, row.siteKey)
                gatedPages.delete(row.siteKey)
                await new Promise((r) => setTimeout(r, 450))
                await handle.close()
              }
            } catch {
            } finally {
              autoPolling = false
            }
          })()
        }, 1500)
        autoWatchTimer.unref?.()
      }
    } catch (cause) {
      await handle.close()
      throw cause
    }
    return {
      site,
      handoffActive: true,
      mode: 'headed',
      message: `已打开 ${site.label} 扫码登录页，扫码成功后将自动保存登录态并关闭窗口。`,
    }
  }

  async function handoff(input: BrowserHandoffInput) {
    if (pool.shuttingDown() || opening) throw Error('受控浏览器正在切换窗口')
    opening = launch(input)
    try {
      return await opening
    } finally {
      opening = null
    }
  }

  async function verifySite(input: string | BrowserVerifySiteInput, _checkLive?: boolean): Promise<BrowserSite | null> {
    const siteKey = typeof input === 'string' ? input : input.siteKey
    const row = getSiteRow(siteKey)
    if (!row) return null
    await opening
    const checkUrl = gatedPages.get(siteKey) ?? row.url
    await assertAllowedBrowserUrl(checkUrl)
    await pool.runInPool(async () => {
      const ctx = activeHandoff?.ctx ?? (await pool.ensureHeadlessContext())
      const page = await ctx.newPage()
      try {
        const response = await page.goto(checkUrl, { waitUntil: 'domcontentloaded', timeout: 12_000 })
        await settlePage(page)
        if (row.domain === 'xiaohongshu.com') {
          await page.waitForTimeout(1200).catch(() => {})
        }
        await assertAllowedBrowserUrl(page.url())
        const snap = await extractPageSnapshot(page, response?.status())
        if (snap.gate.kind !== 'none') {
          db.prepare(
            `UPDATE browser_sites SET status=?,pendingReminder=1,pendingReason=?,
            lastCheckedAt=?,updatedAt=? WHERE siteKey=?`,
          ).run(snap.gate.kind, snap.gate.reason, Date.now(), Date.now(), siteKey)
        } else if (!response?.ok()) {
          throw Error('站点当前无法验证登录状态')
        } else {
          await sites.observe(ctx, snap, siteKey)
        }
      } finally {
        await page.close().catch(() => {})
      }
    })
    const result = sites.getSite(siteKey)
    if (result?.status === 'logged_in' && activeHandoff?.siteKey === siteKey) await activeHandoff.close()
    return result
  }

  async function clearSiteCookies(siteKey: string) {
    const row = getSiteRow(siteKey)
    if (!row) return null
    await opening
    if (activeHandoff?.siteKey === siteKey) await activeHandoff.close()
    if (existsSync(profileDir)) {
      await pool.runInPool(async () => {
        const ctx = activeHandoff?.ctx ?? (await pool.ensureHeadlessContext())
        const host = row.preset ? row.domain : new URL(row.url).hostname
        // A leading dot denotes a domain cookie. Leave host-only parent and sibling cookies alone.
        const domains = new Set((await ctx.cookies()).map((cookie) => cookie.domain))
        for (const domain of domains) {
          if (domain === host || domain.endsWith('.' + host) || (domain.startsWith('.') && host.endsWith(domain)))
            await ctx.clearCookies({ domain })
        }
        for (const [key, tab] of pool.tabs) {
          if (tab.page.isClosed()) {
            pool.tabs.delete(key)
            continue
          }
          const target = new URL(tab.page.url()).hostname
          if (host !== target && !target.endsWith(`.${host}`)) continue
          await tab.page.evaluate('localStorage.clear(); sessionStorage.clear()').catch(() => {})
          pool.tabs.delete(key)
          await tab.page.close().catch(() => {})
        }
      })
    }
    gatedPages.delete(siteKey)
    db.prepare(
      `UPDATE browser_sites SET status='needs_login',pendingReminder=0,pendingReason=NULL,
      cookieCount=0,lastCheckedAt=?,updatedAt=? WHERE siteKey=?`,
    ).run(Date.now(), Date.now(), siteKey)
    return sites.getSite(siteKey)
  }

  return {
    handoff,
    verifySite,
    clearSiteCookies,
    siteKey: () => activeHandoff?.siteKey ?? null,
    busy: () => Boolean(opening || activeHandoff),
    async close() {
      await opening?.catch(() => {})
      await activeHandoff?.close()
    },
  }
}
