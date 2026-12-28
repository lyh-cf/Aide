import { createContext, useContext, useEffect, useState } from 'react'
import { BrowserHandoffResult, type BrowserActivity, type BrowserOverview, type Turn } from '@aide/contracts'

export const OpenBrowserSession = createContext<string | null>(null)
export const LiveBrowserSessions = createContext<BrowserOverview['sessions']>([])

export function openBrowserPanel(sessionId: string) {
  window.dispatchEvent(new CustomEvent('aide:open-browser', { detail: { sessionId } }))
}

export function BrowserCards({ turn }: { turn: typeof Turn._output }) {
  const latest = new Map<string, BrowserActivity>()
  for (const item of turn.activity) {
    if (item.tool === 'browser' && item.browser) latest.set(item.browser.sessionId, item.browser)
  }
  return Array.from(latest, ([sessionId, browser]) => (
    <BrowserCard key={sessionId} browser={browser}
      active={(turn.state === 'writing' || turn.deferred?.status === 'pending') && turn.sourceChannel === 'web'} />
  ))
}

export async function reopenBrowserCard(browser: BrowserActivity) {
  const response = await fetch('/api/private/browser/handoff', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url: browser.url, label: browser.siteLabel,
      takeover: browser.controlState === 'NEEDS_HUMAN' && browser.gateKind !== 'none',
    }),
  })
  if (!response.ok) throw Error('无法重新打开页面')
  const result = BrowserHandoffResult.parse(await response.json())
  if (!result.sessionId) throw Error('未获得浏览器会话')
  return result.sessionId
}

export function BrowserCard({ browser, active }: { browser: BrowserActivity; active: boolean }) {
  const { controlState, controlEpoch, gateKind, thumbnailDataUrl } = browser
  const [reopened, setReopened] = useState<{ id: string; url: string }>()
  const [opening, setOpening] = useState(false)
  const [failed, setFailed] = useState(false)
  const sessionId = reopened?.url === browser.url ? reopened.id : browser.sessionId
  const live = useContext(LiveBrowserSessions).find(session => session.sessionId === sessionId)
  const samePage = Boolean(live && live.domain === browser.domain && live.url === browser.url)
  const opened = useContext(OpenBrowserSession) === sessionId && samePage
  const waiting = controlState === 'NEEDS_HUMAN'
  async function open() {
    setFailed(false)
    if (samePage) return openBrowserPanel(sessionId)
    setOpening(true)
    try {
      const id = await reopenBrowserCard(browser)
      setReopened({ id, url: browser.url })
      openBrowserPanel(id)
    } catch {
      setFailed(true)
    } finally {
      setOpening(false)
    }
  }
  useEffect(() => {
    if (active && waiting && gateKind !== 'none') {
      window.dispatchEvent(new CustomEvent('aide:open-browser', {
        detail: { sessionId, controlEpoch: controlEpoch ?? 0 },
      }))
    }
  }, [active, waiting, gateKind, sessionId, controlEpoch])

  return (
    <div className="browser-card">
      <div className="browser-card-header">
        <span className="status-badge badge-muted">{browser.siteLabel}</span>
        <span>{browser.actionLabel}</span>
      </div>
      <strong>{browser.title || browser.domain}</strong>
      {browser.title && browser.domain !== browser.title && browser.domain !== browser.siteLabel &&
        <small>{browser.domain}</small>}
      {opened ? (
        <div className="browser-card-preview">已在右侧分栏打开</div>
      ) : thumbnailDataUrl && controlState === 'AGENT_CONTROL' && gateKind === 'none' ? (
        <img className="browser-card-preview" loading="lazy" src={thumbnailDataUrl} alt="浏览器页面预览" />
      ) : (
        <div className="browser-card-preview">
          {browser.gateReason || (waiting ? '等待你接管' : '可在分栏查看实时页面')}
        </div>
      )}
      <button type="button" className={waiting ? 'btn-sm' : 'quiet btn-sm'} disabled={opening} onClick={open}>
        {waiting ? '在右侧分栏接管' : '打开浏览器'}
      </button>
      {failed && <small role="alert">无法重新打开页面，请稍后重试。</small>}
    </div>
  )
}
