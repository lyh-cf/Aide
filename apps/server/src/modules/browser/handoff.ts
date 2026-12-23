import type Database from 'better-sqlite3'
import { existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { BrowserContext } from 'playwright-core'
import type { BrowserHandoffInput, BrowserHandoffResult, BrowserSite, BrowserVerifySiteInput } from '@aide/contracts'
import type { siteRegistry } from './auth-detect.js'
import type { browserControl } from './control.js'
import type { BrowserSession } from './session.js'
import type { browserNetwork } from './ssrf.js'
import { settlePage } from './chromium.js'

const PRESET_LOGIN_ENTRY_URLS: Record<string, string> = {
  'bilibili.com': 'https://passport.bilibili.com/login',
  'xiaohongshu.com': 'https://www.xiaohongshu.com/explore',
  'zhihu.com': 'https://www.zhihu.com/signin',
  'github.com': 'https://github.com/login',
}

export function loginHandoff(
  db: Database.Database,
  profileDir: string,
  sites: ReturnType<typeof siteRegistry>,
  network: ReturnType<typeof browserNetwork>,
  control: ReturnType<typeof browserControl>,
  pool: {
    ensureHeadlessContext(): Promise<BrowserContext>
    runInPool<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T>
    getOrCreateTab(ctx: BrowserContext, key: string): Promise<BrowserSession>
    tabs: Map<string, BrowserSession>
    activate(tab: BrowserSession): void
  },
) {
  const { getSiteRow, findOrRegisterSiteForUrl, gatedPages } = sites
  const { assertAllowedBrowserUrl } = network
  function findLive(siteKey: string, target: string, takeover?: boolean) {
    const candidates = [...pool.tabs.values()].filter(tab =>
      tab.info.siteKey === siteKey && !tab.disposed && !tab.page.isClosed(),
    ).sort((a, b) => b.lastUsedAt - a.lastUsedAt)
    const gate = gatedPages.get(siteKey)
    const exact = (tab: BrowserSession) => tab.page.url() === target
    if (takeover === false) return candidates.find(tab => exact(tab) && !tab.activePin && !tab.needsHuman)
    if (takeover === true) return candidates.find(exact)
    return candidates.find(tab => tab.sessionId === gate?.sessionId) ??
      candidates.find(tab => tab.lease || tab.needsHuman || tab.info.gateKind !== 'none') ??
      candidates.find(exact) ?? candidates.find(tab => !tab.activePin)
  }

  async function openTab(site: BrowserSite, target: string, takeover?: boolean) {
    await assertAllowedBrowserUrl(target)
    const ctx = await pool.ensureHeadlessContext()
    const live = findLive(site.siteKey, target, takeover)
    if (live) return live
    const key = takeover === undefined ? `site:${site.siteKey}` : `view:${target}`
    return pool.getOrCreateTab(ctx, pool.tabs.has(key) ? key + ':' + randomUUID() : key)
  }

  async function navigate(tab: BrowserSession, target: string, timeout: number) {
    tab.requestedUrl = target
    tab.clearReferences()
    await tab.page.goto(target, { waitUntil: 'domcontentloaded', timeout })
    await settlePage(tab.page)
    await assertAllowedBrowserUrl(tab.page.url())
  }

  async function handoff(input: BrowserHandoffInput): Promise<BrowserHandoffResult> {
    const found = input.siteKey && sites.getSite(input.siteKey)
    if (!found && !input.url) throw Error('未找到对应的站点记录')
    const url = input.url ? (await assertAllowedBrowserUrl(input.url)).href : undefined
    const site = found || findOrRegisterSiteForUrl(url!, input.label)
    if (url && sites.findSite(url)?.siteKey !== site.siteKey) throw Error('地址与站点不匹配')
    const viewing = Boolean(url && input.takeover === false)
    const target = url ?? gatedPages.get(site.siteKey)?.url ??
      (site.preset ? PRESET_LOGIN_ENTRY_URLS[site.domain] : undefined) ?? site.url
    return pool.runInPool(async () => {
      const tab = await openTab(site, target, url ? input.takeover : undefined)
      return tab.exclusive(async () => {
        if (!tab.lease && !tab.needsHuman && !tab.claiming && !tab.checking) {
          if ((viewing || tab.info.gateKind === 'none') && tab.page.url() !== target) {
            await navigate(tab, target, 20_000)
          }
          await assertAllowedBrowserUrl(tab.page.url())
          const snap = await tab.snapshot()
          if (!viewing && snap.gate.kind === 'none')
            snap.gate = { kind: 'needs_login', reason: '请在分栏中接管页面，完成登录后交还。' }
          if (snap.gate.kind !== 'none') await control.gated(tab, snap, false)
          else {
            tab.update(snap, sites.findSite(snap.url))
            tab.broadcast()
          }
        }
        pool.activate(tab)
        await tab.page.bringToFront().catch(() => {})
        return {
          site: sites.getSite(site.siteKey) ?? site,
          handoffActive: tab.state !== 'AGENT_CONTROL', mode: 'web_panel', sessionId: tab.sessionId,
          message: tab.state === 'AGENT_CONTROL' ? `已在右侧分栏打开 ${site.label}。` :
            `已打开 ${site.label}，请在右侧受控浏览器中点「接管」，完成后点「交还并继续」。`,
        }
      })
    })
  }

  async function verifySite(input: string | BrowserVerifySiteInput, _checkLive?: boolean): Promise<BrowserSite | null> {
    const siteKey = typeof input === 'string' ? input : input.siteKey
    const site = sites.getSite(siteKey)
    if (!site) return null
    const gated = gatedPages.get(siteKey)
    const target = gated?.url ?? site.url
    return pool.runInPool(async () => {
      const tab = await openTab(site, target)
      return tab.exclusive(async () => {
        if (tab.lease || tab.claiming || tab.checking) return sites.getSite(siteKey)
        const url = tab.page.url()
        if (url === 'about:blank' || (gated && !tab.needsHuman && tab.initialGateKind === 'none' && url !== target)) {
          await navigate(tab, target, 12_000)
          if (site.domain === 'xiaohongshu.com') await tab.page.waitForTimeout(1200)
        }
        return control.verify(tab, siteKey)
      })
    })
  }

  async function clearSiteCookies(siteKey: string) {
    const row = getSiteRow(siteKey)
    if (!row) return null
    if (existsSync(profileDir)) {
      await pool.runInPool(async () => {
        const ctx = await pool.ensureHeadlessContext()
        const host = row.preset ? row.domain : new URL(row.url).hostname
        const domains = new Set((await ctx.cookies()).map((cookie) => cookie.domain))
        for (const domain of domains) {
          if (domain === host || domain.endsWith('.' + host) || (domain.startsWith('.') && host.endsWith(domain)))
            await ctx.clearCookies({ domain })
        }
        for (const [key, tab] of pool.tabs) {
          const matching = [tab.page, ...tab.popupStack].filter(page => {
            const target = new URL(page.url()).hostname
            return host === target || target.endsWith(`.${host}`)
          })
          if (!matching.length && tab.initialSiteKey !== siteKey) continue
          pool.tabs.delete(key)
          tab.revoke()
          await Promise.all(matching.map(page =>
            page.evaluate('localStorage.clear(); sessionStorage.clear()').catch(() => {})))
          tab.dispose()
          await tab.page.close().catch(() => {})
        }
      })
    }
    gatedPages.delete(siteKey)
    sites.customAuthCookies.delete(siteKey)
    db.prepare(
      `UPDATE browser_sites SET status='needs_login',pendingReminder=0,pendingReason=NULL,
      cookieCount=0,lastCheckedAt=?,updatedAt=? WHERE siteKey=?`,
    ).run(Date.now(), Date.now(), siteKey)
    return sites.getSite(siteKey)
  }

  return { handoff, verifySite, clearSiteCookies }
}
