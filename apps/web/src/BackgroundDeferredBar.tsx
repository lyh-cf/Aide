import { PendingDeferredCalls } from '@aide/contracts'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { DeferredCallCard } from './DeferredCallCard.js'
import { api } from './chatApi.js'

export function BackgroundDeferredBar({ topic }: { topic: number }) {
  const client = useQueryClient()
  const { data, refetch } = useQuery({
    queryKey: ['deferred', topic],
    gcTime: 0,
    queryFn: async () => {
      const res = await fetch(`${api}/deferred?topic=${topic}`)
      if (!res.ok) return []
      return PendingDeferredCalls.parse(await res.json())
    },
  })
  if (!data?.length) return null
  async function refresh() {
    await Promise.all([
      refetch(),
      client.invalidateQueries({ queryKey: ['chat'] }),
      client.invalidateQueries({ queryKey: ['delegations'] }),
      client.invalidateQueries({ queryKey: ['timers'] }),
    ])
  }
  return (
    <div className="background-deferred-bar" aria-label="后台待确认操作">
      {data.map((card) => (
        <DeferredCallCard key={card.id} card={card} refresh={refresh} />
      ))}
    </div>
  )
}
