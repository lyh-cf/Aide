import { useEffect, useRef, useState } from 'react'
import type { Activity } from './agreementStatus.js'
import { useNotifications } from './Notifications.js'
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

export function ActivityPulse({ running, decisions }: Activity) {
  const unread = useNotifications().data?.unread ?? 0
  if (!running.length && !decisions.length && !unread) return null

  const tone = unread ? 'delivered' : decisions.length ? 'decision' : 'running'
  const label = unread
    ? `${unread} 条新结果`
    : decisions.length
      ? `${decisions.length} 项待你决定`
      : `${running.length} 项委托后台执行中`

  return (
    <button
      type="button"
      className={'quiet activity-pulse-pill tone-' + tone}
      title={label}
      onClick={() => {
        window.dispatchEvent(new CustomEvent('aide:view', {
          detail: { view: '主对话', target: 'away-brief' },
        }))
      }}
    >
      <span className="pulse-dot" aria-hidden="true" />
      <span>{label}</span>
    </button>
  )
}

const privacyHint = '无痕交流仍保存在历史记录中，不会读取也不会写入个人记忆。'

export function ChatToolbar({
  topics,
  temporary,
  setTemporary,
  locate,
}: {
  topics: { id: number; title: string }[]
  temporary: boolean
  setTemporary: (value: boolean) => void
  locate: (id: string, term: string) => void
}) {
  const [search, setSearch] = useState('')
  const matches = useTimelineSearch(search)
  const searchHits = matches.data?.items ?? []
  const searchBox = useRef<HTMLDivElement>(null)
  const searching = Boolean(search.trim())

  useEffect(() => {
    if (!searching) return
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !searchBox.current?.contains(event.target)) setSearch('')
    }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [searching])

  return (
    <>
      <div
        className="topbar-search"
        ref={searchBox}
        onBlur={(event) => {
          if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setSearch('')
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            setSearch('')
            searchBox.current?.querySelector('input')?.focus()
          }
        }}
      >
        <input
          type="search"
          aria-label="搜索记录"
          placeholder="搜索记录"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        {search.trim() && (
          <aside className="search-results" aria-label="对话搜索结果">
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
      <label
        className={'composer-pill topbar-incognito-pill' + (temporary ? ' active incognito' : '')}
        title={privacyHint}
      >
        <input
          type="checkbox"
          className="pill-checkbox-overlay"
          aria-label="临时交流（禁止写入记忆）"
          aria-description={privacyHint}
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
    </>
  )
}
