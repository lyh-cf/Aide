import React, { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { TopicEpochsResponse } from '@aide/contracts'
import { formatTime } from './time.js'

export function TopicContextBar({ topic, disabled, memoryDisabled }: { topic: number; disabled?: boolean; memoryDisabled?: boolean }) {
  const client = useQueryClient()
  const [open, setOpen] = useState(false)
  const [focus, setFocus] = useState('')
  const [compacting, setCompacting] = useState(false)
  const [feedback, setFeedback] = useState('')

  const query = useQuery({
    queryKey: ['topic-epochs', topic],
    gcTime: 0,
    queryFn: async () => {
      const res = await fetch(`/api/private/chat/topics/${topic}/epochs`)
      if (!res.ok) return null
      return TopicEpochsResponse.parse(await res.json())
    },
  })

  const data = query.data
  if (!data || (data.compactionCount === 0 && data.activeTurns < 5)) return null

  const usagePct = Math.min(100, Math.round((data.estimatedTokens / Math.max(1, data.budgetTokens)) * 100))

  async function runCompact(event: React.FormEvent) {
    event.preventDefault()
    if (compacting || disabled) return
    setCompacting(true)
    setFeedback('')
    try {
      const res = await fetch(`/api/private/chat/topics/${topic}/compact`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(focus.trim() ? { focus: focus.trim() } : {}),
          ...(memoryDisabled ? { memoryDisabled: true } : {}),
        }),
      })
      if (!res.ok) throw Error('压缩请求失败')
      const body = (await res.json()) as { compacted?: boolean } & typeof TopicEpochsResponse._output
      const parsed = TopicEpochsResponse.parse({
        topic: body.topic,
        compactionCount: body.compactionCount,
        estimatedTokens: body.estimatedTokens,
        budgetTokens: body.budgetTokens,
        activeTurns: body.activeTurns,
        compactedTurns: body.compactedTurns,
        epochs: body.epochs,
      })
      client.setQueryData(['topic-epochs', topic], parsed)
      setFocus('')
      setFeedback(body.compacted ? `已完成第 ${parsed.compactionCount} 代上下文压缩` : '当前活跃轮次不足，无需压缩')
    } catch {
      setFeedback('压缩失败，请稍后重试')
    } finally {
      setCompacting(false)
    }
  }

  return (
    <div className="topic-context-bar" aria-label="话题上下文与压缩状态">
      <div className="topic-context-summary">
        <small className="meta-line">
          上下文约 {usagePct}%（{data.activeTurns} 轮活跃
          {data.compactionCount > 0 ? ` · 已归档 ${data.compactedTurns} 轮 / ${data.compactionCount} 代检查点` : ''}）
        </small>
        <button
          type="button"
          className="quiet btn-sm"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? '收起检查点' : '上下文与检查点'}
        </button>
      </div>
      {open && (
        <div className="topic-context-panel">
          <form className="compact-form" onSubmit={(e) => void runCompact(e)}>
            <label>
              手动压缩引导（可选，指定希望重点保留的约束或结论）
              <input
                type="text"
                maxLength={300}
                value={focus}
                disabled={compacting || disabled}
                onChange={(e) => setFocus(e.target.value)}
                placeholder="例如：重点保留全部预算数字与已确认的接口方案"
              />
            </label>
            <div className="controls">
              <button type="submit" className="btn-sm" disabled={compacting || disabled || data.activeTurns <= 4}>
                {compacting ? '正在压缩…' : '立即压缩此话题'}
              </button>
              {feedback && <small role="status">{feedback}</small>}
            </div>
          </form>
          {data.epochs.length > 0 ? (
            <div className="topic-epoch-list">
              {data.epochs.map((ep) => (
                <details key={ep.id} className="topic-epoch-item">
                  <summary>
                    第 {ep.epochNo} 代检查点 · 归档 {ep.memberCount} 轮 · {formatTime(ep.createdAt)}
                  </summary>
                  <pre className="library-preview">{ep.summary}</pre>
                </details>
              ))}
            </div>
          ) : (
            <small className="meta-line">当前话题尚未生成历史检查点。</small>
          )}
        </div>
      )}
    </div>
  )
}
