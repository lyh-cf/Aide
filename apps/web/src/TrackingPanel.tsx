import React, { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ReportTrack, ReportTrackCreated, ResearchStatus } from '@aide/contracts'

/** 建立追踪后说明来源多久检查一次 */
export async function trackingScheduleText(response: Response) {
  const created = ReportTrackCreated.safeParse(await response.json().catch(() => null))
  return created.success && created.data.schedule === 'daily'
    ? '每天 09:00（Asia/Shanghai）自动检查来源'
    : '按委托现有计划检查来源'
}

export function TrackingPanel({ delegation }: { delegation: string }) {
  const [note, setNote] = useState('')
  const client = useQueryClient()
  const status = useQuery({
    queryKey: ['research', delegation],
    queryFn: async () =>
      ResearchStatus.parse(
        await (await fetch('/api/private/research/' + delegation)).json(),
      ),
  })
  const track = useQuery({
    queryKey: ['tracking', delegation],
    queryFn: async () => {
      const response = await fetch('/api/private/tracking/' + delegation)
      return response.ok ? ReportTrack.parse(await response.json()) : null
    },
  })
  const versions = status.data?.versions ?? []
  if (!versions.length) return null
  return (
    <details className="tracking-panel">
      <summary>
        报告影响追踪{track.data ? ' · 已建立' : ''}
      </summary>
      {track.data && (
        <div>
          跟踪报告版本 {track.data.reportVersion} · 关注词：{track.data.keywords.join('、')}
        </div>
      )}
      <form
        onSubmit={async (event) => {
          event.preventDefault()
          const fd = new FormData(event.currentTarget)
          const response = await fetch('/api/private/tracking', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              delegation,
              reportDelegation: delegation,
              reportVersion: fd.get('version'),
              conclusion: fd.get('conclusion'),
              keywords: String(fd.get('keywords') ?? '')
                .split(/[,，]/)
                .map((item) => item.trim())
                .filter(Boolean),
            }),
          }).catch(() => null)
          setNote(
            response?.ok
              ? `已建立报告影响追踪，${await trackingScheduleText(response)}`
              : '建立追踪失败',
          )
          if (response?.ok)
            await Promise.all([
              client.invalidateQueries({ queryKey: ['tracking', delegation] }),
              client.invalidateQueries({ queryKey: ['delegations'] }),
            ])
        }}
      >
        <label>
          追踪报告版本
          <select name="version">
            {[...versions].reverse().map((version, index) => (
              <option key={version.id} value={version.id}>
                报告 v{index + 1}
              </option>
            ))}
          </select>
        </label>
        <label>
          需要守住的原结论
          <textarea name="conclusion" required />
        </label>
        <label>
          关注词
          <input name="keywords" required placeholder="breaking change,runtime" />
        </label>
        <button>以后影响这个设计再告诉我</button>
        {note && <span role="status">{note}</span>}
      </form>
    </details>
  )
}
