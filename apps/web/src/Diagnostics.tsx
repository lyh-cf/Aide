import React from 'react'
import { useQuery } from '@tanstack/react-query'
import { formatTime } from './time.js'

export function Diagnostics() {
  const [open, setOpen] = React.useState(false)
  const query = useQuery({
    enabled: open,
    queryKey: ['diagnostics'],
    queryFn: async () => {
      const response = await fetch('/api/private/diagnostics')
      if (!response.ok) throw Error('读取诊断失败')
      return response.json()
    },
    refetchInterval: 5000,
  })
  const data = query.data
  return (
    <details
      className="diagnostics settings-card"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>开发诊断</summary>
      <small className="card-desc">
        仅显示元数据、用量、上下文裁剪和恢复记录；不包含密钥、记忆原文或报告正文。
      </small>
      {query.isError ? (
        <span role="alert">读取诊断失败，请稍后重试</span>
      ) : !data ? (
        <span>正在读取…</span>
      ) : (
        <>
          <div className="rail-metrics">
            <div className="metric-tile">
              <strong>{data.runs.length}</strong>
              <small>运行记录</small>
            </div>
            <div className="metric-tile">
              <strong>{data.schedules.length}</strong>
              <small>调度计划</small>
            </div>
            <div className="metric-tile">
              <strong>{data.observations.length}</strong>
              <small>观察来源</small>
            </div>
          </div>
          <h4>执行尝试与用量</h4>
          {data.runs.length === 0 ? (
            <small className="muted-hint">暂无后台执行记录</small>
          ) : (
            data.runs.map((run: any) => (
              <div key={run.id} className="diagnostic-row">
                <strong>{run.delegation.slice(0, 8)}</strong> · {run.state} ·
                尝试 {run.attempt ? run.attempt.slice(0, 8) : '无'} · 预算{' '}
                {(Number(run.reserved ?? 0) / 1000000).toFixed(2)} USD · 重试{' '}
                {run.retries}
                {run.lastError && (
                  <div role="alert" className="inline-feedback error">
                    {run.lastError}
                  </div>
                )}
              </div>
            ))
          )}
          <h4>上下文组成与裁剪</h4>
          {data.context.length === 0 ? (
            <small className="muted-hint">尚未触发长上下文卸载</small>
          ) : (
            data.context.map((event: any, index: number) => (
              <div key={index} className="diagnostic-row">
                <small>
                  {formatTime(event.at)} · {event.payload}
                </small>
              </div>
            ))
          )}
          <h4>事件计数</h4>
          <div className="diagnostic-row">
            {data.eventCounts.length
              ? data.eventCounts
                  .map((item: any) => `${item.kind}: ${item.count}`)
                  .join(' · ')
              : '无'}
          </div>
          <h4>计划与来源健康</h4>
          <div className="diagnostic-row">
            {data.schedules.length
              ? data.schedules
                  .map(
                    (item: any) =>
                      `${item.delegation.slice(0, 8)}:${item.status}`,
                  )
                  .join(' · ')
              : '暂无计划'}
          </div>
          {data.observations.length > 0 && (
            <div className="diagnostic-row">
              {data.observations
                .map(
                  (item: any) =>
                    `${item.label}:${item.coverage}(失败${item.consecutiveFailures})`,
                )
                .join(' · ')}
            </div>
          )}
        </>
      )}
    </details>
  )
}
