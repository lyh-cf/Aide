import { randomUUID } from 'node:crypto'
import type { BrowserClientMessage, BrowserServerMessage, BrowserSite } from '@aide/contracts'
import type { CDPSession, Page } from 'playwright-core'
import type { siteRegistry } from './auth-detect.js'
import type { BrowserSession } from './session.js'
import { viewport, type BrowserLivePeer } from './screencast.js'
import type { ExtractedPageSnapshot } from './snapshot.js'

type Input = Extract<BrowserClientMessage, { type: 'key' | 'insertText' | 'wheel' | 'mouse' }>
const navigation = new Map(Object.entries({
  Enter: 13, Backspace: 8, Tab: 9, Escape: 27, Delete: 46, ArrowLeft: 37, ArrowUp: 38,
  ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, PageUp: 33, PageDown: 34,
}))

async function dispatch(cdp: CDPSession, input: Input) {
  if (input.type === 'insertText') return cdp.send('Input.insertText', { text: input.text })
  if (input.type === 'key') {
    const { key, modifiers = 0 } = input
    const printable = /^[^\p{Cc}\p{Cs}]$/u.test(key)
    if ((!printable && !navigation.has(key)) || (modifiers & 6 && /^[qwos]$/i.test(key))) throw Error('不支持该按键')
    const keyInfo = { key, modifiers, windowsVirtualKeyCode: navigation.get(key) ?? key.toUpperCase().charCodeAt(0) }
    await cdp.send('Input.dispatchKeyEvent', { ...keyInfo, type: 'rawKeyDown' })
    if (key === 'Enter' || (printable && !(modifiers & 7))) {
      await cdp.send('Input.dispatchKeyEvent', { ...keyInfo, type: 'char', text: key === 'Enter' ? '\r' : key })
    }
    await cdp.send('Input.dispatchKeyEvent', { ...keyInfo, type: 'keyUp' })
    return
  }
  const x = Math.max(0, Math.min(viewport.width, input.x))
  const y = Math.max(0, Math.min(viewport.height, input.y))
  return cdp.send('Input.dispatchMouseEvent', input.type === 'wheel'
    ? { type: 'mouseWheel', x, y, deltaX: input.deltaX, deltaY: input.deltaY }
    : { type: input.eventType, x, y, button: input.button, buttons: input.buttons, clickCount: input.clickCount })
}

function duration(configured: number | undefined, env: string | undefined, fallback: number) {
  const value = configured ?? Number(env)
  return Number.isFinite(value) && value > 0 ? value : fallback
}

