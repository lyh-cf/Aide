import React, { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { NotificationOverview } from '@aide/contracts'
import { formatTime } from './time.js'
import { flash } from './locate.js'

/** 待送达通知的说明，例如“免打扰中，1 条通知将在 明天 07:00 送达”。 */
function heldNote(data: typeof NotificationOverview._output) {
  const zone = data.preferences.timezone
  const day = (ms: number) => new Date(ms).toLocaleDateString('sv-SE', { timeZone: zone })
  const at = data.nextAt
  const when = at
    ? (day(at) === day(Date.now()) ? '' : '明天 ') +
      new Date(at).toLocaleTimeString('zh-CN', { timeZone: zone, hour: '2-digit', minute: '2-digit', hour12: false })
    : ''
  const reason = data.preferences.digestMinutes > 0 ? '合并后' : '免打扰中，'
  return when
    ? `${reason}${data.pending} 条通知将在 ${when} 送达`
    : `${data.pending} 条通知等待送达`
}

/** 站内通知列表，顶栏抽屉与对话页简报共用，每 2 秒刷新。 */
export function useNotifications() {
  return useQuery({
    queryKey: ['notifications'],
    queryFn: async () =>
      NotificationOverview.parse(
        await (await fetch('/api/private/notifications')).json(),
      ),
    refetchInterval: 2000,
  })
}

export function Notifications() {
  const client = useQueryClient()
  const detailsRef = useRef<HTMLDetailsElement>(null)
  const [note, setNote] = useState('')
  const [continueNote, setContinueNote] = useState('')
  // 操作结果只在顶栏停留几秒，之后让出位置
  useEffect(() => {
    if (!continueNote) return
    const timer = setTimeout(() => setContinueNote(''), 5000)
    return () => clearTimeout(timer)
  }, [continueNote])

  useEffect(() => {
    const closeIfOutside = (event: MouseEvent) => {
      if (
        detailsRef.current?.open &&
        event.target instanceof Node &&
        !detailsRef.current.contains(event.target)
      ) {
        detailsRef.current.open = false
      }
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && detailsRef.current?.open) {
        detailsRef.current.open = false
      }
    }
    const closeOnNav = () => {
      if (detailsRef.current?.open) detailsRef.current.open = false
    }
    document.addEventListener('mousedown', closeIfOutside)
    document.addEventListener('keydown', closeOnEscape)
    window.addEventListener('hashchange', closeOnNav)
    window.addEventListener('aide:view', closeOnNav)
    return () => {
      document.removeEventListener('mousedown', closeIfOutside)
      document.removeEventListener('keydown', closeOnEscape)
      window.removeEventListener('hashchange', closeOnNav)
      window.removeEventListener('aide:view', closeOnNav)
    }
  }, [])
  const data = useNotifications().data
  async function refresh() {
    await client.invalidateQueries({ queryKey: ['notifications'] })
  }
  const unread = data?.unread ?? 0
  const [fresh, setFresh] = useState<Set<string>>(() => new Set())
  const [open, setOpen] = useState(false)

  // 抽屉打开时看到的通知都算已读，包括打开期间新到的
  useEffect(() => {
    if (!open || !unread || !data) return
    const seen = data.items.filter((item) => !item.read).map((item) => item.id)
    setFresh((prior) => new Set([...prior, ...seen]))
    void fetch('/api/private/notifications/read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
      .catch(() => null)
      .then(() => refresh())
  }, [open, unread, data])
  return (
    <div className="notifications-host">
      {continueNote && (
        <span role="status" className="status-badge badge-ok">
          {continueNote}
        </span>
      )}
      <details
        ref={detailsRef}
        className="notifications"
        onToggle={(event) => {
          const next = event.currentTarget.open
          setOpen(next)
          if (!next) setFresh(new Set())
        }}
      >
      <summary className="topbar-chip quiet">
        <span>站内通知</span>
        {(unread > 0 || (data?.pending ?? 0) > 0) && (
          <span className="notif-badge" aria-hidden="true">
            {unread > 0 ? unread : `${data!.pending} 待送达`}
          </span>
        )}
      </summary>
      <div className="notifications-drawer">
        <div className="drawer-header">
          <div>
            <strong>最近通知</strong>{' '}
            {data?.pending ? (
              <small>{heldNote(data)}</small>
            ) : (
              <small>打开即算已读</small>
            )}
          </div>
          <button
            type="button"
            className="quiet btn-sm"
            onClick={() => {
              if (detailsRef.current) detailsRef.current.open = false
            }}
          >
            收起
          </button>
        </div>
        {data && (
          <>
            {data.pending > 0 && (
              <button
                type="button"
                className="quiet full-width-btn"
                onClick={async () => {
                  const response = await fetch(
                    '/api/private/notifications/summary',
                    {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: '{}',
                    },
                  ).catch(() => null)
                  setNote(response?.ok ? '' : '送达失败，请重试')
                  await refresh()
                }}
              >
                现在就看
              </button>
            )}
            <div className="notification-list">
              {data.items.length === 0 && data.pending === 0 && (
                <p className="muted-hint">暂无站内通知。助手只在有重要结果或需你决定时提醒。</p>
              )}
              {data.items.map((item) => (
                <section
                  key={item.id}
                  className={'notification-item' + (fresh.has(item.id) || !item.read ? ' unread' : '')}
                  aria-label="站内通知项"
                >
                  <strong>
                    {(fresh.has(item.id) || !item.read) && (
                      <span className="status-badge badge-ok">新</span>
                    )}{' '}
                    {item.title}
                  </strong>
                  <div>{item.body}</div>
                  <small>{formatTime(item.created)}</small>
                  {item.action && !item.action.startsWith('continue:') && (
                    <button
                      type="button"
                      className="quiet btn-sm"
                      onClick={async () => {
                        if (detailsRef.current) detailsRef.current.open = false
                        await client.invalidateQueries({ queryKey: ['chat'] })
                        window.dispatchEvent(
                          new CustomEvent('aide:view', {
                            detail: { view: '助手', origin: item.action },
                          }),
                        )
                      }}
                    >
                      查看结果
                    </button>
                  )}
                  {item.action?.startsWith('continue:') && (
                    <button
                      type="button"
                      className="btn-sm"
                      onClick={async () => {
                        const response = await fetch(
                          '/api/private/tracking/continue/' + item.id,
                          {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: '{}',
                          },
                        ).catch(() => null)
                        if (!response?.ok) return setContinueNote('无法继续研究')
                        const result = await response.json()
                        setContinueNote('已创建后续研究草稿')
                        if (detailsRef.current) detailsRef.current.open = false
                        await Promise.all([
                          client.invalidateQueries({ queryKey: ['chat'] }),
                          client.invalidateQueries({ queryKey: ['delegations'] }),
                          client.invalidateQueries({ queryKey: ['research'] }),
                        ])
                        window.location.hash = 'chat'
                        window.dispatchEvent(
                          new CustomEvent('aide:view', { detail: '助手' }),
                        )
                        setTimeout(() => {
                          const el = document.getElementById(result.origin)
                          el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
                          el?.focus({ preventScroll: true })
                          if (el) flash(el)
                        }, 100)
                      }}
                    >
                      继续研究
                    </button>
                  )}
                </section>
              ))}
            </div>
            <details className="notif-prefs-disclosure">
              <summary>免打扰与摘要合并设置</summary>
              <form
                className="compact-form"
                onSubmit={async (event) => {
                  event.preventDefault()
                  const fd = new FormData(event.currentTarget)
                  const response = await fetch(
                    '/api/private/notifications/preferences',
                    {
                      method: 'PUT',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        timezone: fd.get('timezone'),
                        dndStart: fd.get('dndStart'),
                        dndEnd: fd.get('dndEnd'),
                        digestMinutes: Number(fd.get('digestMinutes')),
                      }),
                    },
                  ).catch(() => null)
                  setNote(
                    response?.ok
                      ? '通知设置已保存'
                      : response?.status === 422
                        ? '通知设置失败，请检查时区'
                        : '通知设置失败',
                  )
                  await refresh()
                }}
              >
                <div className="form-grid-2">
                  <label>
                    时区
                    <input
                      name="timezone"
                      defaultValue={data.preferences.timezone}
                    />
                  </label>
                  <label>
                    摘要间隔（分钟）
                    <input
                      name="digestMinutes"
                      type="number"
                      min={0}
                      max={1440}
                      defaultValue={data.preferences.digestMinutes}
                    />
                  </label>
                </div>
                <div className="form-grid-2">
                  <label>
                    免打扰开始
                    <input
                      name="dndStart"
                      type="time"
                      defaultValue={data.preferences.dndStart}
                    />
                  </label>
                  <label>
                    免打扰结束
                    <input
                      name="dndEnd"
                      type="time"
                      defaultValue={data.preferences.dndEnd}
                    />
                  </label>
                </div>
                <small className="muted-hint">
                  免打扰期间的结果会等到结束后再送达；你指定了时刻的提醒（例如“今晚 11 点提醒我”）照常按时送达。
                </small>
                <button type="submit">保存通知设置</button>
                {note && (
                  <span role="status" className="inline-feedback ok">
                    {note}
                  </span>
                )}
              </form>
            </details>
          </>
        )}
      </div>
      </details>
    </div>
  )
}
