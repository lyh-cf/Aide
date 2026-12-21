import { ARTIFACT_KIND_LABELS, openArtifactDrawer, useArtifacts } from './ArtifactDrawer.js'
import { formatFileSize } from './AttachedImage.js'
import { formatTime } from './time.js'
import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
export function ArtifactsLibrarySection({ locate }: { locate: (id: string) => void }) {
  const { data: artifacts = [], isError, refetch } = useArtifacts()

  const client = useQueryClient()
  const [pending, setPending] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  async function remove(id: string, title: string) {
    if (pending || !window.confirm('永久删除「' + title + '」的全部版本和追问记录？')) return
    setPending(id)
    setNotice('')
    setError('')
    try {
      const response = await fetch('/api/private/artifacts/' + id, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
      })
      if (!response.ok) throw Error()
      window.dispatchEvent(new CustomEvent('aide:artifact-removed', { detail: id }))
      await Promise.all(
        ['artifacts', 'attachments', 'delegations', 'chat'].map((key) => client.invalidateQueries({ queryKey: [key] })),
      )
      setNotice('已删除产物「' + title + '」')
    } catch {
      setError('删除失败，请刷新产物库后重试。')
    } finally {
      setPending('')
    }
  }
  return (
    <section className="artifacts-library-section" aria-label="产物库">
      <div className="card-header-row">
        <div>
          <h2>产物库</h2>
          <span className="card-desc">集中保存对话、后台委托与容器沙盒生成的正式文档、图表与数据成果。</span>
        </div>
        {artifacts.length > 0 && <span className="status-badge badge-muted">{artifacts.length} 份产物</span>}
      </div>

      {isError && (
        <div role="alert" className="inline-feedback error">
          产物库读取失败{' '}
          <button type="button" className="quiet btn-sm" onClick={() => void refetch()}>
            重试
          </button>
        </div>
      )}

      {notice && (
        <span className="inline-feedback ok" role="status">
          {notice}
        </span>
      )}
      {error && (
        <span className="inline-feedback error" role="alert">
          {error}
        </span>
      )}
      {!isError && artifacts.length === 0 && (
        <p className="muted-hint">
          暂无正式产物。在对话或后台委托中生成的深度报告、出行攻略、沙盒图表与数据表格会自动沉淀到这里。
        </p>
      )}

      {artifacts.length > 0 && (
        <div className="artifacts-library-grid">
          {artifacts.map((art) => (
            <article key={art.id} className="artifact-library-card">
              <div className="artifact-library-meta">
                <div className="artifact-library-badges">
                  <span className="status-badge badge-ok">{ARTIFACT_KIND_LABELS[art.kind]}</span>
                  <span className="status-badge badge-muted">
                    v{art.currentVersion}
                    {art.currentVersion > 1 ? ' · 最新' : ''}
                  </span>
                  <small className="muted-hint">
                    {formatFileSize(art.size)} · {formatTime(art.updatedAt)}
                  </small>
                </div>
                <h3>{art.title}</h3>
                {art.summary && <p className="artifact-library-summary">{art.summary}</p>}
              </div>
              <div className="controls">
                <button
                  type="button"
                  className="btn-sm"
                  aria-label={`预览 ${art.title}`}
                  onClick={() => openArtifactDrawer(art.id)}
                >
                  预览
                </button>
                <a
                  className="quiet btn-sm download-link-btn"
                  href={`/api/private/artifacts/${art.id}/download`}
                  download
                >
                  下载
                </a>
                <button
                  type="button"
                  className="ghost danger-quiet btn-sm"
                  disabled={!!pending}
                  aria-label={'删除产物 ' + art.title}
                  onClick={() => void remove(art.id, art.title)}
                >
                  {pending === art.id ? '正在删除…' : '删除'}
                </button>
                {art.turnId && (
                  <button type="button" className="quiet btn-sm" onClick={() => locate(art.turnId!)}>
                    定位对话
                  </button>
                )}
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  )
}
