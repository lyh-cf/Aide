import type { Turn } from '@aide/contracts'

export const api = '/api/private/chat'
// One stream per open conversation leaves HTTP/1.1 connections for progress and user actions.
type StreamCandidate = Pick<typeof Turn._output, 'id' | 'generation' | 'state' | 'kind' | 'admissionSeq'>
export function streamingTurn(turns: readonly StreamCandidate[]) {
  // Retries retain their timeline position. Older servers have no sequence, so ties keep that order.
  let active: StreamCandidate | undefined
  for (const turn of turns) {
    if (turn.kind !== 'chat' || turn.state !== 'writing') continue
    if (!active || (turn.admissionSeq ?? 0) < (active.admissionSeq ?? 0)) active = turn
  }
  return active
}

export function notifyExpiredSession() {
  window.dispatchEvent(
    new CustomEvent('aide:unauthorized', {
      detail: '登录已过期，请重新登录',
    }),
  )
}

