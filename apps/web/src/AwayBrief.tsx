import React, { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { Activity } from './agreementStatus.js'
import { openDelegation } from './locate.js'
import { MAIN_TOPIC_ID } from '@aide/contracts'
import { useTimers } from './useDelegations.js'
import { useNotifications } from './Notifications.js'
import { formatTime } from './time.js'

const SHOWN = 5
// 这个高度以下简报默认收成一行，展开后再看各条
const SHORT = '(max-height: 640px)'

function useShortScreen() {
  const [short, setShort] = useState(() => window.matchMedia(SHORT).matches)
  useEffect(() => {
    const query = window.matchMedia(SHORT)
    const update = () => setShort(query.matches)
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])
  return short
}

/** 顶栏与简报共用未读、待决定和后台执行状态。 */
export function AwayBrief({ active, decisions, running }: Activity) {
  const client = useQueryClient()
  const data = useNotifications().data
  const { data: timers = [] } = useTimers()
  const short = useShortScreen()
  const [expanded, setExpanded] = useState(false)
  const shown = (data?.items.filter((item) => !item.read) ?? []).slice(0, SHOWN)
  const more = (data?.unread ?? 0) - shown.length
  const progress = !shown.length && !decisions.length ? running[0] : undefined
  if (!shown.length && !decisions.length && !progress) return null
  const next = active
    .flatMap((d) =>
      d.schedule?.status === 'active' && d.schedule.nextRun
        ? [{ goal: d.terms.goal, at: d.schedule.nextRun, zone: d.schedule.timezone }]
        : [],
    )
    .concat(timers.filter(timer => timer.topic === MAIN_TOPIC_ID && !timer.memoryDisabled && timer.status === 'pending')
      .map(timer => ({ goal: timer.title, at: timer.fireAt, zone: timer.timezone })))
    .sort((a, b) => a.at - b.at)[0]

  async function seen(ids: string[]) {
    await fetch('/api/private/notifications/read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
    }).catch(() => null)
    await client.invalidateQueries({ queryKey: ['notifications'] })
  }

  return (
    <section id="away-brief" tabIndex={-1} className="morning-brief-card" aria-label="委托进展简报">
      {shown.length > 0 && (
        <>
          <div className="morning-brief-header">
            <strong>{short && !expanded ? `你不在时 · ${shown.length + Math.max(more, 0)} 条新结果` : '你不在时'}</strong>
            <div className="controls">
              {short && (
                <button type="button" className="quiet btn-sm" onClick={() => setExpanded((v) => !v)}>
                  {expanded ? '收起' : '展开'}
                </button>
              )}
              <button
                type="button"
                className="quiet btn-sm"
                onClick={() => void seen(shown.map((item) => item.id))}
              >
                都看过了
              </button>
            </div>
          </div>
          {(!short || expanded) && (
          <>
          <ul className="brief-list">
            {shown.map((item) => (
              <li key={item.id}>
                <div>
                  <p className="brief-item-head">
                    <strong>{item.topic === MAIN_TOPIC_ID ? item.title : '独立话题有新进展'}</strong>
                    <small>{formatTime(item.created)}</small>
                  </p>
                  <span>{item.topic === MAIN_TOPIC_ID ? item.body : '点击查看该话题的消息'}</span>
                </div>
                {item.action && !item.action.startsWith('continue:') && (
                  <button
                    type="button"
                    className="quiet btn-sm"
                    onClick={async () => {
                      void seen([item.id])
                      await client.invalidateQueries({ queryKey: ['chat'] })
                      window.dispatchEvent(
                        new CustomEvent('aide:view', {
                          detail: { view: '主对话', topic: item.topic, origin: item.action },
                        }),
                      )
                    }}
                  >
                    查看
                  </button>
                )}
              </li>
            ))}
          </ul>
          <small className="brief-closing">
            {more > 0 ? `还有 ${more} 条，在站内通知里查看。` : '就这些。'}
            {next && ` 下一次：${next.goal} ${formatTime(next.at, next.zone)}`}
          </small>
          </>
          )}
        </>
      )}
      {decisions.length > 0 && (
        <div className="brief-decision">
          <strong>{decisions.length} 项等待你的决定</strong>
          <button type="button" className="quiet btn-sm" onClick={() => openDelegation(decisions[0]!.id)}>
            前往处理待办 →
          </button>
        </div>
      )}
      {progress && (
        <div className="brief-decision">
          <strong>正在执行 · {progress.terms.goal}</strong>
          <button type="button" className="quiet btn-sm" onClick={() => openDelegation(progress.id)}>
            查看进度
          </button>
        </div>
      )}
    </section>
  )
}
