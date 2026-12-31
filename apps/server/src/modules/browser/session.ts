import { randomUUID } from 'node:crypto'
import type { ElementHandle, Page } from 'playwright-core'
import type { BrowserActivity, BrowserGateKind, BrowserSessionSummary, BrowserSite } from '@aide/contracts'
import { extractPageSnapshot, type ExtractedPageSnapshot, type SnapshotRefEntry } from './snapshot.js'
import { Screencast, viewport } from './screencast.js'
import { BrowserGuardError, guardedNavigation } from './ssrf.js'

type Lease = {
  connectionId: string
  leaseId: string
  expires: NodeJS.Timeout
  deadline: number
  validUntil: number
}

type PageHooks = {
  timeout: number
  documentStatus: WeakMap<Page, number>
  validate(url: string): Promise<URL>
  guardPage?(page: Page): Promise<void>
  findSite(url: string): BrowserSite | undefined
  closed(tab: BrowserSession): void
}

export class BrowserSession {
  readonly sessionId = randomUUID()
  readonly stream = new Screencast(this)
  pageGeneration = 1
  readonly popupStack: Page[] = []
  private readonly crashed = new WeakSet<Page>()
  requestedUrl?: string
  onNavigation?: (url: string) => void
  humanInputTouched = false
  hasLoggedInIndicator = false
  private readonly handles = new Set<ElementHandle<Element>>()
  private refs = new Map<string, SnapshotRefEntry>()
  private batchRefs?: { key: string; refs: Map<string, SnapshotRefEntry> }
  lastUsedAt = Date.now()
  controlEpoch = 0
  needsHuman = false
  lease?: Lease
  claiming?: string
  checking = false
  waiting?: {
    finish: (cleared: boolean) => void
    extend: () => void
  }
  initialCookies?: Set<string>
  initialDomain?: string
  initialSiteKey?: string
  initialGateKind: BrowserGateKind = 'none'
  private tail = Promise.resolve()
  private pending = 0
  disposed = false
  info = {
    siteKey: '', siteLabel: '', domain: '', url: '', title: '',
    gateKind: 'none' as BrowserGateKind, gateReason: null as string | null,
  }

  constructor(public page: Page, private readonly hooks: PageHooks) {
    this.watch(page)
  }

  private watch(page: Page) {
    page.setDefaultTimeout?.(this.hooks.timeout)
    let nextDocument: string | undefined
    page.on?.('requestfailed', request => {
      if (!request.isNavigationRequest()) return
      try {
        if (request.frame() !== page.mainFrame()) return
      } catch {
        if (request.url() !== this.requestedUrl) return
      }
      this.hooks.documentStatus.set(page, 0)
    })
    page.on?.('response', (response) => {
      if (!response.request().isNavigationRequest() || response.frame() !== page.mainFrame()) return
      if (this.onNavigation && response.url) this.onNavigation(response.url())
      const status = response.status()
      if (status >= 400 || (status >= 200 && status < 300 && status !== 204 && status !== 205)) {
        this.hooks.documentStatus.set(page, status)
        nextDocument = response.url?.()
      }
    })
    page.on?.('framenavigated', frame => {
      if (page.mainFrame && frame !== page.mainFrame()) return
      if (page === this.page && (nextDocument || page.url() !== this.info.url)) this.clearReferences()
      // Same-document history changes must not remove the human-input marker.
      if (page === this.page && !this.popupStack.length && nextDocument && !this.lease && !this.checking && !this.claiming) {
        const prior = URL.parse(this.info.url), next = URL.parse(nextDocument)
        if (prior && next && (prior.origin !== next.origin || prior.pathname !== next.pathname))
          this.humanInputTouched = false
      }
      nextDocument = undefined
      void this.syncLocation(page)
    })
    page.on?.('load', () => void this.syncLocation(page))
    page.on?.('popup', popup => void this.openPopup(page, popup))
    page.once?.('crash', () => this.pageCrashed(page))
    page.once?.('close', () => this.pageClosed(page))
  }

  get healthy() {
    return !this.disposed && !this.crashed.has(this.page) && !this.page.isClosed()
  }

  async goto(target: string, timeout: number) {
    const page = this.page
    await this.navigate(page, () => page.goto(target, { waitUntil: 'domcontentloaded', timeout }), true)
  }

