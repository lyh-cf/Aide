import type Database from 'better-sqlite3'
import { isIP } from 'node:net'
import type { BrowserContext, Cookie } from 'playwright-core'
import { BrowserSite, type BrowserAddSiteInput, type BrowserGateKind, type BrowserSiteStatus } from '@aide/contracts'
import { BrowserGuardError, isLoopbackHost } from './ssrf.js'
import type { ExtractedPageSnapshot } from './snapshot.js'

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

function extractRootDomain(hostname: string): string {
  const bare = hostname
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .trim()
    .toLowerCase()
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

function belongsToSite(row: BrowserSiteRow, url: URL) {
  const host = url.hostname.toLowerCase()
  return row.preset ? host === row.domain || host.endsWith(`.${row.domain}`) : new URL(row.url).origin === url.origin
}

export function hasAuthenticatedSession(
  site: Pick<BrowserSiteRow, 'domain' | 'preset'>,
  cookies: Pick<Cookie, 'name' | 'value' | 'domain' | 'expires'>[],
  indicator: boolean,
  verifying = false,
) {
  if (!site.preset) return verifying && indicator
  const valid = cookies.filter((c) => {
    const domain = c.domain.replace(/^\./, '').toLowerCase()
    return (
      (domain === site.domain || domain.endsWith(`.${site.domain}`)) &&
      (c.expires === -1 || c.expires > Date.now() / 1000) &&
      Boolean(c.value.trim())
    )
  })
  const has = (name: string, value?: string) =>
    valid.some((c) => c.name === name && (value === undefined || c.value === value))
  switch (site.domain) {
    case 'bilibili.com':
      return has('SESSDATA') || (has('bili_jct') && has('DedeUserID'))
    case 'xiaohongshu.com':
      return has('web_session') && indicator
    case 'zhihu.com':
      return has('z_c0')
    case 'github.com':
      return has('user_session') || has('logged_in', 'yes')
    default:
      return false
  }
}

function authLike(cookie: Cookie) {
  return Boolean(cookie.value.trim()) && (cookie.expires === -1 || cookie.expires > Date.now() / 1000) &&
    /auth|session|token|logged[_-]?in|member|(?:^|[_.-])sid$/i.test(cookie.name) &&
    !/csrf|xsrf|anonymous|guest|captcha|risk|challenge|clearance|verify/i.test(cookie.name)
}

function hasAuthLikeCookie(cookies: Cookie[], established?: Set<string>) {
  return cookies.some(cookie => authLike(cookie) && (!established || established.has(cookie.name)))
}

export function siteRegistry(db: Database.Database, allowLoopbackTest: boolean) {
  const gatedPages = new Map<string, { url: string; sessionId?: string }>()
  const customAuthCookies = new Map<string, Set<string>>()
  function listSiteRows(): BrowserSiteRow[] {
    if (!db.open) return []
    return db
      .prepare('SELECT * FROM browser_sites ORDER BY preset DESC, pendingReminder DESC, updatedAt DESC, siteKey ASC')
      .all() as BrowserSiteRow[]
  }

  function getSiteRow(siteKey: string): BrowserSiteRow | undefined {
    if (!db.open) return undefined
    return db.prepare('SELECT * FROM browser_sites WHERE siteKey = ?').get(siteKey) as BrowserSiteRow | undefined
  }

  function listSites(): BrowserSite[] {
    return listSiteRows().map(parseSiteRow)
  }

  function findSite(rawUrl: string) {
    const url = new URL(rawUrl)
    const row = listSiteRows().find((r) => belongsToSite(r, url))
    return row && parseSiteRow(row)
  }

  function findOrRegisterSiteForUrl(rawUrl: string, preferredLabel?: string): BrowserSite {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.toLowerCase()
    const alias = PRESET_ALIAS_DOMAINS[extractRootDomain(host)]
    const matched = listSiteRows().find((row) => belongsToSite(row, parsed) || (alias && alias === row.siteKey))
    if (matched) return parseSiteRow(matched)
    const rootDomain = parsed.host
    const siteKey = rootDomain
      .replace(/[^a-z0-9._:-]/gi, '-')
      .toLowerCase()
      .slice(0, 100)
    const existing = getSiteRow(siteKey)
    if (existing) {
      if (!belongsToSite(existing, parsed)) throw new BrowserGuardError('已有同名站点，无法跨来源复用登录态')
      return parseSiteRow(existing)
    }
    const now = Date.now()
    const label = preferredLabel?.trim() || rootDomain
    const homeUrl = preferredLabel !== undefined ? parsed.href : parsed.origin
    const site = BrowserSite.parse({
      siteKey, label, domain: rootDomain, url: homeUrl, preset: false,
      status: 'needs_login', pendingReminder: false, pendingReason: null,
      cookieCount: 0, lastCheckedAt: now, updatedAt: now,
    })
    db.prepare(
      `INSERT INTO browser_sites(siteKey,label,domain,url,preset,status,pendingReminder,pendingReason,cookieCount,lastCheckedAt,updatedAt)
       VALUES(?,?,?,?,0,'needs_login',0,NULL,0,?,?)`,
    ).run(site.siteKey, site.label, site.domain, site.url, now, now)
    return site
  }

  function recordSiteGate(
    rawUrl: string,
    gate: { kind: 'needs_login' | 'verification_required'; reason: string },
    unattended: boolean,
    sessionId?: string,
  ): BrowserSite {
    const site = findOrRegisterSiteForUrl(rawUrl)
    gatedPages.set(site.siteKey, { url: rawUrl, sessionId })
    const now = Date.now()
    const action = gate.kind === 'verification_required' ? '完成人工验证' : '重新登录'
    const pendingReason = unattended
      ? `待回电脑${action} ${site.label}：${gate.reason}（本轮已改用公开搜索）`
      : `请为 ${site.label} ${action}：${gate.reason}`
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

  async function clearGate(
    ctx: BrowserContext, snap: ExtractedPageSnapshot, siteKey: string,
    initialGateKind: BrowserGateKind, initialCookies?: Set<string>,
  ) {
    const row = getSiteRow(siteKey)
    if (!row) return
    if (!belongsToSite(row, new URL(snap.url))) throw new BrowserGuardError('请返回原站点完成验证。')
    const cookies = await ctx.cookies(snap.url)
    const established = cookies.filter(cookie => authLike(cookie) &&
      (snap.hasLoggedInIndicator || (initialGateKind === 'needs_login' && initialCookies && !initialCookies.has(cookie.name))))
    const signedIn = row.preset
      ? hasAuthenticatedSession(row, cookies, snap.hasLoggedInIndicator, true)
      : snap.hasLoggedInIndicator || established.length > 0
    if (!row.preset) customAuthCookies.set(siteKey, new Set(established.map(c => c.name)))
    const now = Date.now()
    db.prepare(
      `UPDATE browser_sites SET cookieCount=?,lastCheckedAt=?,updatedAt=?,
      status=?,pendingReminder=0,pendingReason=NULL WHERE siteKey=?`,
    ).run(cookies.length, now, now, signedIn ? 'logged_in' : 'needs_login', siteKey)
    gatedPages.delete(siteKey)
    return parseSiteRow(getSiteRow(siteKey)!)
  }

  async function observe(ctx: BrowserContext, snap: ExtractedPageSnapshot) {
    if (!db.open) return
    const url = new URL(snap.url)
    const row = listSiteRows().find((r) => belongsToSite(r, url))
    if (!row) return
    const cookies = await ctx.cookies(snap.url)
    const signedIn = hasAuthenticatedSession(row, cookies, snap.hasLoggedInIndicator)
    const now = Date.now()
    if (signedIn && !row.pendingReminder) {
      db.prepare(
        `UPDATE browser_sites SET cookieCount=?,lastCheckedAt=?,updatedAt=?,
        status='logged_in',pendingReminder=0,pendingReason=NULL WHERE siteKey=?`,
      ).run(cookies.length, now, now, row.siteKey)
      gatedPages.delete(row.siteKey)
    } else {
      const revoke = row.preset || (!snap.hasLoggedInIndicator && !hasAuthLikeCookie(cookies, customAuthCookies.get(row.siteKey)))
      db.prepare(
        `UPDATE browser_sites SET cookieCount=?,lastCheckedAt=?,updatedAt=?,
        status=CASE WHEN ? AND status='logged_in' THEN 'needs_login' ELSE status END WHERE siteKey=?`,
      ).run(cookies.length, now, now, Number(revoke), row.siteKey)
    }
  }

  async function refresh(ctx: BrowserContext) {
    for (const row of listSiteRows()) {
      const cookies = await ctx.cookies(row.url)
      const authenticated = hasAuthenticatedSession(row, cookies, row.status === 'logged_in')
      const revoke = row.preset ? !authenticated : !hasAuthLikeCookie(cookies, customAuthCookies.get(row.siteKey))
      db.prepare(
        `UPDATE browser_sites SET cookieCount=?, lastCheckedAt=?,
        status=CASE WHEN ? AND status='logged_in' THEN 'needs_login' ELSE status END WHERE siteKey=?`,
      ).run(cookies.length, Date.now(), Number(revoke), row.siteKey)
    }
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
    if (parsed.username || parsed.password) throw new BrowserGuardError('禁止在站点地址中携带凭据')
    if (!host) throw new BrowserGuardError('站点域名无效')
    if (isLoopbackHost(host) && !allowLoopbackTest) {
      throw new BrowserGuardError('禁止添加本机回环地址作为外部站点')
    }
    return findOrRegisterSiteForUrl(parsed.toString(), input.label ?? '')
  }

  function removeSite(siteKey: string): boolean {
    const row = getSiteRow(siteKey)
    if (!row || row.preset) return false
    db.prepare('DELETE FROM browser_sites WHERE siteKey = ? AND preset = 0').run(siteKey)
    gatedPages.delete(siteKey)
    customAuthCookies.delete(siteKey)
    return true
  }

  return {
    addSite,
    findSite,
    clearGate,
    removeSite,
    listSites,
    getSiteRow,
    findOrRegisterSiteForUrl,
    recordSiteGate,
    gatedPages,
    customAuthCookies,
    observe,
    refresh,
    getSite(key: string) {
      const row = getSiteRow(key)
      return row ? parseSiteRow(row) : null
    },
  }
}
