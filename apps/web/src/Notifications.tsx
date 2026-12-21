import React, { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { NotificationOverview } from '@aide/contracts'
import { formatTime } from './time.js'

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

export function NotificationSettingsCard() {
  const client = useQueryClient()
  const data = useNotifications().data
  const [note, setNote] = useState('')
  if (!data) return <div id="settings-notifications" className="settings-card">正在读取通知设置…</div>
  return (
    <form
      id="settings-notifications"
      className="settings-card"
      onSubmit={async (event) => {
        event.preventDefault()
        const fd = new FormData(event.currentTarget)
        const response = await fetch('/api/private/notifications/preferences', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            timezone: fd.get('timezone'),
            dndStart: fd.get('dndStart'),
            dndEnd: fd.get('dndEnd'),
            digestMinutes: Number(fd.get('digestMinutes')),
          }),
        }).catch(() => null)
        setNote(
          response?.ok
            ? '通知设置已保存'
            : response?.status === 422
              ? '通知设置失败，请检查时区'
              : '通知设置失败',
        )
        await client.invalidateQueries({ queryKey: ['notifications'] })
      }}
    >
      <div className="card-header-row">
        <div>
          <h2>通知与免打扰</h2>
          <span className="card-desc">
            免打扰期间的结果会等到结束后再送达；你指定了时刻的提醒（例如“今晚 11 点提醒我”）照常按时送达。
          </span>
        </div>
      </div>
      <div className="form-grid-2">
        <label>
          通知时区
          <input name="timezone" defaultValue={data.preferences.timezone} />
        </label>
        <label>
          摘要合并间隔（分钟）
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
          免打扰开始时间
          <input name="dndStart" type="time" defaultValue={data.preferences.dndStart} />
        </label>
        <label>
          免打扰结束时间
          <input name="dndEnd" type="time" defaultValue={data.preferences.dndEnd} />
        </label>
      </div>
      {note && (
        <div
          role={note.includes('失败') ? 'alert' : 'status'}
          className={'inline-feedback ' + (note.includes('失败') ? 'error' : 'ok')}
        >
          {note}
        </div>
      )}
      <div className="form-actions">
        <button type="submit">保存免打扰设置</button>
      </div>
    </form>
  )
}

export function Notifications() {
  const client = useQueryClient()
  const detailsRef = useRef<HTMLDetailsElement>(null)
  const [note, setNote] = useState('')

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
  async function markRead(ids?: string[]) {
    await fetch('/api/private/notifications/read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(ids ? { ids } : {}),
    }).catch(() => null)
    await refresh()
  }
  const unread = data?.unread ?? 0

  return (
    <div className="notifications-host">
      <details ref={detailsRef} className="notifications">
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
              ) : unread > 0 ? (
                <small>{unread} 条未读</small>
              ) : null}
            </div>
            <div className="controls">
              {unread > 0 && (
                <button
                  type="button"
                  className="quiet btn-sm"
                  onClick={() => void markRead()}
                >
                  全部标为已读
                </button>
              )}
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
                    className={'notification-item' + (!item.read ? ' unread' : '')}
                    aria-label="站内通知项"
                  >
                    <strong>
                      {!item.read && (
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
                          if (!item.read) await markRead([item.id])
                          if (detailsRef.current) detailsRef.current.open = false
                          await client.invalidateQueries({ queryKey: ['chat'] })
                          window.dispatchEvent(
                            new CustomEvent('aide:view', {
                              detail: { view: '主对话', origin: item.action },
                            }),
                          )
                        }}
                      >
                        查看结果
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
