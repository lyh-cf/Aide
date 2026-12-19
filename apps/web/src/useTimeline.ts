import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { TimelineMatches, TimelinePage, timelinePageSize, type Turn } from '@aide/contracts'

type Page = typeof TimelinePage._output
type Snapshot = Page & { staleEarlier?: boolean }
const key = ['chat']

async function readPage(query: string, signal: AbortSignal) {
  const response = await fetch('/api/private/chat/page' + query, { signal })
  if (response.status === 401) window.dispatchEvent(new CustomEvent('aide:unauthorized', { detail: '登录已过期，请重新登录' }))
  if (!response.ok) throw Error('无法读取对话记录')
  return TimelinePage.parse(await response.json())
}

function merge(current: Page, incoming: Page): Page {
  const entries = new Map(current.entries.map((entry) => [entry.turn.id, entry]))
  for (const entry of incoming.entries) entries.set(entry.turn.id, entry)
  return { total: Math.max(current.total, incoming.total), entries: [...entries.values()].sort((a, b) => a.index - b.index) }
}

export function useTimeline() {
  const client = useQueryClient()
  const loading = useRef<AbortController | null>(null)
  const [error, setError] = useState('')
  useEffect(() => () => loading.current?.abort(), [])
  const { data, refetch, isError } = useQuery({
    queryKey: key,
    gcTime: 0,
    queryFn: async ({ signal }): Promise<Snapshot> => {
      const latest = await readPage('', signal)
      const previous = client.getQueryData<Page>(key)
      if (!previous) return latest
      const fresh = new Map(latest.entries.map((entry) => [entry.turn.id, entry]))
      const earlier = previous.entries.filter((entry) => !fresh.has(entry.turn.id))
      for (let i = 0; i < earlier.length;) {
        const start = earlier[i]!.index
        let limit = 1
        while (limit < timelinePageSize && earlier[i + limit]?.index === start + limit) limit++
        try {
          const page = await readPage(`?start=${start}&limit=${limit}`, signal)
          for (const row of page.entries) fresh.set(row.turn.id, row)
        } catch (cause) {
          if (signal.aborted) throw cause
          return { ...merge(client.getQueryData<Page>(key) ?? previous, latest), staleEarlier: true }
        }
        i += limit
      }
      const current = client.getQueryData<Page>(key) ?? previous
      const entries = current.entries.map((entry) => fresh.get(entry.turn.id) ?? entry)
      return merge({ total: current.total, entries }, latest)
    },
  })

  async function load(query: string, beforeMerge: () => void) {
    loading.current?.abort()
    const controller = new AbortController()
    loading.current = controller
    setError('')
    try {
      const page = await readPage(query, controller.signal)
      if (controller.signal.aborted) return
      beforeMerge()
      client.setQueryData<Snapshot>(key, (prior) => prior ? { ...prior, ...merge(page, prior) } : page)
    } catch {
      if (!controller.signal.aborted) setError('无法加载这段对话，请重试')
    }
  }

  function update(turn: typeof Turn._output) {
    client.setQueryData<Page>(key, (prior) => prior && ({
      ...prior,
      entries: prior.entries.map((entry) => entry.turn.id === turn.id ? { ...entry, turn } : entry),
    }))
  }
  return { data, refetch, load, update, error: error || (isError ? '无法刷新对话，请重试' : '') }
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
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ term, skip }), signal,
      })
      if (!response.ok) throw Error('搜索失败')
      return TimelineMatches.parse(await response.json())
    },
  })
  return {
    ...result, skip,
    next: () => setSkip(skip + timelinePageSize),
    previous: () => setSkip(Math.max(0, skip - timelinePageSize)),
  }
}
