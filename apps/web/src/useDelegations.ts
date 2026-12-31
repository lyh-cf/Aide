import React from 'react'
import { Delegations, FollowupTimers, ProgressSnapshot, type ProgressDomain, type TimelinePage } from '@aide/contracts'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { refreshQueries } from './queryRefresh.js'

const base = '/api/private/delegations'
type ProgressStream = { events: EventSource; refs: number; last: ProgressSnapshot | null }
const progressStreams = new WeakMap<QueryClient, ProgressStream>()
const queries = {
  chat: ['chat', 'chat-topics', 'topic-epochs', 'timeline-search', 'memory-turn-times', 'deferred'],
  delegations: ['delegations', 'timers', 'deferred'],
  artifacts: ['artifacts', 'artifact', 'attachments'],
  memories: ['memories-all', 'memories', 'memory-turn-times'],
  notifications: ['notifications'],
  channels: ['channels'],
  browser: ['browser-sites'],
} satisfies Record<ProgressDomain, string[]>

export function currentProgress(client: QueryClient) {
  return progressStreams.get(client)?.last
}

function reconcileInitialPage(client: QueryClient, baseline: number) {
  const cache = client.getQueryCache()
  for (const query of cache.findAll({ queryKey: ['chat'] })) {
    const check = () => {
      if (cache.get(query.queryHash) !== query || currentProgress(client)?.chat !== baseline) return
      const page = client.getQueryData<typeof TimelinePage._output>(query.queryKey)
      if (page?.chatVersion !== undefined && page.chatVersion < baseline)
        return refreshQueries(client, query.queryKey)
    }
    // The server may already have read the page while its response is in flight.
    if (query.promise && query.state.fetchStatus !== 'idle') void query.promise.then(check, () => {})
    else void check()
  }
}

export function subscribeProgress(client: QueryClient) {
  let entry = progressStreams.get(client)
  if (!entry) {
    const events = new EventSource('/api/private/progress')
    // EventSource reconnects in place. The last good snapshot spans those reconnects.
    const stream: ProgressStream = { events, refs: 0, last: null }
    events.onmessage = (event) => {
      let raw: unknown
      try { raw = JSON.parse(event.data) } catch { return }
      const parsed = ProgressSnapshot.safeParse(raw)
      if (!parsed.success) return
      const previous = stream.last
      const next = parsed.data
      stream.last = next
      if (!previous) return reconcileInitialPage(client, next.chat)
      const keys = new Set<string>()
      for (const domain of Object.keys(queries) as ProgressDomain[]) {
        if (next[domain] === previous[domain]) continue
        for (const key of queries[domain]) keys.add(key)
      }
      for (const key of keys) void refreshQueries(client, [key])
    }
    entry = stream
    progressStreams.set(client, entry)
  }
  entry.refs++
  return () => {
    if (--entry.refs === 0) {
      entry.events.close()
      progressStreams.delete(client)
    }
  }
}

export function useTimers(enabled = true) {
  return useQuery({
    queryKey: ['timers'], enabled,
    gcTime: 0,
    queryFn: async () => FollowupTimers.parse(await (await fetch('/api/private/timers')).json()),
  })
}

export function useDelegations(enabled = true) {
  const client = useQueryClient()
  React.useEffect(() => {
    if (enabled) return subscribeProgress(client)
  }, [client, enabled])
  return useQuery({
    queryKey: ['delegations'],
    enabled,
    gcTime: 0,
    queryFn: async () => Delegations.parse(await (await fetch(base)).json()),
  })
}