export function browserControl(
  sites: ReturnType<typeof siteRegistry>,
  status: WeakMap<Page, number>,
  validate: (url: string) => Promise<URL>,
  options: { takeoverWaitTimeoutMs?: number; takeoverMaxActiveMs?: number },
  changed: () => void,
) {
  const waitMs = duration(options.takeoverWaitTimeoutMs, process.env.AIDE_BROWSER_TAKEOVER_WAIT_MS, 180_000)
  const maxMs = duration(options.takeoverMaxActiveMs, process.env.AIDE_BROWSER_TAKEOVER_MAX_MS, 600_000)

  function fallback(tab: BrowserSession) {
    tab.claiming = undefined
    tab.revoke()
    tab.waiting?.finish(false)
  }

  function wait(tab: BrowserSession, signal?: AbortSignal) {
    const deadline = Date.now() + maxMs
    return new Promise<boolean>((resolve) => {
      let timer: NodeJS.Timeout
      function extend() {
        clearTimeout(timer)
        timer = setTimeout(() => fallback(tab), Math.min(waitMs, deadline - Date.now()))
        timer.unref()
      }
      const cancel = () => finish(false)
      function finish(ok: boolean) {
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        tab.waiting = undefined
        tab.broadcast()
        resolve(ok)
        changed()
      }
      tab.waiting = { extend, finish }
      tab.broadcast()
      extend()
      if (tab.disposed || signal?.aborted) cancel()
      else signal?.addEventListener('abort', cancel, { once: true })
    })
  }

  async function gated(tab: BrowserSession, snap: ExtractedPageSnapshot, unattended: boolean) {
    if (snap.gate.kind === 'none') throw Error('页面无需人工接管')
    const site = sites.recordSiteGate(snap.url, snap.gate, unattended, tab.sessionId)
    tab.refs.clear()
    tab.update(snap, site)
    if (!tab.needsHuman || tab.initialGateKind === 'none') {
      tab.initialGateKind = snap.gate.kind
      tab.initialDomain = tab.info.domain
      tab.initialSiteKey = site.siteKey
      tab.initialCookies = snap.gate.kind === 'needs_login' ? await cookieNames(tab) : undefined
      tab.controlEpoch++
    }
    tab.needsHuman = !unattended
    tab.broadcast()
    return site
  }

  async function cookieNames(tab: BrowserSession) {
    return new Set((await tab.page.context().cookies(tab.page.url())).map((cookie) => cookie.name))
  }

  async function verify(tab: BrowserSession, siteKey = tab.initialSiteKey): Promise<BrowserSite | null> {
    const page = tab.page
    await validate(page.url())
    const snap = await tab.snapshot(page)
    if (tab.initialSiteKey && sites.findSite(snap.url)?.siteKey !== tab.initialSiteKey)
      throw Error('请返回原站点完成验证。')
    if (snap.gate.kind !== 'none') return gated(tab, snap, false)
    if ((status.get(page) ?? 200) >= 400) throw Error('页面暂时无法访问，请检查后重试。')
    // Handing back a voluntary inspection does not resolve another tab's challenge.
    const site = siteKey
      ? await sites.clearGate(page.context(), snap, siteKey, tab.initialGateKind, tab.initialCookies)
      : sites.findSite(snap.url)
    tab.needsHuman = false
    tab.update(snap, site)
    tab.refs = new Map(snap.refs.map((entry) => [entry.ref, entry]))
    tab.controlEpoch++
    tab.stream.visibility('all')
    if (tab.waiting) tab.waiting.finish(true)
    else tab.broadcast()
    changed()
    return site ?? null
  }

  function leaseTimer(tab: BrowserSession, deadline: number) {
    const validUntil = Math.min(Date.now() + 30_000, deadline)
    const timer = setTimeout(() => {
      tab.revoke()
      tab.broadcast()
      changed()
    }, validUntil - Date.now())
    timer.unref()
    return { expires: timer, validUntil }
  }

  async function takeover(tab: BrowserSession, connectionId: string) {
    if (tab.lease || tab.claiming || tab.checking) throw Error('此页面正在其他窗口中接管或检查')
    tab.claiming = connectionId
    try {
      await tab.exclusive(async () => {
        await tab.page.bringToFront()
        // A login page may issue anonymous cookies while waiting for the user.
        const before = tab.initialGateKind === 'needs_login' ? await cookieNames(tab) : undefined
        if (tab.claiming !== connectionId || !tab.stream.observers.has(connectionId)) return
        if (before) tab.initialCookies = before
        const deadline = Date.now() + maxMs
        tab.controlEpoch++
        tab.lease = { leaseId: randomUUID(), connectionId, deadline, ...leaseTimer(tab, deadline) }
        tab.stream.visibility({ only: connectionId })
        tab.broadcast()
        tab.waiting?.extend()
      })
    } finally {
      if (tab.claiming === connectionId) tab.claiming = undefined
      changed()
    }
  }

  async function release(tab: BrowserSession, peer: BrowserLivePeer) {
    tab.checking = true
    tab.revoke()
    tab.broadcast()
    try {
      await tab.exclusive(async () => {
        await tab.page.waitForTimeout(350)
        const site = await verify(tab)
        const reply: BrowserServerMessage = tab.needsHuman
          ? { type: 'release_check', ok: false, reason: tab.info.gateReason ?? '仍需人工操作' }
          : { type: 'release_check', ok: true, siteStatus: site?.status ?? 'needs_login' }
        peer.send(reply)
      })
    } catch {
      if (!tab.needsHuman) tab.stream.visibility('all')
      peer.send({ type: 'release_check', ok: false, reason: '页面暂时无法验证，请接管后重试。' })
    } finally {
      tab.checking = false
      changed()
    }
  }

  function connect(peer: BrowserLivePeer, find: (sessionId: string) => BrowserSession | undefined) {
    const id = peer.connectionId
    let current: BrowserSession | undefined
    let closed = false
    function unsubscribe() {
      const tab = current
      if (!tab) return
      current = undefined
      tab.stream.remove(id)
      if (tab.claiming === id) tab.claiming = undefined
      if (tab.lease?.connectionId === id) tab.revoke()
      tab.broadcast()
      changed()
    }
    async function receive(message: BrowserClientMessage) {
      if (closed) return
      if (message.type === 'subscribe') {
        const target = find(message.sessionId)
        if (!target || target.disposed) throw Error('页面已关闭，请重新浏览。')
        if (target !== current) {
          unsubscribe()
          current = target
          target.stream.add(peer)
          changed()
        }
        target.broadcast()
        return
      }
      const tab = current
      if (!tab || tab.disposed || ('sessionId' in message && message.sessionId && message.sessionId !== tab.sessionId))
        throw Error('请先订阅当前页面。')
      if (message.type === 'unsubscribe') return unsubscribe()
      if (message.type === 'painted') return tab.stream.painted(id, message.seq, message.generation)
      if (message.type === 'takeover') return takeover(tab, id)
      if (message.type === 'release' && message.fallbackToPublicSearch && !tab.waiting)
        throw Error('当前没有等待中的对话任务。')
      if (message.type === 'release' && message.fallbackToPublicSearch && !tab.lease && tab.needsHuman && !tab.checking)
        return fallback(tab)
      const lease = tab.lease
      if (!lease || lease.connectionId !== id || lease.leaseId !== message.leaseId || Date.now() >= lease.validUntil)
        throw Error('当前连接没有控制权，请重新接管。')
      if (message.type === 'release') {
        if (message.fallbackToPublicSearch) return fallback(tab)
        return release(tab, peer)
      }
      clearTimeout(lease.expires)
      Object.assign(lease, leaseTimer(tab, lease.deadline))
      if (message.type === 'heartbeat') return
      const generation = tab.pageGeneration
      const cdp = await tab.stream.input(id)
      if (closed || tab.lease !== lease || generation !== tab.pageGeneration) return
      tab.waiting?.extend()
      if (message.type === 'key' || message.type === 'insertText') tab.humanInputTouched = true
      await dispatch(cdp, message)
    }
    return { receive, disconnect() { closed = true; unsubscribe() } }
  }

  return { connect, wait, gated, verify }
}
