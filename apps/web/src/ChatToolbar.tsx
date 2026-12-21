import React, { useState } from 'react'
import { MAIN_TOPIC_ID } from '@aide/contracts'
import { type useDelegations } from './Agreement.js'
import { useNotifications } from './Notifications.js'
import { AwayBrief } from './AwayBrief.js'
import { useTimelineSearch } from './useTimeline.js'
import { formatTime } from './time.js'

function searchSnippet(text: string, term: string) {
  const index = text.toLowerCase().indexOf(term.toLowerCase())
  if (index < 0) return text.slice(0, 64)
  const start = Math.max(0, index - 24)
  const end = index + term.length
  return (
    <>
      {start > 0 && '…'}
      {text.slice(start, index)}
      <mark>{text.slice(index, end)}</mark>
      {text.slice(end, end + 40)}
      {text.length > end + 40 && '…'}
    </>
  )
}

export function ChatToolbar({
  topic,
  topics,
  temporary,
  setTemporary,
  onSelectTopic,
  onOpenDelegations,
  verifiedNotice,
  onDismissVerified,
  agreements,
  timelineError,
  staleEarlier,
  refetch,
  searchInputRef,
  locate,
  focusElement,
}: {
  topic: number
  topics: { id: number; title: string }[]
  temporary: boolean
  setTemporary: (value: boolean) => void
  onSelectTopic?: (id: number) => void
  onOpenDelegations?: () => void
  verifiedNotice?: string | null
  onDismissVerified?: () => void
  agreements: ReturnType<typeof useDelegations>
  timelineError?: string | null
  staleEarlier?: boolean
  refetch: () => Promise<unknown>
  searchInputRef?: React.RefObject<HTMLInputElement | null>
  locate: (id: string, term?: string) => void
  focusElement: (id: string) => void
}) {
  const [search, setSearch] = useState('')
  const matches = useTimelineSearch(search)
  const searchHits = matches.data?.items ?? []
  const notifications = useNotifications()
  const allDelegations = agreements.data ?? []
  const liveDelegations = allDelegations.filter((d) => d.state !== 'Cancelled')
  const runningDelegations = liveDelegations.filter(
    (d) => d.runState === 'running' || d.runState === 'queued' || d.runState === 'retry_scheduled',
  )
  const decisionDelegations = liveDelegations.filter((d) => d.runState === 'waiting_for_input')
  // 与回来简报数的是同一批：还没看过的站内通知
  const unread = notifications.data?.unread ?? 0

  const pulseTone =
    runningDelegations.length > 0
      ? 'running'
      : decisionDelegations.length > 0
        ? 'decision'
        : unread > 0
          ? 'delivered'
          : 'idle'
  const pulseLabel =
    runningDelegations.length > 0
      ? `${runningDelegations.length} 项委托后台执行中`
      : decisionDelegations.length > 0
        ? `${decisionDelegations.length} 项待你决定`
        : `${unread} 条新结果`

  return (
    <>
      <div className="chat-utility-bar">
        <div className="chat-utility-inner">
          <div className="chat-utility-left">
            {topic !== MAIN_TOPIC_ID ? (
              <span className="topic-context-pill">
                独立话题 · 独立上下文
                <button className="ghost btn-xs" type="button" onClick={() => onSelectTopic?.(MAIN_TOPIC_ID)}>
                  返回主对话
                </button>
              </span>
            ) : (
              pulseTone !== 'idle' && (
                <button
                  type="button"
                  className={'quiet activity-pulse-pill tone-' + pulseTone}
                  onClick={() => {
                    const target = decisionDelegations[0] ?? runningDelegations[0]
                    if (target) {
                      const node = document.getElementById('delegation-' + target.id)
                      if (node) {
                        focusElement('delegation-' + target.id)
                        return
                      }
                    }
                    if (!target && unread > 0) {
                      focusElement('away-brief')
                      return
                    }
                    onOpenDelegations?.()
                  }}
                >
                  <span className="pulse-dot" aria-hidden="true" />
                  <span>{pulseLabel}</span>
                </button>
              )
            )}
            {verifiedNotice && (
              <span role="status" className="status-badge badge-ok verified-toast-pill">
                <span>{verifiedNotice}</span>
                {onDismissVerified && (
                  <button
                    type="button"
                    className="ghost btn-xs"
                    aria-label="关闭模型验证提示"
                    onClick={onDismissVerified}
                  >
                    ×
                  </button>
                )}
              </span>
            )}
          </div>

          <div className="toolbar">
            <input
              ref={searchInputRef}
              type="search"
              aria-label="搜索记录"
              placeholder="搜索对话…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <label
              className={'composer-pill topbar-incognito-pill' + (temporary ? ' active incognito' : '')}
              title="无痕交流：开启期间不读取也不写入个人记忆"
            >
              <input
                type="checkbox"
                className="pill-checkbox-overlay"
                aria-label="临时交流（禁止写入记忆）"
                checked={temporary}
                onChange={(e) => setTemporary(e.target.checked)}
              />
              <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" />
                <line x1="1" y1="1" x2="23" y2="23" />
              </svg>
              <span>无痕</span>
            </label>
          </div>
        </div>

        {temporary && (
          <div className="chat-utility-inner">
            <span className="composer-notice">
              无痕模式开启中：对话仍保存在历史记录中，不会读取也不会写入个人记忆。
            </span>
          </div>
        )}

        {timelineError && (
          <div role="alert" className="chat-utility-inner">
            {timelineError}
          </div>
        )}
        {staleEarlier && (
          <div role="alert" className="chat-utility-inner">
            <span>早期对话刷新失败，已保留上次内容</span>
            <button type="button" className="quiet btn-sm" onClick={() => void refetch()}>
              重新刷新对话
            </button>
          </div>
        )}
        {search.trim() && (
          <aside className="search-results chat-utility-inner">
            {matches.isPending ? (
              <small>正在搜索…</small>
            ) : matches.isError ? (
              <button type="button" onClick={() => void matches.refetch()}>
                搜索失败，重试
              </button>
            ) : !matches.data.total ? (
              <small className="muted-hint">未找到匹配的对话记录</small>
            ) : (
              <>
                <small className="muted-hint">{matches.data.total} 条匹配，最近的在前</small>
                {matches.skip > 0 && (
                  <button type="button" onClick={matches.previous}>
                    上一页匹配
                  </button>
                )}
                {matches.skip + searchHits.length < matches.data.total && (
                  <button type="button" onClick={matches.next}>
                    下一页匹配
                  </button>
                )}
                {searchHits.map((t) => {
                  const hitTopic = topics.find((item) => item.id === t.topic)
                  return (
                    <button
                      key={t.id}
                      type="button"
                      aria-label="定位消息"
                      className="quiet search-hit-btn"
                      onClick={() => {
                        const term = search.trim()
                        setSearch('')
                        locate(t.id, term)
                      }}
                    >
                      <span className="search-hit-time">
                        {formatTime(t.created)}
                        {hitTopic ? ` · ${hitTopic.title}` : ''}
                      </span>
                      <strong>{searchSnippet(t.question, search.trim())}</strong>
                      {t.answer && <small>{searchSnippet(t.answer, search.trim())}</small>}
                    </button>
                  )
                })}
              </>
            )}
          </aside>
        )}
      </div>

      {topic === MAIN_TOPIC_ID && (
        <AwayBrief
          delegations={liveDelegations}
          decisions={decisionDelegations.length}
          onDecide={() => {
            const target = 'delegation-' + decisionDelegations[0]!.id
            if (document.getElementById(target)) focusElement(target)
            else onOpenDelegations?.()
          }}
        />
      )}
    </>
  )
}
