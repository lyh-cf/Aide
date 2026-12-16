import './status.css'
import './api.js'
import { Account } from './Account.js'
import React from 'react'
import { createRoot } from 'react-dom/client'
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from '@tanstack/react-query'
import { ServiceStatus } from '@aide/contracts'

function App() {
  const query = useQuery({
    queryKey: ['status'],
    queryFn: async () => {
      const response = await fetch('/api/status', {
        signal: AbortSignal.timeout(4000),
      })
      if (!response.ok) throw Error('服务不可用')
      return ServiceStatus.parse(await response.json())
    },
    retry: false,
    refetchInterval: (q) => (q.state.status === 'error' ? false : 2000),
  })
  const statusBadge = (
    <div className="service-status-wrap">
      <p className="service-pill" role="status" data-state={query.status}>
        {query.isError
          ? '连接失败'
          : query.isSuccess
            ? '服务在线'
            : '正在连接…'}
      </p>
      {query.isError && (
        <button
          type="button"
          className="reconnect-btn"
          onClick={() => void query.refetch()}
        >
          重新连接
        </button>
      )}
    </div>
  )
  return <Account statusBadge={statusBadge} />
}

createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={new QueryClient()}>
    <App />
  </QueryClientProvider>,
)
