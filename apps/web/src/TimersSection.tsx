import React, { useState } from 'react'
import { type FollowupTimer } from '@aide/contracts'
import { useQueryClient } from '@tanstack/react-query'
import { formatTime } from './time.js'

const status = {
  pending: '等待中', running: '执行中', deferred: '待确认', retry: '等待重试', done: '已完成', cancelled: '已取消', failed: '跟进失败',
} satisfies Record<FollowupTimer['status'], string>

function TimerRow({ timer }: { timer: FollowupTimer }) {
  const client = useQueryClient()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const live = ['pending', 'running', 'deferred', 'retry'].includes(timer.status)
  const tone = timer.status === 'failed' || timer.status === 'retry' ? 'badge-warn' : live ? 'badge-ok' : 'badge-muted'

  async function cancel() {
    setBusy(true)
    setError('')
    try {
      const response = await fetch(`/api/private/timers/${timer.id}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      if (!response.ok && response.status !== 409 && response.status !== 404) throw Error()
      await client.invalidateQueries({ queryKey: ['timers'] })
    } catch {
      setError('未能取消，请重试。')
    } finally {
      setBusy(false)
    }
  }

  return (
    <article className="agreement">
      <div className="agreement-header">
        <div className="agreement-status-line">
          <strong>{timer.title}</strong>
          <span className={'status-badge ' + tone}>{status[timer.status]}</span>
        </div>
        {live && (
          <button type="button" className="quiet btn-sm" disabled={busy} onClick={() => void cancel()}>
            {busy ? '正在取消…' : '取消跟进'}
          </button>
        )}
      </div>
      <small>
        {timer.mode === 'remind' ? '准时提醒' : '自动跟进'} · {formatTime(timer.fireAt, timer.timezone)}（{timer.timezone}）
        {timer.status === 'retry' && ` · 下次重试 ${formatTime(timer.retryAt, timer.timezone)}`}
        {timer.memoryDisabled && ' · 无痕'}
      </small>
      {error && <p role="alert">{error}</p>}
    </article>
  )
}

export function TimersSection({ timers }: { timers: FollowupTimer[] }) {
  if (!timers.length) return null
  return (
    <section aria-label="提醒与跟进">
      <h2>提醒与跟进</h2>
      {timers.map(timer => <TimerRow key={timer.id} timer={timer} />)}
    </section>
  )
}