  async navigate<T>(page: Page, action: () => Promise<T>, explicitOpen = false) {
    try {
      return await guardedNavigation(page, action, explicitOpen)
    } catch (error) {
      if (error instanceof BrowserGuardError) {
        // Chromium may commit chrome-error:// after goto rejects. Retire it under the action lock.
        this.pageClosed(page)
        await page.close().catch(() => {})
      }
      throw error
    }
  }

  private async syncLocation(page: Page) {
    const url = page.url()
    if (this.disposed || url === 'about:blank') return
    let location: URL
    try {
      location = await this.hooks.validate(url)
    } catch {
      if (page.url() === url) await page.close().catch(() => {})
      return
    }
    if (this.disposed || this.page !== page || page.url() !== url) return
    const site = this.hooks.findSite(url)
    if (url !== this.info.url) {
      Object.assign(this.info, {
        url, domain: location.host, title: '', siteLabel: site?.label ?? location.host,
        siteKey: site?.siteKey ?? location.host,
      })
      this.broadcast()
    }
    const title = await page.title?.().catch(() => '')
    if (!this.disposed && this.page === page && page.url() === url && title && title !== this.info.title) {
      this.info.title = title
      this.broadcast()
    }
  }

  private async openPopup(opener: Page, popup: Page) {
    if (this.disposed || opener !== this.page || this.popupStack.length >= 4 ||
        !(this.lease || this.claiming || this.needsHuman || this.stream.observers.size)) {
      await popup.close().catch(() => {})
      return
    }
    this.watch(popup)
    try {
      await this.hooks.guardPage?.(popup)
      if (popup.url() !== 'about:blank') await this.hooks.validate(popup.url())
    } catch {
      await popup.close().catch(() => {})
      return
    }
    if (popup.isClosed() || this.crashed.has(popup)) return
    if (this.disposed || this.page !== opener) return void popup.close().catch(() => {})
    void popup.setViewportSize?.(viewport).catch(() => {})
    this.popupStack.push(opener)
    this.switchPage(popup)
  }

  private pageCrashed(page: Page) {
    if (this.disposed) return
    this.crashed.add(page)
    this.pageClosed(page)
    void page.close().catch(() => {})
  }

  private pageClosed(page: Page) {
    if (this.disposed) return
    const index = this.popupStack.indexOf(page)
    if (index >= 0) this.popupStack.splice(index, 1)
    if (page !== this.page) return
    let opener = this.popupStack.pop()
    while (opener && (opener.isClosed() || this.crashed.has(opener))) opener = this.popupStack.pop()
    if (opener) this.switchPage(opener)
    else {
      this.dispose()
      this.hooks.closed(this)
    }
  }

  private switchPage(page: Page) {
    this.clearReferences()
    this.page = page
    this.pageGeneration++
    this.hasLoggedInIndicator = false
    Object.assign(this.info, { url: 'about:blank', title: '', domain: '', siteLabel: '' })
    this.broadcast()
    this.stream.migrate()
    void this.syncLocation(page)
  }

  async replacePage(fresh: Page) {
    this.watch(fresh)
    await this.hooks.guardPage?.(fresh)
    if (this.disposed || fresh.isClosed() || this.crashed.has(fresh)) {
      await fresh.close().catch(() => {})
      throw Error('浏览器页面已关闭，请重试。')
    }
    const previous = [this.page, ...this.popupStack.splice(0)]
    this.humanInputTouched = false
    this.switchPage(fresh)
    await Promise.all(previous.map(page => page.close().catch(() => {})))
  }

  get references(): ReadonlyMap<string, SnapshotRefEntry> {
    return this.batchRefs?.refs ?? this.refs
  }

  beginBatch(key?: string) {
    if (this.batchRefs?.key === key) return
    this.batchRefs = key ? { key, refs: this.refs } : undefined
    this.releaseUnusedHandles()
  }

  endBatch(key: string) {
    if (this.batchRefs?.key === key) this.beginBatch()
  }

  publishReferences(entries: SnapshotRefEntry[]) {
    if (this.disposed || entries.some(e => !e.handle || !this.handles.has(e.handle))) return
    this.refs = new Map(entries.map(entry => [entry.ref, entry]))
  }

