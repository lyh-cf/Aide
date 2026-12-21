import React from 'react'
import { Delegations } from '@aide/contracts'
import { useQuery, useQueryClient } from '@tanstack/react-query'
const base = '/api/private/delegations'
const progressStreams = new WeakMap<
  ReturnType<typeof useQueryClient>,
  { events: EventSource; refs: number }
>()

export function useDelegations(enabled = true) {
  const client = useQueryClient()
  React.useEffect(() => {
    if (!enabled) return
    let entry = progressStreams.get(client)
    if (!entry) {
      const events = new EventSource('/api/private/progress')
      let last = -1
      events.onopen = () => {
        last = -1
      }
      events.onmessage = (event) => {
        const version = Number(event.data)
        if (!Number.isSafeInteger(version) || version <= last) return
        last = version
        for (const key of [
          'delegations',
          'artifacts',
          'browser-sites',
          'channels',
          'notifications',
          'memories-all',
          'memories',
          'chat',
          'chat-topics',
        ]) {
          const filter = { queryKey: [key] }
          void client
            .cancelQueries(filter)
            .then(() => client.invalidateQueries(filter))
        }
      }
      entry = { events, refs: 0 }
      progressStreams.set(client, entry)
    }
    entry.refs += 1
    return () => {
      const current = progressStreams.get(client)
      if (!current) return
      current.refs -= 1
      if (current.refs <= 0) {
        current.events.close()
        progressStreams.delete(client)
      }
    }
  }, [client, enabled])
  return useQuery({
    queryKey: ['delegations'],
    enabled,
    gcTime: 0,
    queryFn: async () => Delegations.parse(await (await fetch(base)).json()),
  })
}

