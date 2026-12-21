import './theme-tokens.css'
import './workspace-shell.css'
import './cards-forms.css'
import './chat-view.css'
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
  // 连得上时不占位置；断开时才提示，并给出重新连接
  const statusBadge = (
    <div className="service-status-wrap" role="status">
      {query.isError && (
        <>
          <p className="service-pill" data-state="error">
            连接失败
          </p>
          <button
            type="button"
            className="reconnect-btn"
            onClick={() => void query.refetch()}
          >
            重新连接
          </button>
        </>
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
