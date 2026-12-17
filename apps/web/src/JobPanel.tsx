import React, { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { JobMatches, JobProfile, Materials, ObservationOverview } from '@aide/contracts'
import { formatTime } from './time.js'

export function JobPanel({ delegation }: { delegation: string }) {
  const client = useQueryClient()
  const [note, setNote] = useState('')
  const [showMatchedOnly, setShowMatchedOnly] = useState(false)
  const jobs = useQuery({
    queryKey: ['jobs', delegation],
    queryFn: async () =>
      JobMatches.parse(await (await fetch('/api/private/jobs/' + delegation)).json()),
  })
  const history = useQuery({
    queryKey: ['jobs', delegation, 'all'],
    queryFn: async () =>
      JobMatches.parse(
        await (await fetch('/api/private/jobs/' + delegation + '?all=1')).json(),
      ),
  })
  const observations = useQuery({
    queryKey: ['observations', delegation],
    queryFn: async () =>
      ObservationOverview.parse(
        await (await fetch('/api/private/observations/' + delegation)).json(),
      ),
  })
  const current = useQuery({
    queryKey: ['jobs', delegation, 'profile'],
    queryFn: async () => {
      const response = await fetch('/api/private/jobs/' + delegation + '/profile')
      return response.ok ? JobProfile.parse(await response.json()) : null
    },
  })
  const materials = useQuery({
    queryKey: ['materials'],
    queryFn: async () =>
      Materials.parse(await (await fetch('/api/private/materials')).json()),
  })
  const sources =
    observations.data?.sources.filter((source) => source.kind === 'jobs') ?? []
  async function refresh() {
    await client.invalidateQueries({ queryKey: ['jobs', delegation] })
  }
  if (!sources.length && !(jobs.data?.length ?? 0)) return null
  const allJobs = jobs.data ?? []
  const matchedCount = allJobs.filter((m) => m.matched).length
  const visibleJobs = showMatchedOnly
    ? allJobs.filter((m) => m.matched)
    : allJobs
  return (
    <details className="job-panel">
      <summary>
        岗位匹配结果（匹配 {matchedCount} / 已评估 {allJobs.length}）
      </summary>
      <div className="controls">
        <button
          type="button"
          className="quiet"
          onClick={async () => {
            const response = await fetch(
              '/api/private/jobs/' + delegation + '/rematch',
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: '{}',
              },
            ).catch(() => null)
            setNote(response?.ok ? '已按当前条件重新匹配' : '重新匹配失败')
            await refresh()
          }}
        >
          重新匹配
        </button>
        {allJobs.length > 0 && (
          <button
            type="button"
            className={showMatchedOnly ? 'preset-chip active' : 'quiet preset-chip'}
            onClick={() => setShowMatchedOnly((v) => !v)}
          >
            {showMatchedOnly ? `仅看匹配 (${matchedCount})` : '筛选仅看匹配'}
          </button>
        )}
        {note && <span role="status">{note}</span>}
      </div>
      <p className="muted-hint" aria-label="当前匹配条件">
        {current.data
          ? `当前匹配条件：简历「${current.data.materialName ?? '已删除'}」${
              current.data.materialVersion ? '固定版本' : `当前版本 v${current.data.currentVersion ?? 0}`
            } · 城市 ${current.data.cities.join('/') || '不限'} · 方向 ${current.data.directions.join('/') || '不限'}`
          : '尚未配置匹配条件：请选择简历版本并保存，否则只检查来源、不产生匹配。'}
      </p>
      {sources.length > 0 && (materials.data?.length ?? 0) > 0 && (
        <form
          key={current.data ? 'configured' : 'empty'}
          className="compact-form"
          onSubmit={async (event) => {
            event.preventDefault()
            const fd = new FormData(event.currentTarget)
            const response = await fetch('/api/private/jobs/profile', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                delegation,
                source: fd.get('source'),
                material: fd.get('material'),
                cities: String(fd.get('cities') ?? '')
                  .split(/[,，]/)
                  .map((item) => item.trim())
                  .filter(Boolean),
                directions: String(fd.get('directions') ?? '')
                  .split(/[,，]/)
                  .map((item) => item.trim())
                  .filter(Boolean),
              }),
            }).catch(() => null)
            setNote(response?.ok ? '匹配条件已保存' : '保存匹配条件失败')
            await refresh()
          }}
        >
          <div className="form-grid-2">
            <label>
              岗位来源
              <select name="source" defaultValue={current.data?.source}>
                {sources.map((source) => (
                  <option key={source.id} value={source.id}>
                    {source.label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              简历版本
              <select name="material" defaultValue={current.data?.material}>
                {materials.data?.map((material) => (
                  <option key={material.id} value={material.id}>
                    {material.name} · v{material.current?.version ?? 0}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="form-grid-2">
            <label>
              岗位城市
              <input name="cities" placeholder="上海,杭州" defaultValue={current.data?.cities.join(',')} />
            </label>
            <label>
              岗位方向
              <input name="directions" placeholder="Agent,TypeScript" defaultValue={current.data?.directions.join(',')} />
            </label>
          </div>
          <div className="form-actions">
            <button type="submit" className="btn-sm">保存匹配条件</button>
          </div>
        </form>
      )}
      {visibleJobs.map((match) => (
        <section
          key={match.id}
          className="job-match"
          aria-label={'岗位匹配 ' + match.job.title}
        >
          <strong>{match.matched ? '匹配' : '不匹配'} · {match.job.title}</strong>
          <div>
            {match.job.company} · {match.job.city}
          </div>
          {match.job.url && (
            <a href={match.job.url} target="_blank" rel="noreferrer">查看原岗位</a>
          )}
          <small>
            覆盖：{match.coverage} · 简历版本 {match.materialVersion}
          </small>
          {match.reasons.length > 0 && <div>匹配依据：{match.reasons.join('；')}</div>}
          {match.gaps.length > 0 && <div>缺口：{match.gaps.join('；')}</div>}
          {(() => {
            const prior = (history.data ?? []).filter(
              (item) => item.jobId === match.jobId && item.id !== match.id,
            )
            return prior.length ? (
              <details>
                <summary>历史评估（{prior.length}）</summary>
                {prior.map((item) => (
                  <div key={item.id} className="job-history">
                    <small>
                      {formatTime(item.created)} · 简历版本 {item.materialVersion} ·
                      {item.matched ? '匹配' : '不匹配'} · 覆盖 {item.coverage}
                    </small>
                    {item.reasons.length > 0 && <div>依据：{item.reasons.join('；')}</div>}
                    {item.gaps.length > 0 && <div>缺口：{item.gaps.join('；')}</div>}
                  </div>
                ))}
              </details>
            ) : null
          })()}
          {match.matched && (
            <button
              type="button"
              className="quiet"
              onClick={async () => {
                const response = await fetch('/api/private/jobs/feedback', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    delegation,
                    jobId: match.jobId,
                    feedback: 'rejected',
                    note: '只影响这个岗位',
                  }),
                }).catch(() => null)
                setNote(response?.ok ? '已标记这个岗位不感兴趣' : '反馈失败')
                await refresh()
              }}
            >
              不感兴趣
            </button>
          )}
        </section>
      ))}
    </details>
  )
}
