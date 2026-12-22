import type { BrowserActivity, BrowserSite } from '@aide/contracts'
import type { Locator, Page } from 'playwright-core'
import { settlePage } from './chromium.js'
import type { BrowserSession } from './session.js'
import {
  detectIrreversibleAction, wrapUntrustedWebContent,
  type ExtractedPageSnapshot, type SnapshotRefEntry,
} from './snapshot.js'

export type BrowserActionName =
  'open' | 'snapshot' | 'click' | 'type' | 'scroll' | 'screenshot' | 'press' | 'select' | 'wait' | 'extract' | 'request_human_takeover'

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
  reason?: string
  onActivity?: (activity: BrowserActivity) => void
  onWaiting?: (waiting: boolean) => void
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

export async function performAction(
  tab: BrowserSession, input: BrowserActionInput,
  assertAllowedBrowserUrl: (url: string) => Promise<URL>,
  operationTimeoutMs: number,
): Promise<{ snap: ExtractedPageSnapshot; summary: string } | BrowserActionResult> {
  let { page } = tab
  let summary = '当前页面最新语义快照'
  if (input.action === 'open' || (input.action === 'request_human_takeover' && input.url && page.url() === 'about:blank')) {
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
        const fresh = await page.context().newPage()
        await tab.replacePage(fresh)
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
      const fresh = await page.context().newPage()
      await tab.replacePage(fresh)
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
      const before = await tab.snapshot(page)
      if (before.gate.kind !== 'none') return { snap: before, summary }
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
  page = tab.page
  await assertAllowedBrowserUrl(page.url())
  const snap = await tab.snapshot(page)
  if (input.action === 'request_human_takeover' && snap.gate.kind === 'none') {
    const reason = input.reason?.trim().slice(0, 300) || '页面需要你手动验证'
    snap.gate = { kind: 'verification_required', reason }
  }
  return { snap, summary }
}

export async function observationResult(
  tab: BrowserSession, input: BrowserActionInput, snap: ExtractedPageSnapshot, summary: string, httpStatus?: number,
): Promise<BrowserActionResult> {
  const page = tab.page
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
  const jpeg = await page.screenshot({
    type: 'jpeg', quality: 75, fullPage: false, scale: 'css',
    mask: [page.locator('input,textarea,[data-aide-human-secret]')],
  })
  return { ...result, image: { data: jpeg.toString('base64'), mimeType: 'image/jpeg' as const } }
}
