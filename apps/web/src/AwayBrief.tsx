import React, { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import type { Delegation } from '@aide/contracts'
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

/** 对话页顶部的回来简报：列出还没看过的站内通知，每条可跳到那一轮；另列等你决定的委托。都看过且没有待决定时不显示。 */
export function AwayBrief({
  delegations,
  decisions,
  onDecide,
}: {
  delegations: (typeof Delegation._output)[]
  decisions: number
  onDecide: () => void
}) {
  const client = useQueryClient()
  const data = useNotifications().data
  const short = useShortScreen()
  const [expanded, setExpanded] = useState(false)
  const shown = (data?.items.filter((item) => !item.read) ?? []).slice(0, SHOWN)
  const more = (data?.unread ?? 0) - shown.length
  const next = delegations
    .flatMap((d) =>
      d.schedule?.status === 'active' && d.schedule.nextRun
        ? [{ goal: d.terms.goal, at: d.schedule.nextRun, zone: d.schedule.timezone }]
        : [],
    )
    .sort((a, b) => a.at - b.at)[0]
  if (!shown.length && !decisions) return null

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
                    <strong>{item.title}</strong>
                    <small>{formatTime(item.created)}</small>
                  </p>
                  <span>{item.body}</span>
                </div>
                {/* 追踪提醒的动作是继续研究，在站内通知里处理 */}
                {item.action && !item.action.startsWith('continue:') && (
                  <button
                    type="button"
                    className="quiet btn-sm"
                    onClick={async () => {
                      void seen([item.id])
                      await client.invalidateQueries({ queryKey: ['chat'] })
                      window.dispatchEvent(
                        new CustomEvent('aide:view', {
                          detail: { view: '助手', origin: item.action },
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
      {decisions > 0 && (
        <div className="brief-decision">
          <strong>{decisions} 项等待你的决定</strong>
          <button type="button" className="quiet btn-sm" onClick={onDecide}>
            前往处理待办 →
          </button>
        </div>
      )}
    </section>
  )
}
