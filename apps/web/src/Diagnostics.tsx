import React from 'react'
import { useQuery } from '@tanstack/react-query'

export function Diagnostics() {
  const query = useQuery({
    queryKey: ['diagnostics'],
    queryFn: async () => await (await fetch('/api/private/diagnostics')).json(),
    refetchInterval: 5000,
  })
  const data = query.data
  if (!data) return null
  return (
    <details className="diagnostics">
      <summary>开发诊断</summary>
      <small>仅显示元数据、用量、上下文裁剪和恢复记录；不包含密钥或记忆原文。</small>
      <h4>执行尝试与用量</h4>
      {data.runs.map((run: any) => (
        <div key={run.id} className="diagnostic-row">
          <strong>{run.delegation}</strong> · {run.state} · 尝试 {run.attempt ?? '无'} · 预算 {run.reserved} ·
          重试 {run.retries}
          {run.lastError && <div role="alert">{run.lastError}</div>}
        </div>
      ))}
      <h4>上下文组成与裁剪</h4>
      {data.context.map((event: any, index: number) => (
        <div key={index} className="diagnostic-row">
          <small>{new Date(event.at).toLocaleString()} · {event.payload}</small>
        </div>
      ))}
      <h4>事件计数</h4>
      <div>{data.eventCounts.map((item: any) => `${item.kind}:${item.count}`).join(' · ')}</div>
      <h4>计划与来源健康</h4>
      <div>{data.schedules.map((item: any) => `${item.delegation.slice(0, 8)}:${item.status}`).join(' · ')}</div>
      <div>
        {data.observations
          .map((item: any) => `${item.label}:${item.coverage}(失败${item.consecutiveFailures})`)
          .join(' · ')}
      </div>
    </details>
  )
}
