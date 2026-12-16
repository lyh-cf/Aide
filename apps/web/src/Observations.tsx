import React, { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ObservationOverview } from '@aide/contracts'

const coverageLabels: Record<string, string> = {
  complete: '完整',
  partial: '部分',
  failed: '失败',
  unknown: '未知',
}
const changeLabels: Record<string, string> = {
  new: '新增',
  updated: '实质修改',
  missing: '暂缺',
  removed: '确认移除',
  reappeared: '重新出现',
}

export function ObservationPanel({ delegation }: { delegation: string }) {
  const client = useQueryClient()
  const [note, setNote] = useState('')
  const query = useQuery({
    queryKey: ['observations', delegation],
    queryFn: async () =>
      ObservationOverview.parse(
        await (
          await fetch('/api/private/observations/' + delegation)
        ).json(),
      ),
  })
  const data = query.data
  async function refresh() {
    await client.invalidateQueries({ queryKey: ['observations', delegation] })
  }
  async function check() {
    const response = await fetch(
      '/api/private/observations/' + delegation + '/check',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      },
    ).catch(() => null)
    setNote(response?.ok ? '已检查来源' : '检查失败')
    await refresh()
  }
  return (
    <details className="observation-panel">
      <summary>持续观察来源</summary>
      <div className="controls">
        <button type="button" className="quiet" onClick={() => void check()}>
          立即检查来源
        </button>
        {note && <span role="status">{note}</span>}
      </div>
      <form
        className="compact-form"
        onSubmit={async (event) => {
          event.preventDefault()
          const form = event.currentTarget
          const fd = new FormData(form)
          const response = await fetch('/api/private/observations', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              delegation,
              kind: fd.get('kind'),
              url: fd.get('url'),
              label: fd.get('label'),
              firstBehavior: fd.get('firstBehavior'),
              notifyPolicy: fd.get('notifyPolicy'),
            }),
          }).catch(() => null)
          setNote(
            response?.ok
              ? '来源已配置'
              : response?.status === 422
                ? '来源配置失败：请输入公开 HTTP(S) 地址'
                : '来源配置失败',
          )
          if (response?.ok) form.reset()
          await refresh()
        }}
      >
        <div className="form-grid-2">
          <label>
            来源类型
            <select name="kind">
              <option value="jobs">公开招聘岗位 JSON</option>
              <option value="releases">公开版本发布 JSON</option>
            </select>
          </label>
          <label>
            来源名称
            <input name="label" required placeholder="如：Stripe 招聘 / Runtime 发布" />
          </label>
        </div>
        <label>
          来源地址
          <input name="url" required placeholder="https://..." />
        </label>
        <div className="form-grid-2">
          <label>
            首次行为
            <select name="firstBehavior">
              <option value="baseline">静默建立基准</option>
              <option value="notify">展示已有内容</option>
            </select>
          </label>
          <label>
            通知策略
            <select name="notifyPolicy">
              <option value="generic">通用变化通知</option>
              <option value="manual">仅保留供匹配或追踪</option>
            </select>
          </label>
        </div>
        <div className="form-actions">
          <button type="submit" className="btn-sm">添加来源</button>
        </div>
      </form>
      {data?.sources.map((source) => (
        <section key={source.id} aria-label={'观察来源 ' + source.label}>
          <strong>{source.label}</strong>
          <div>
            覆盖：{coverageLabels[source.coverage]} · 对象 {source.objects} · 待分析 {source.pending}
            {source.lastUnchanged !== null ? ` · 本次未变 ${source.lastUnchanged}` : ''}
          </div>
          {source.unverifiedSince !== null && (
            <div role="alert">
              无法核实区间：
              {source.lastSuccess
                ? '自 ' + new Date(source.unverifiedSince).toLocaleString()
                : '尚无成功检查'}
            </div>
          )}
          <small>
            最近检查：{source.lastChecked ? new Date(source.lastChecked).toLocaleString() : '尚未'}
            {' · '}上次成功：{source.lastSuccess ? new Date(source.lastSuccess).toLocaleString() : '尚未'}
            {source.consecutiveFailures > 0
              ? ` · 连续失败 ${source.consecutiveFailures} 次`
              : ''}
            {source.nextAttempt ? ` · 下次重试 ${new Date(source.nextAttempt).toLocaleString()}` : ''}
          </small>
          {source.lastError && <div role="alert">{source.lastError}</div>}
        </section>
      ))}
      {data?.changes.map((change) => (
        <div key={change.id} className="observation-change">
          <strong>{changeLabels[change.kind] ?? change.kind}</strong> · {change.title}
          <small>
            {[change.company, change.city, change.fields.join('、')].filter(Boolean).join(' · ')}
            {' · '}{change.analysisState === 'notified' ? '已通知' : change.analysisState === 'analyzed' ? '仅保留' : '待分析'}
          </small>
          {change.url && (
            <a href={change.url} target="_blank" rel="noreferrer">原文链接</a>
          )}
        </div>
      ))}
    </details>
  )
}
