import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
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

function merge(current: Page, incoming: Page): Page {
  const entries = new Map(current.entries.map((entry) => [entry.turn.id, entry]))
  for (const entry of incoming.entries) {
    const prior = entries.get(entry.turn.id)
    if (!prior || !older(entry.turn, prior.turn)) entries.set(entry.turn.id, entry)
  }
  return {
    topic: incoming.topic,
    total: Math.max(current.total, incoming.total),
    entries: [...entries.values()].sort((a, b) => a.index - b.index),
  }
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
  const key = ['chat', topic]

  useEffect(() => {
    loading.current?.abort()
    loading.current = null
    setPaging(false)
    setError('')
  }, [topic])

  useEffect(() => () => loading.current?.abort(), [])

  const { data, refetch, isError } = useQuery({
    queryKey: key,
    gcTime: 0,
    queryFn: async ({ signal }): Promise<Snapshot> => {
      const latest = await readPage(topicParam(topic, '?'), signal)
      const previous = client.getQueryData<Page>(key)
      if (!previous) return latest
      const fresh = new Map(latest.entries.map((entry) => [entry.turn.id, entry]))
      const earlier = previous.entries.filter((entry) => !fresh.has(entry.turn.id))
      for (let i = 0; i < earlier.length; ) {
        const start = earlier[i]!.index
        let limit = 1
        while (
          limit < timelinePageSize &&
          earlier[i + limit]?.index === start + limit
        )
          limit++
        try {
          const page = await readPage(
            `?start=${start}&limit=${limit}${topicParam(topic, '&')}`,
            signal,
          )
          for (const row of page.entries) fresh.set(row.turn.id, row)
        } catch (cause) {
          if (signal.aborted) throw cause
          return {
            ...merge(client.getQueryData<Page>(key) ?? previous, latest),
            staleEarlier: true,
          }
        }
        i += limit
      }
      const current = client.getQueryData<Page>(key) ?? previous
      return merge(current, { ...latest, entries: [...fresh.values()] })
    },
  })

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
      const withTopic = query.includes('around=')
        ? query
        : query + topicParam(topic, query.includes('?') ? '&' : '?')
      const page = await readPage(withTopic, controller.signal)
      if (controller.signal.aborted) return
      beforeMerge?.()
      if (page.topic !== topic) {
        client.setQueryData<Snapshot>(['chat', page.topic], prior => prior ? merge(prior, page) : page)
        onTopicResolved?.(page.topic)
      } else {
        client.setQueryData<Snapshot>(key, (prior) =>
          prior ? { ...prior, ...merge(page, prior) } : page,
        )
      }
    } catch {
      if (!controller.signal.aborted) setError('无法加载这段对话，请重试')
    } finally {
      if (loading.current === controller) {
        loading.current = null
        setPaging(false)
      }
    }
  }

  function update(turn: typeof Turn._output) {
    client.setQueryData<Page>(['chat', turn.topic], (prior) =>
      prior && {
        ...prior,
        entries: prior.entries.map((entry) =>
          entry.turn.id === turn.id && !older(turn, entry.turn) ? { ...entry, turn } : entry,
        ),
      },
    )
  }

  return {
    data,
    paging,
    refetch,
    load,
    update,
    error: error || (isError ? '无法刷新对话，请重试' : ''),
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
