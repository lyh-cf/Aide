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
  // 接口按新到旧返回；第 N 份报告叫「报告 vN」，与研究卡片上的版本按钮一致
  const versions = status.data?.versions ?? []
  if (!versions.length) return null
  const versionName = (id: string) => {
    const at = versions.findIndex((version) => version.id === id)
    return at < 0 ? '已不存在的版本' : `报告 v${versions.length - at}`
  }
  return (
    <details className="tracking-panel">
      <summary>
        报告影响追踪{track.data ? ' · 已建立' : ''}
      </summary>
      {track.data && (
        <div>
          跟踪{versionName(track.data.reportVersion)} · 关注词：{track.data.keywords.join('、')}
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
          {/* 页面开着时返工出了新版本，下拉重新挂载并选中最新一版 */}
          <select name="version" key={versions[0]!.id} defaultValue={versions[0]!.id}>
            {versions.map((version, index) => (
              <option key={version.id} value={version.id}>
                {versionName(version.id)}
                {index === 0 && versions.length > 1 ? ' · 最新' : ''}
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
