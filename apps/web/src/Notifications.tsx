import React, { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { NotificationOverview } from '@aide/contracts'

export function Notifications() {
  const client = useQueryClient()
  const [note, setNote] = useState('')
  const [continueNote, setContinueNote] = useState('')
  const query = useQuery({
    queryKey: ['notifications'],
    queryFn: async () =>
      NotificationOverview.parse(
        await (await fetch('/api/private/notifications')).json(),
      ),
    refetchInterval: 2000,
  })
  const data = query.data
  async function refresh() {
    await client.invalidateQueries({ queryKey: ['notifications'] })
  }
  return (
    <details className="notifications">
      <summary>
        站内通知{data?.pending ? ` · ${data.pending} 条待发送` : ''}
      </summary>
      {data && (
        <>
          <form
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
              await refresh()
            }}
          >
            <label>
              时区
              <input name="timezone" defaultValue={data.preferences.timezone} />
            </label>
            <label>
              免打扰开始
              <input name="dndStart" type="time" defaultValue={data.preferences.dndStart} />
            </label>
            <label>
              免打扰结束
              <input name="dndEnd" type="time" defaultValue={data.preferences.dndEnd} />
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
            <button>保存通知设置</button>
            {note && <span role="status">{note}</span>}
          </form>
          {continueNote && <span role="status">{continueNote}</span>}
          {data.pending > 0 && (
            <button
              type="button"
              className="quiet"
              onClick={async () => {
                const response = await fetch('/api/private/notifications/summary', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: '{}',
                }).catch(() => null)
                setNote(response?.ok ? '已生成待发送摘要' : '生成摘要失败')
                await refresh()
              }}
            >
              立即生成摘要
            </button>
          )}
          {data.items.length === 0 && <p>暂无站内通知。</p>}
          {data.items.map((item) => (
            <section key={item.id} className="notification-item" aria-label="站内通知项">
              <strong>{item.title}</strong>
              <div>{item.body}</div>
              <small>{new Date(item.created).toLocaleString()}</small>
              {item.action?.startsWith('continue:') && (
                <button
                  type="button"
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
                    await Promise.all([
                      client.invalidateQueries({ queryKey: ['chat'] }),
                      client.invalidateQueries({ queryKey: ['delegations'] }),
                      client.invalidateQueries({ queryKey: ['research'] }),
                    ])
                    window.location.hash = 'chat'
                    window.dispatchEvent(new CustomEvent('aide:view', { detail: '助手' }))
                    setTimeout(
                      () => document.getElementById(result.origin)?.focus(),
                      100,
                    )
                  }}
                >
                  继续研究
                </button>
              )}
            </section>
          ))}
        </>
      )}
    </details>
  )
}
