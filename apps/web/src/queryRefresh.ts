import type { Query, QueryClient, QueryKey } from '@tanstack/react-query'

// Joining a request alone can lose a change made after that request read its data.
// Keep one follow-up per live query, including during the initial mount fetch.
const trailing = new WeakMap<Query, Promise<void>>()

export async function refreshQueries(client: QueryClient, queryKey: QueryKey) {
  const cache = client.getQueryCache()
  await Promise.all(cache.findAll({ queryKey }).map(query => {
    const refresh = () => client.invalidateQueries(
      { queryKey: query.queryKey, exact: true },
      { cancelRefetch: false },
    )
    const pending = query.promise
    if (!pending || query.state.fetchStatus === 'idle') return refresh()
    const existing = trailing.get(query)
    if (existing) return existing
    const follow = () => {
      trailing.delete(query)
      if (cache.get(query.queryHash) !== query) return
      // Navigation can detach and reattach an observer while this read runs.
      if (query.isActive()) return refresh()
      query.invalidate()
    }
    const settled = () => undefined
    const job = pending.then(settled, settled).then(follow)
    trailing.set(query, job)
    return job
  }))
}
