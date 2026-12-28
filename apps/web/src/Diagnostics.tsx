import React from 'react'
import { useQuery } from '@tanstack/react-query'
import { DiagnosticsOverview } from '@aide/contracts'
import { formatTime } from './time.js'

function HealthSummary({ data }: { data: DiagnosticsOverview }) {
  const { promptCache, channels, compaction, storage, security } = data
  const { runOutcomes: outcomes, outboxBySurface } = data
  const inbox = channels.inboundByState
  return (
    <>
      <h4>运行概况</h4>
      <div className="diagnostic-row">
        <strong>提示缓存命中率 {(promptCache.hitRate * 100).toFixed(1)}%</strong>
        <div>输入 {promptCache.inputTokens} · 输出 {promptCache.outputTokens} · 缓存读取 {promptCache.cacheReadTokens} · 写入 {promptCache.cacheWriteTokens}</div>
      </div>
      <div className="diagnostic-row">
        <div>收件箱 · 待处理 {(inbox.queued ?? 0) + (inbox.running ?? 0)} · 失败 {inbox.failed ?? 0}</div>
        <div>发件箱 · 待送达 {channels.pendingOutbox}（含重试积压 {channels.outboxRetryBacklog}）· 失败 {channels.failedOutbox}</div>
      </div>
      <div className="diagnostic-row">
        <strong>运行结果</strong>
        <div>已交付 {outcomes.delivered} · 静默 {outcomes.silent} · 待确认 {outcomes.deferred} · 失败 {outcomes.failed} · 已取消 {outcomes.cancelled}</div>
      </div>
      <div className="diagnostic-row">
        <strong>分渠道投递</strong>
        {(['web', 'feishu', 'telegram'] as const).map(key => {
          const counts = outboxBySurface[key]
          return <div key={key}>{{ web: '网页', feishu: '飞书', telegram: 'Telegram' }[key]} · 待送达 {counts.pending} · 已送达 {counts.sent} · 失败 {counts.failed}</div>
        })}
      </div>
      <div className="diagnostic-row">
        <div>话题 {compaction.topicCount} · 已压缩 {compaction.checkpointCount} 次</div>
        <div>核心记忆 {compaction.activeCoreMemories} · 情景记忆 {compaction.activeEpisodicMemories}</div>
      </div>
      <div className="diagnostic-row">
        <div>数据库 · {storage.journalMode.toUpperCase()} · 约 {(storage.approxBytes / 1_048_576).toFixed(1)} MiB</div>
        <div>待结算沙盒 {storage.pendingSandboxSettlements}</div>
      </div>
      <div className="diagnostic-row">
        <div>外部内容标记 {security.taintedTurns} · 历史继承 {security.historyTaintedTurns} · 已中断 {security.interruptedTurns}</div>
        <div>巡检连续失败 {security.readFailedStreaks} 项（活跃委托，至少 3 次）</div>
      </div>
    </>
  )
}

export function Diagnostics() {
  const [open, setOpen] = React.useState(false)
  const query = useQuery({
    enabled: open,
    queryKey: ['diagnostics'],
    queryFn: async () => {
      const response = await fetch('/api/private/diagnostics')
      if (!response.ok) throw Error('读取诊断失败')
      return DiagnosticsOverview.parse(await response.json())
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
        仅显示元数据、用量和恢复记录。不包含密钥、记忆原文或报告正文。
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
              <strong>{data.attempts.length}</strong>
              <small>近期尝试</small>
            </div>
          </div>
          {data.dreaming && <small className="card-desc">
            记忆整理已完成 {data.dreaming.totalCompleted} 次 · 活跃任务 {data.dreaming.activeTaskProgress} · 有效报告 {data.dreaming.activeReportedItems}
          </small>}
          <HealthSummary data={data} />
          <h4>执行尝试与用量</h4>
          {data.runs.length === 0 ? (
            <small className="muted-hint">暂无后台执行记录</small>
          ) : (
            data.runs.map(run => (
              <div key={run.id} className="diagnostic-row">
                <strong>{run.delegation.slice(0, 8)}</strong> · {run.state} ·
                尝试 {run.attempts} 次 · 调用 {run.calls} 次 · 输入 {run.inputTokens} · 输出 {run.outputTokens}
                {run.lastError && (
                  <div role="alert" className="inline-feedback error">
                    {run.lastError}
                  </div>
                )}
              </div>
            ))
          )}
          <h4>近期执行尝试</h4>
          {data.attempts.map(attempt => (
            <div key={attempt.run + ':' + attempt.attempt} className="diagnostic-row">
              {formatTime(attempt.started)} · 第 {attempt.attempt} 次 · {attempt.state}
            </div>
          ))}
          <h4>事件计数</h4>
          <div className="diagnostic-row">
            {data.eventCounts.length
              ? data.eventCounts
                  .map(item => `${item.kind} ${item.count}`)
                  .join(' · ')
              : '无'}
          </div>
          <h4>计划与来源健康</h4>
          <div className="diagnostic-row">
            {data.schedules.length
              ? data.schedules
                  .map(
                    item => `${item.delegation.slice(0, 8)} · ${item.status}`,
                  )
                  .join(' · ')
              : '暂无计划'}
          </div>
        </>
      )}
    </details>
  )
}