  clearReferences() {
    this.refs.clear()
    // Preserve an empty batch on implicit navigation. Its remaining calls still target the old document.
    this.batchRefs?.refs.clear()
    this.releaseUnusedHandles()
  }

  private releaseUnusedHandles() {
    const retained = new Set([...this.refs.values(), ...this.references.values()].map(entry => entry.handle))
    for (const handle of this.handles) {
      if (retained.has(handle)) continue
      this.handles.delete(handle)
      void handle.dispose().catch(() => {})
    }
  }

  async snapshot(page = this.page, withHandles = false) {
    const snap = await extractPageSnapshot(page, this.hooks.documentStatus.get(page), {
      redactAllValues: this.humanInputTouched,
      handles: withHandles ? this.handles : undefined,
    })
    if (this.disposed || page !== this.page) throw Error('浏览器页面已切换，请重试。')
    return snap
  }

  get state() {
    return this.lease ? 'HUMAN_TAKEOVER' : this.needsHuman ? 'NEEDS_HUMAN' : 'AGENT_CONTROL'
  }

  get activePin() {
    return Boolean(this.pending || this.waiting || this.claiming || this.checking ||
      this.lease || this.stream.observers.size)
  }

  exclusive<T>(task: () => Promise<T>): Promise<T> {
    this.pending++
    const result = this.tail.then(() => {
      if (this.disposed) throw Error('浏览器页面已关闭')
      return task()
    }).finally(() => {
      // Also frees unpublished snapshots after an exception, gate, blocked action or failed screenshot.
      this.releaseUnusedHandles()
      this.pending--
    })
    this.tail = result.then(() => {}, () => {})
    return result
  }

  update(snap: ExtractedPageSnapshot, site?: BrowserSite | null) {
    const domain = new URL(snap.url).host
    this.hasLoggedInIndicator = snap.hasLoggedInIndicator
    this.info = {
      siteKey: site?.siteKey ?? domain, siteLabel: site?.label ?? domain, domain,
      url: snap.url, title: snap.title,
      gateKind: snap.gate.kind, gateReason: snap.gate.kind === 'none' ? null : snap.gate.reason,
    }
    if (snap.gate.kind === 'none') {
      this.initialGateKind = 'none'
      this.initialCookies = this.initialDomain = this.initialSiteKey = undefined
    }
  }

  summary(): BrowserSessionSummary {
    return {
      ...this.info, sessionId: this.sessionId, controlState: this.state, controlEpoch: this.controlEpoch,
      turnWaiting: Boolean(this.waiting), initialDomain: this.initialDomain,
      observerCount: this.stream.observers.size, viewportWidth: viewport.width, viewportHeight: viewport.height,
      updatedAt: this.lastUsedAt,
    }
  }

  activity(actionLabel: string, thumbnailDataUrl?: string): BrowserActivity {
    const { siteKey: _, ...details } = this.info
    return {
      ...details, sessionId: this.sessionId, controlEpoch: this.controlEpoch, controlState: this.state, actionLabel,
      ...(thumbnailDataUrl && this.state === 'AGENT_CONTROL' && details.gateKind === 'none' ? { thumbnailDataUrl } : {}),
    }
  }

  broadcast() {
    this.lastUsedAt = Date.now()
    const session = this.summary()
    for (const { peer } of this.stream.observers.values()) {
      const self = this.lease?.connectionId === peer.connectionId
      peer.send({
        type: 'state', session, holder: self ? 'self' : this.lease ? 'other' : 'none',
        ...(self ? { leaseId: this.lease?.leaseId } : {}),
      })
    }
  }

  revoke() {
    if (!this.lease) return
    clearTimeout(this.lease.expires)
    this.lease = undefined
    this.needsHuman = Boolean(this.waiting || this.info.gateKind !== 'none' || this.initialGateKind !== 'none')
    this.clearReferences()
    this.stream.visibility(this.needsHuman || this.checking ? 'paused' : 'all')
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.clearReferences()
    for (const page of this.popupStack.splice(0)) void page.close().catch(() => {})
    this.revoke()
    this.waiting?.finish(false)
    for (const { peer } of this.stream.observers.values()) {
      this.stream.remove(peer.connectionId)
      peer.close()
    }
  }
}
