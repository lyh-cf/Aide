import { useCallback, useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { BrowserOverview } from '@aide/contracts'
import { ArtifactDrawer } from './ArtifactDrawer.js'
import { BrowserPanel } from './BrowserPanel.js'

type ArtifactSelection = { id: string; version?: number }
type BrowserSelection = { sessionId: string; controlEpoch?: number }

export function acceptBrowserSelection(
  { sessionId, controlEpoch }: BrowserSelection, leaseActive: boolean, seen: Map<string, number>,
) {
  if (controlEpoch === undefined) return true
  if (leaseActive || (seen.get(sessionId) ?? -1) >= controlEpoch) return false
  seen.set(sessionId, controlEpoch)
  return true
}

export function useRightWorkspace(enabled: boolean, overview?: BrowserOverview) {
  const [artifact, setArtifact] = useState<ArtifactSelection | null>(null)
  const [pinned, setPinned] = useState<string | null>(null)
  const [dismissed, setDismissed] = useState<string | null>(null)
  const [tab, setTab] = useState<'browser' | 'artifact'>('browser')
  const seen = useRef(new Map<string, number>())
  const leaseActive = useRef(false)
  const onLeaseActive = useCallback((active: boolean) => { leaseActive.current = active }, [])
  const client = useQueryClient()

  const openBrowser = useCallback((selection: BrowserSelection) => {
    if (!acceptBrowserSelection(selection, leaseActive.current, seen.current)) return
    setPinned(selection.sessionId)
    setDismissed(null)
    setTab('browser')
  }, [])

  useEffect(() => {
    if (!enabled) {
      setArtifact(null)
      setPinned(null)
      setDismissed(null)
      seen.current.clear()
      return
    }
    const onBrowser = (event: Event) => {
      const detail = (event as CustomEvent<BrowserSelection>).detail
      if (detail?.sessionId) {
        openBrowser(detail)
        void client.invalidateQueries({ queryKey: ['browser-sites'] })
      }
    }
    const onArtifact = (event: Event) => {
      const detail = (event as CustomEvent<ArtifactSelection>).detail
      if (detail?.id) {
        setArtifact(detail)
        setTab('artifact')
      }
    }
    const onRemoved = (event: Event) => {
      const id = (event as CustomEvent<string>).detail
      setArtifact((current) => current?.id === id ? null : current)
    }
    window.addEventListener('aide:open-browser', onBrowser)
    window.addEventListener('aide:open-artifact', onArtifact)
    window.addEventListener('aide:artifact-removed', onRemoved)
    return () => {
      window.removeEventListener('aide:open-browser', onBrowser)
      window.removeEventListener('aide:open-artifact', onArtifact)
      window.removeEventListener('aide:artifact-removed', onRemoved)
    }
  }, [enabled, client, openBrowser])

  useEffect(() => {
    if (!enabled || !overview) return
    for (const session of overview.sessions) {
      if (session.controlState === 'NEEDS_HUMAN' && session.gateKind !== 'none') openBrowser(session)
    }
  }, [enabled, overview, openBrowser])

  const available = pinned ?? (overview?.activeSessionId !== dismissed ? overview?.activeSessionId : null)
  const browserVisible = Boolean(pinned && (tab === 'browser' || !artifact))
  const drawer = (pinned || artifact) && (
    <div className="right-workspace">
      {available && artifact && (
        <div role="tablist" aria-label="右侧工作台分栏切换" className="workspace-tabs"
          onKeyDown={(event) => {
            if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
            event.preventDefault()
            const next = event.currentTarget.querySelector<HTMLButtonElement>('[aria-selected="false"]')
            next?.focus()
            next?.click()
          }}>
          <button type="button" role="tab" aria-selected={browserVisible} tabIndex={browserVisible ? 0 : -1}
            className={browserVisible ? 'btn-sm' : 'quiet btn-sm'}
            onClick={() => openBrowser({ sessionId: available })}>浏览器</button>
          <button type="button" role="tab" aria-selected={!browserVisible} tabIndex={browserVisible ? -1 : 0}
            className={browserVisible ? 'quiet btn-sm' : 'btn-sm'}
            onClick={() => setTab('artifact')}>产物</button>
        </div>
      )}
      {pinned && (
        <div hidden={!browserVisible} className="workspace-tab-body">
          <BrowserPanel key={pinned} sessionId={pinned} onLeaseActive={onLeaseActive} onClose={(epoch) => {
            if (epoch !== undefined) seen.current.set(pinned, Math.max(seen.current.get(pinned) ?? -1, epoch))
            setDismissed(pinned)
            setPinned(null)
          }} />
        </div>
      )}
      {artifact && (
        <div hidden={browserVisible} className="workspace-tab-body">
          <ArtifactDrawer artifactId={artifact.id} initialVersion={artifact.version} onClose={() => setArtifact(null)} />
        </div>
      )}
    </div>
  )
  return { drawer, openBrowserId: browserVisible ? pinned : null }
}
