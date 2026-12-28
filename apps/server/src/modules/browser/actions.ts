import type { BrowserActivity, BrowserSite } from '@aide/contracts'
import type { Page } from 'playwright-core'
import { settlePage } from './chromium.js'
import { BrowserGuardError } from './ssrf.js'
import type { BrowserSession } from './session.js'
import {
  detectIrreversibleAction, wrapUntrustedWebContent,
  type ExtractedPageSnapshot, type SnapshotRefEntry,
} from './snapshot.js'

export type BrowserActionName =
  'open' | 'snapshot' | 'click' | 'type' | 'scroll' | 'screenshot' | 'press' | 'select' | 'wait' | 'extract' | 'request_human_takeover'

export type BrowserActionInput = {
  deferGate?: boolean
  action: BrowserActionName
  url?: string
  ref?: string
  text?: string
  pressEnter?: boolean
  key?: string
  value?: string
  waitMs?: number
  direction?: 'down' | 'up'
  amount?: number
  sessionKey?: string
  batchKey?: string
  unattended?: boolean
  reason?: string
  onActivity?: (activity: BrowserActivity) => void
  onNavigation?: (url: string) => void
  onWaiting?: (waiting: boolean) => void
}

export type BrowserActionResult = {
  handback?: { result:Promise<BrowserActionResult>; cancel:()=>void }
  text: string
  staleRef?: boolean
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

async function sameNode(page: Page, old: SnapshotRefEntry, current: SnapshotRefEntry) {
  if (!old.handle || !current.handle) return false
  return page.evaluate(([a, b]) => a === b && b.isConnected, [old.handle, current.handle] as const)
    .catch(() => false)
}

function staleReference(snap: ExtractedPageSnapshot, ref: string, filled = false) {
  return {
    snap, staleRef: true,
    summary: filled
      ? `已填入文本，但原输入框 [ref=${ref}] 已被替换或移除，回车提交未能确认。请先核对以下最新页面快照，避免重复填写。`
      : `未找到原引用 [ref=${ref}] 或页面已更新，本次未执行该动作；以下为当前最新页面快照，请按新编号操作，无需额外调用 snapshot`,
  }
}

async function actOnElement(entry: SnapshotRefEntry, input: BrowserActionInput, key: string) {
  const element = entry.handle
  let filled = false
  if (!element) return { staleRef: true, filled } as const
  try {
    if (input.pressEnter || (input.action === 'press' && key === 'Enter')) {
      const submit = await element.evaluate((el) => {
        const form = el.closest('form')
        return form?.querySelector('button:not([type]), [type=submit]')?.textContent ?? ''
      })
      if (detectIrreversibleAction({ role: 'button', label: submit, tagName: 'button' }))
        return { blockedIrreversible: true, text: '已拦截不可逆外部写操作。' }
    }
    const timeout = 6000
    if (input.action === 'click') {
      await element.evaluate((el) => {
        if (el.tagName === 'A' && el.getAttribute('target') === '_blank') el.removeAttribute('target')
      })
      await element.click({ timeout })
    } else if (input.action === 'type') {
      if (typeof input.text !== 'string') throw Error('type 必须提供 text 字符串')
      await element.fill(input.text, { timeout })
      filled = true
      if (input.pressEnter) await element.press('Enter', { timeout })
    } else if (input.action === 'select') {
      const value = input.value ?? input.text
      if (value === undefined || entry.tagName !== 'select') throw Error('select 需要下拉框引用和 value')
      await element.selectOption(value, { timeout })
    } else {
      await element.press(key, { timeout })
    }
  } catch (error) {
    if (!await element.evaluate(el => el.isConnected).catch(() => false)) return { staleRef: true, filled } as const
    throw error
  }
}

export async function performAction(
  tab: BrowserSession, input: BrowserActionInput,
  assertAllowedBrowserUrl: (url: string) => Promise<URL>,
  operationTimeoutMs: number,
): Promise<{ snap: ExtractedPageSnapshot; summary: string; staleRef?: boolean } | BrowserActionResult> {
  let { page } = tab
  let summary = '当前页面最新语义快照'
  if (input.action === 'open' || (input.action === 'request_human_takeover' && input.url && page.url() === 'about:blank')) {
    const targetUrl = input.url!.trim()
    tab.clearReferences()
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
      await tab.goto(targetUrl, gotoTimeout)
    } catch (err) {
      if (err instanceof BrowserGuardError || !(err instanceof Error) || !/ERR_ABORTED|frame was detached/i.test(err.message)) throw err
      const fresh = await page.context().newPage()
      await tab.replacePage(fresh)
      page = fresh
      await tab.goto(targetUrl, gotoTimeout)
    }
    summary = '已打开页面并提取紧凑语义快照'
    await settlePage(page)
  } else {
    if (page.url() === 'about:blank') return { text: '当前会话尚未打开任何网页，请先调用 browser open。' }
    await assertAllowedBrowserUrl(page.url())
    if (input.action === 'scroll') {
      const delta = Math.min(5000, Math.max(100, Math.round(input.amount ?? 640)))
      await page.mouse.wheel(0, input.direction === 'up' ? -delta : delta)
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
      const previous = tab.references
      const before = await tab.snapshot(page, true)
      if (before.gate.kind !== 'none') return { snap: before, summary }
      const key = input.key ?? input.text ?? ''
      if (
        input.action === 'press' &&
        !/^(Enter|Escape|Tab|Arrow(Left|Right|Up|Down)|Page(Up|Down)|Home|End)$/.test(key)
      )
        throw Error('不支持该按键')
      const focused = input.action === 'press' && !input.ref ? before.refs.find(item => item.focused)?.ref : undefined
      const refId = normalizeRefId(input.ref ?? focused)
      const old = previous.get(refId)
      const entry = before.refs.find((item) => item.ref === refId)
      if (input.action === 'press' && !input.ref && key !== 'Enter') {
        await tab.navigate(page, async () => {
          await page.keyboard.press(key)
          await settlePage(page)
        })
      } else if (
        !entry ||
        !old ||
        entry.label !== old.label ||
        entry.role !== old.role ||
        entry.href !== old.href ||
        !await sameNode(page, old, entry)
      ) {
        return staleReference(before, refId)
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
        const result = await tab.navigate(page, async () => {
          const result = await actOnElement(entry, input, key)
          if (!result) await settlePage(page)
          return result
        })
        if (result?.staleRef) return staleReference(await tab.snapshot(page, true), refId, result.filled)
        if (result) return result
      }
      summary = '动作后最新页面快照'
    }
  }
  page = tab.page
  await assertAllowedBrowserUrl(page.url())
  const snap = await tab.snapshot(page, input.action !== 'extract')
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
  const observation = {
    origin: 'external_untrusted' as const,
    url: snap.url,
    text: input.action === 'extract' ? [...snap.headings, ...snap.textBlocks].join('\n') : snap.formatted,
  }
  const failure = httpStatus === 0 ? '主文档加载失败'
    : (httpStatus ?? 0) >= 400 ? `主文档 HTTP ${httpStatus}，无法作为有效观察`
    : !observation.text.trim() ? '当前页面没有可读取的内容' : null
  const text = wrapUntrustedWebContent(snap.url, observation.text, failure ?? summary)
  const result: BrowserActionResult = failure ? { text } : { text, observation }
  if (input.action === 'screenshot') {
    const jpeg = await page.screenshot({
      type: 'jpeg', quality: 75, fullPage: false, scale: 'css',
      mask: [page.locator('input,textarea,[data-aide-human-secret]')],
    })
    result.image = { data: jpeg.toString('base64'), mimeType: 'image/jpeg' }
  }
  // Advance the numbering only when the observation returning it is ready.
  if (input.action !== 'extract') tab.publishReferences(snap.refs)
  return result
}
