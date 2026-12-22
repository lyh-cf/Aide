import type { BrowserServerMessage } from '@aide/contracts'
import type { CDPSession, Page } from 'playwright-core'

export interface BrowserLivePeer {
  readonly connectionId: string
  readonly bufferedAmount: number
  send(message: BrowserServerMessage): void
  close(): void
}

type Frame = Extract<BrowserServerMessage, { type: 'frame' }>
type Viewer = {
  peer: BrowserLivePeer
  inFlightSeq?: number
  lastSeq: number
  lastSentAt: number
  retry?: NodeJS.Timeout
}

export const viewport = { width: 1280, height: 800 }
const jpeg = { format: 'jpeg', quality: 75 } as const

export class Screencast {
  readonly observers = new Map<string, Viewer>()
  private source?: Promise<CDPSession>
  private latestFrame?: Frame
  private seedTimer?: NodeJS.Timeout
  private seq = 0
  private audience: 'all' | 'paused' | { only: string } = 'all'
  private revision = 0

  constructor(private readonly session: { page: Page; pageGeneration: number }) {}

  private offer(viewer: Viewer) {
    const { audience, latestFrame: frame } = this
    const { peer } = viewer
    if (!frame || frame.seq === viewer.lastSeq || audience === 'paused') return
    if (audience !== 'all' && audience.only !== peer.connectionId) return
    if (peer.bufferedAmount >= 2 * 1024 * 1024) {
      peer.close()
      return
    }
    if (viewer.retry) return
    const elapsed = Date.now() - viewer.lastSentAt
    const delay = Math.max(
      viewer.inFlightSeq === undefined ? 0 : 400 - elapsed,
      1000 / (audience === 'all' ? 10 : 15) - elapsed,
      peer.bufferedAmount >= 512 * 1024 ? 100 : 0,
    )
    if (delay > 0) {
      viewer.retry = setTimeout(() => {
        viewer.retry = undefined
        this.offer(viewer)
      }, Math.ceil(delay))
      viewer.retry.unref()
      return
    }
    viewer.lastSentAt = Date.now()
    viewer.inFlightSeq = viewer.lastSeq = frame.seq
    peer.send(frame)
  }

  painted(id: string, seq: number, generation: number) {
    const viewer = this.observers.get(id)
    if (!viewer || viewer.inFlightSeq !== seq || generation !== this.session.pageGeneration) return
    viewer.inFlightSeq = undefined
    clearTimeout(viewer.retry)
    viewer.retry = undefined
    this.offer(viewer)
  }

  private publish(data: string) {
    if (this.audience === 'paused' || !this.observers.size) return
    this.latestFrame = { type: 'frame', data, seq: ++this.seq, generation: this.session.pageGeneration }
    for (const viewer of this.observers.values()) this.offer(viewer)
  }

  private async seed() {
    const revision = this.revision
    if (!this.source || this.audience === 'paused' || this.latestFrame) return
    try {
      const cdp = await this.source
      if (revision !== this.revision || this.latestFrame) return
      const { data } = await cdp.send('Page.captureScreenshot', jpeg)
      if (revision === this.revision && !this.latestFrame) this.publish(data)
    } catch {
      if (revision === this.revision && !this.latestFrame) this.scheduleSeed()
    }
  }

  private scheduleSeed() {
    clearTimeout(this.seedTimer)
    this.seedTimer = setTimeout(() => void this.seed(), 80)
    this.seedTimer.unref()
  }

  private start() {
    const { page } = this.session
    const source = page.context().newCDPSession(page)
    this.source = source
    void source.then(async (cdp) => {
      if (this.source !== source) return
      cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
        void cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
        if (source === this.source) this.publish(data)
      })
      await cdp.send('Page.startScreencast', {
        ...jpeg, maxWidth: viewport.width, maxHeight: viewport.height, everyNthFrame: 1,
      })
      if (source === this.source && !this.latestFrame) this.scheduleSeed()
    }).catch(() => {
      if (this.source !== source) return
      this.stop()
      for (const { peer } of this.observers.values()) peer.send({ type: 'error', message: '无法开启实时画面，请重新打开浏览器。' })
    })
  }

  private clearFrames() {
    this.revision++
    this.latestFrame = undefined
    clearTimeout(this.seedTimer)
    for (const viewer of this.observers.values()) {
      clearTimeout(viewer.retry)
      viewer.retry = viewer.inFlightSeq = undefined
      viewer.lastSentAt = 0
    }
  }

  private stop() {
    const source = this.source
    this.source = undefined
    this.clearFrames()
    void source?.then(async (cdp) => {
      await cdp.send('Page.stopScreencast').catch(() => {})
      await cdp.detach()
    }).catch(() => {})
  }

  migrate() {
    this.stop()
    if (this.observers.size) this.start()
  }

  visibility(audience: 'all' | 'paused' | { only: string }) {
    this.clearFrames()
    this.audience = audience
    if (audience !== 'paused') void this.seed()
  }

  add(peer: BrowserLivePeer) {
    const viewer = { peer, lastSeq: 0, lastSentAt: 0 }
    this.observers.set(peer.connectionId, viewer)
    if (!this.source) this.start()
    else if (this.latestFrame) this.offer(viewer)
    else void this.seed()
  }

  remove(id: string) {
    clearTimeout(this.observers.get(id)?.retry)
    this.observers.delete(id)
    if (!this.observers.size) this.stop()
  }

  async input(id: string) {
    const source = this.source
    const cdp = await source
    if (!cdp || source !== this.source || this.audience === 'paused' || this.audience === 'all' || this.audience.only !== id)
      throw Error('当前连接没有控制权')
    return cdp
  }
}
