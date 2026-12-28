import { useEffect, useMemo, useRef, useState } from 'react'
import { queryOptions, replaceEqualDeep, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { refreshQueries } from './queryRefresh.js'
import { currentProgress } from './useDelegations.js'
import {
  ChatTopics,
  MAIN_TOPIC_ID,
  TimelineMatches,
  TimelinePage,
  timelinePageSize,
  type Turn,
} from '@aide/contracts'

type Page = typeof TimelinePage._output
type Snapshot = Page & { staleEarlier?: boolean }

function topicParam(topic: number, prefix: '?' | '&') {
  return topic === MAIN_TOPIC_ID ? '' : `${prefix}topic=${topic}`
}

async function readPage(query: string, signal: AbortSignal) {
  const response = await fetch('/api/private/chat/page' + query, { signal })
  if (response.status === 401)
    window.dispatchEvent(
      new CustomEvent('aide:unauthorized', { detail: '登录已过期，请重新登录' }),
    )
  if (!response.ok) throw Error('无法读取对话记录')
  return TimelinePage.parse(await response.json())
}

function older(next: typeof Turn._output, current: typeof Turn._output) {
  return next.generation < current.generation || (next.generation === current.generation && (
    next.seq < current.seq || (next.seq === current.seq && current.state !== 'writing' && next.state === 'writing')
  ))
}

function merge(current: Snapshot, incoming: Snapshot, mode: 'refresh' | 'expand' = 'refresh'): Snapshot {
  if (current.topic !== incoming.topic) return incoming
  const entries = new Map(current.entries.map((entry) => [entry.turn.id, entry]))
  for (const entry of incoming.entries) {
    const prior = entries.get(entry.turn.id)
    if (prior && older(entry.turn, prior.turn)) continue
    // Expanding a range only fills gaps or advances a turn. Card deletion and
    // feedback can change a projection without advancing generation or seq.
    if (mode === 'expand' && prior && entry.turn.generation === prior.turn.generation
      && entry.turn.seq === prior.turn.seq) continue
    entries.set(entry.turn.id, entry)
  }
  return {
    ...current,
    ...incoming,
    total: Math.max(current.total, incoming.total),
    entries: [...entries.values()].sort((a, b) => a.index - b.index),
  }
}

// Only a successful head fetch can clear a head error or invalidation. Patching
// the data field keeps those independent of scroll, background and stream reads.
function patchTimeline(client: QueryClient, page: Snapshot, mode: 'refresh' | 'expand') {
  const queryKey = ['chat', page.topic]
  const query = client.getQueryCache().find<Snapshot>({ queryKey, exact: true })
  if (!query) {
    if (mode === 'expand') client.setQueryData(queryKey, page)
    return
  }
  const current = query.state.data
  const data = current ? replaceEqualDeep(current, merge(current, page, mode)) : page
  if (data !== current) query.setState({ data })
}

// A topic owns its background reader. Its requests are independent of both the
// newest page's fetch signal and the user's explicit scroll / locate request.
export function createTimeline(client: QueryClient, topic: number) {
  const key = ['chat', topic] as const
  let reading: AbortController | undefined
  let queued: { head: Set<string>; covered: Set<string> } | undefined

  async function refreshEarlier(fresh: Set<string>) {
    if (reading) {
      queued = { head: fresh, covered: new Set(fresh) }
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    reading = controller
    try {
      const previous = client.getQueryData<Snapshot>(key)
      if (!previous) return
      const earlier = previous.entries.filter(entry => !fresh.has(entry.turn.id))
      if (!earlier.length && !previous.staleEarlier) return
      const entries: Page['entries'] = []
      let staleEarlier = false
      for (let i = 0; i < earlier.length; ) {
        const start = earlier[i]!.index
        let limit = 1
        while (limit < timelinePageSize && earlier[i + limit]?.index === start + limit) limit++
        try {
          // Only requests started after a newer head can count towards its refresh.
          // Another tick replaces this set, so an in-flight read never certifies itself.
          const pendingAtStart = queued
          const page = await readPage(`?start=${start}&limit=${limit}${topicParam(topic, '&')}`, signal)
          if (signal.aborted) return
          if (page.topic !== topic) throw Error('话题不一致')
          entries.push(...page.entries)
          if (pendingAtStart) for (const entry of page.entries) pendingAtStart.covered.add(entry.turn.id)
        } catch {
          if (signal.aborted) return
          staleEarlier = true
          break
        }
        i += limit
      }
      // A later head can pin a previously historical turn, including a card
      // change that leaves generation and seq untouched.
      const pinned = queued?.head
      const history = pinned ? entries.filter(entry => !pinned.has(entry.turn.id)) : entries
      patchTimeline(client, { topic, total: previous.total, entries: history, staleEarlier }, 'refresh')
    } finally {
      if (reading === controller) {
        reading = undefined
        const next = queued
        queued = undefined
        if (next) void refreshEarlier(next.covered)
      }
    }
  }

  const options = queryOptions<Snapshot>({
    refetchInterval: q => q.state.data?.entries.some(e=>e.turn.deferred) ? 1200 : false,
    queryKey: key,
    gcTime: 0,
    queryFn: async ({ signal }): Promise<Snapshot> => {
      const latest = await readPage(topicParam(topic, '?'), signal)
      signal.throwIfAborted()
      if (latest.topic !== topic) throw Error('话题不一致')
      void refreshEarlier(new Set(latest.entries.map(entry => entry.turn.id)))
      return latest
    },
    // Merge at commit time so a page can never replace an intervening stream
    // update, user expansion or a newer generation of the same turn.
    structuralSharing: (oldData, newData) => {
      const current = oldData as Snapshot | undefined
      const incoming = newData as Snapshot
      return current ? replaceEqualDeep(current, merge(current, incoming)) : incoming
    },
  })

  function update(turn: typeof Turn._output) {
    if (turn.topic !== topic) return
    const current = client.getQueryData<Snapshot>(key)
    const entry = current?.entries.find(entry => entry.turn.id === turn.id)
    if (current && entry) patchTimeline(client, { topic, total: current.total, entries: [{ ...entry, turn }] }, 'refresh')
  }

  async function load(query: string, signal: AbortSignal, beforeMerge?: () => void) {
    const withTopic = query.includes('around=')
      ? query
      : query + topicParam(topic, query.includes('?') ? '&' : '?')
    let before = currentProgress(client)
    const changed = () => {
      const now = currentProgress(client)
      return before?.chat !== now?.chat || before?.artifacts !== now?.artifacts
    }
    let page = await readPage(withTopic, signal)
    signal.throwIfAborted()
    // A head refresh cannot cover the part of this range that was never in
    // cache. Recheck it once, then let the regular reader absorb further ticks.
    if (changed()) {
      before = currentProgress(client)
      page = await readPage(withTopic, signal)
      signal.throwIfAborted()
    }
    beforeMerge?.()
    patchTimeline(client, page, 'expand')
    if (changed()) void refreshQueries(client, ['chat', page.topic])
    return page.topic
  }

  function dispose() {
    queued = undefined
    reading?.abort()
    reading = undefined
  }

  return { options, update, load, dispose, refetch: () => refreshQueries(client, key) }
}

export function useChatTopics(enabled = true) {
  return useQuery({
    queryKey: ['chat-topics'],
    enabled,
    gcTime: 0,
    queryFn: async () => {
      const response = await fetch('/api/private/chat/topics')
      if (response.status === 401) {
        window.dispatchEvent(
          new CustomEvent('aide:unauthorized', { detail: '登录已过期，请重新登录' }),
        )
        throw Error('会话已失效')
      }
      if (!response.ok) throw Error('无法读取话题列表')
      return ChatTopics.parse(await response.json())
    },
  })
}

export function useTimeline(
  topic: number = MAIN_TOPIC_ID,
  onTopicResolved?: (resolvedTopic: number) => void,
) {
  const client = useQueryClient()
  const loading = useRef<AbortController | null>(null)
  const [error, setError] = useState('')
  const [paging, setPaging] = useState(false)
  const timeline = useMemo(() => createTimeline(client, topic), [client, topic])

  useEffect(() => {
    setPaging(false)
    setError('')
    return () => {
      loading.current?.abort()
      loading.current = null
      timeline.dispose()
    }
  }, [timeline])

  const { data, isError } = useQuery(timeline.options)

  async function load(
    query: string,
    beforeMerge?: () => void,
  ) {
    loading.current?.abort()
    const controller = new AbortController()
    loading.current = controller
    setPaging(true)
    setError('')
    try {
      const resolved = await timeline.load(query, controller.signal, beforeMerge)
      if (!controller.signal.aborted && resolved !== topic) onTopicResolved?.(resolved)
    } catch {
      if (!controller.signal.aborted) setError('无法加载这段对话，请重试')
    } finally {
      if (loading.current === controller) {
        loading.current = null
        setPaging(false)
      }
    }
  }

  return {
    data,
    paging,
    refetch: timeline.refetch,
    load,
    update: timeline.update,
    error,
    headError: isError,
  }
}

export function useTimelineSearch(text: string) {
  const term = text.trim()
  const [skip, setSkip] = useState(0)
  const [settled, setSettled] = useState('')
  useEffect(() => {
    setSkip(0)
    setSettled('')
    if (!term) return
    const timer = setTimeout(() => setSettled(term), 180)
    return () => clearTimeout(timer)
  }, [term])
  const result = useQuery({
    queryKey: ['timeline-search', term, skip],
    enabled: !!term && settled === term,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const response = await fetch('/api/private/chat/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ term, skip }),
        signal,
      })
      if (!response.ok) throw Error('搜索失败')
      return TimelineMatches.parse(await response.json())
    },
  })
  return {
    ...result,
    skip,
    next: () => setSkip(skip + timelinePageSize),
    previous: () => setSkip(Math.max(0, skip - timelinePageSize)),
  }
}
