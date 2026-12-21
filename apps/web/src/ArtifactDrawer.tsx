import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import Markdown from 'react-markdown'
import gfm from 'remark-gfm'
import {
  Artifact,
  ArtifactFollowupItem,
  ArtifactKind,
  ArtifactReviseResult,
  Artifacts,
} from '@aide/contracts'
import { formatFileSize } from './AttachedImage.js'
import { formatTime } from './time.js'
import './reader-ux.css'

export type MarkdownHeading = {
  id: string
  line: number
  level: 1 | 2 | 3
  text: string
}

export const ARTIFACT_KIND_LABELS: Record<ArtifactKind, string> = {
  markdown: '文档',
  image: '图表',
  data: '数据',
  file: '文件',
}

export function openArtifactDrawer(id: string, version?: number) {
  window.dispatchEvent(
    new CustomEvent('aide:open-artifact', {
      detail: { id, version },
    }),
  )
}

export function useArtifacts(enabled = true) {
  return useQuery({
    queryKey: ['artifacts'],
    enabled,
    gcTime: 0,
    queryFn: async () => {
      const res = await fetch('/api/private/artifacts')
      if (res.status === 401) {
        window.dispatchEvent(
          new CustomEvent('aide:unauthorized', { detail: '登录已过期，请重新登录' }),
        )
        return []
      }
      if (!res.ok) throw Error('产物读取失败')
      return Artifacts.parse(await res.json())
    },
  })
}

export function stripDuplicateTocBlock(markdown: string) {
  return markdown.replace(
    /\n## 目录\n\n(?:- \[[^\]]+\]\(#[^)]+\)\n?)+\n*/m,
    '\n',
  )
}

function cleanHeadingInlineText(raw: string): string {
  return raw
    .replace(/\s+#+\s*$/, '')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__|\*|_|\~\~)/g, '')
    .replace(/\\([\\`*_{}[\]()<>#+.!|~-])/g, '$1')
    .trim()
}

function normalizeAnchorKey(raw: string): string {
  let decoded = raw
  try {
    decoded = decodeURIComponent(raw)
  } catch {}
  return decoded
    .trim()
    .toLowerCase()
    .replace(/[\s]+/g, '-')
    .replace(/[`:*_~[\]()]/g, '')
}

function flattenReactText(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(flattenReactText).join('')
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return flattenReactText(node.props.children)
  }
  return ''
}

export function extractMarkdownHeadings(markdown: string, idPrefix: string) {
  const headings: MarkdownHeading[] = []
  const byLine = new Map<number, string>()
  const byAnchor = new Map<string, string>()
  let fenceChar: string | null = null
  let fenceLen = 0

  const lines = markdown.split(/\r?\n/)
  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx]!
    const trimmed = raw.trimStart()
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed)
    if (fenceMatch) {
      const marker = fenceMatch[1]!
      const ch = marker[0]!
      if (!fenceChar) {
        fenceChar = ch
        fenceLen = marker.length
      } else if (ch === fenceChar && marker.length >= fenceLen && /^(`+|~+)\s*$/.test(trimmed)) {
        fenceChar = null
        fenceLen = 0
      }
      continue
    }
    if (fenceChar) continue

    const match = /^\s*(#{1,3})\s+(.+?)\s*$/.exec(raw)
    if (!match) continue
    const level = match[1]!.length as 1 | 2 | 3
    const text = cleanHeadingInlineText(match[2]!)
    if (!text) continue
    const line = idx + 1
    const id = `${idPrefix}-h-${line}`
    headings.push({ id, line, level, text })
    byLine.set(line, id)
    const key = normalizeAnchorKey(text)
    if (key && !byAnchor.has(key)) byAnchor.set(key, id)
    if (!byAnchor.has(text)) byAnchor.set(text, id)
  }

  return { headings, byLine, byAnchor }
}

export function parseDelimitedPreview(
  text: string,
  delimiter: ',' | '\t',
  maxRows = 80,
): { headers: string[]; rows: string[][]; totalRows: number } {
  const parsedRows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === delimiter) {
      row.push(field)
      field = ''
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(field)
      field = ''
      if (row.some((cell) => cell.trim() !== '') || parsedRows.length > 0) {
        parsedRows.push(row)
      }
      row = []
    } else {
      field += ch
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field)
    if (row.some((cell) => cell.trim() !== '')) parsedRows.push(row)
  }

  if (!parsedRows.length) return { headers: [], rows: [], totalRows: 0 }
  const headers = parsedRows[0]!
  const dataRows = parsedRows.slice(1)
  return {
    headers,
    rows: dataRows.slice(0, maxRows),
    totalRows: dataRows.length,
  }
}

export function focusHeadingElement(id: string | undefined) {
  if (!id) return
  const targetEl = document.getElementById(id)
  if (!targetEl) return
  targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' })
  targetEl.focus({ preventScroll: true })
}

export function safeMarkdownUrlTransform(url: string): string {
  const trimmed = url.trim()
  if (!trimmed) return ''
  if (
    trimmed.startsWith('#') ||
    (trimmed.startsWith('/') && !trimmed.startsWith('//')) ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../')
  ) {
    return trimmed
  }
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[a-zA-Z0-9+/=]+$/i.test(trimmed)) {
    return trimmed
  }
  const colon = trimmed.indexOf(':')
  const slash = trimmed.indexOf('/')
  const question = trimmed.indexOf('?')
  const hash = trimmed.indexOf('#')
  if (
    colon < 0 ||
    (slash >= 0 && colon > slash) ||
    (question >= 0 && colon > question) ||
    (hash >= 0 && colon > hash)
  ) {
    return trimmed
  }
  const protocol = trimmed.slice(0, colon).toLowerCase()
  if (protocol === 'http' || protocol === 'https' || protocol === 'mailto') {
    return trimmed
  }
  return ''
}

export function ReaderMarkdown({
  markdown,
  idPrefix,
}: {
  markdown: string
  idPrefix: string
}) {
  const { byLine, byAnchor } = useMemo(
    () => extractMarkdownHeadings(markdown, idPrefix),
    [markdown, idPrefix],
  )

  function resolveHeadingId(node: { position?: { start?: { line?: number } } } | undefined, children: React.ReactNode) {
    const line = node?.position?.start?.line
    if (line && byLine.has(line)) return byLine.get(line)!
    const text = flattenReactText(children).trim()
    return byAnchor.get(text) ?? byAnchor.get(normalizeAnchorKey(text)) ?? `${idPrefix}-${normalizeAnchorKey(text)}`
  }

  return (
    <Markdown
      skipHtml
      urlTransform={safeMarkdownUrlTransform}
      remarkPlugins={[gfm]}
      components={{
        table: ({ children }) => (
          <div className="reader-table">
            <table>{children}</table>
          </div>
        ),
        h1: ({ node, children }) => (
          <h1 tabIndex={-1} id={resolveHeadingId(node, children)}>
            {children}
          </h1>
        ),
        h2: ({ node, children }) => (
          <h2 tabIndex={-1} id={resolveHeadingId(node, children)}>
            {children}
          </h2>
        ),
        h3: ({ node, children }) => (
          <h3 tabIndex={-1} id={resolveHeadingId(node, children)}>
            {children}
          </h3>
        ),
        a: ({ href, children }) =>
          href?.startsWith('#') ? (
            <button
              type="button"
              className="quiet btn-sm"
              onClick={() => {
                const rawTarget = href.slice(1)
                const targetId =
                  byAnchor.get(rawTarget) ??
                  byAnchor.get(normalizeAnchorKey(rawTarget))
                focusHeadingElement(targetId)
              }}
            >
              {children}
            </button>
          ) : (
            <a href={href} target="_blank" rel="noreferrer">
              {children}
            </a>
          ),
        img: ({ src, alt }) =>
          src ? (
            <img
              src={src}
              alt={alt ?? ''}
              className="reader-inline-image"
            />
          ) : null,
      }}
    >
      {markdown}
    </Markdown>
  )
}

export function ArtifactDrawer({
  artifactId,
  initialVersion,
  onClose,
}: {
  artifactId: string
  initialVersion?: number
  onClose: () => void
}) {
  const client = useQueryClient()
  const [selectedVersion, setSelectedVersion] = useState<number | undefined>(initialVersion)
  const [liveSelection, setLiveSelection] = useState('')
  const [pinnedSelection, setPinnedSelection] = useState('')
  const [prompt, setPrompt] = useState('')
  const [busy, setBusy] = useState<'' | 'ask' | 'revise'>('')
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    setSelectedVersion(initialVersion)
    setLiveSelection('')
    setPinnedSelection('')
    setPrompt('')
    setFeedback(null)
  }, [artifactId, initialVersion])

  const detail = useQuery({
    queryKey: ['artifact', artifactId],
    gcTime: 0,
    queryFn: async () => {
      const res = await fetch(`/api/private/artifacts/${artifactId}`)
      if (res.status === 401) {
        window.dispatchEvent(
          new CustomEvent('aide:unauthorized', { detail: '登录已过期，请重新登录' }),
        )
        return null
      }
      if (!res.ok) throw Error('产物不可用')
      return Artifact.parse(await res.json())
    },
  })

  const artifact = detail.data
  const activeVersion = useMemo(() => {
    if (!artifact) return null
    if (selectedVersion !== undefined) {
      const found = artifact.versions.find((v) => v.version === selectedVersion)
      if (found) return found
    }
    return (
      artifact.versions.find((v) => v.version === artifact.currentVersion) ??
      artifact.versions.at(-1) ??
      null
    )
  }, [artifact, selectedVersion])

  const cleanedMarkdown = useMemo(() => {
    if (!artifact || !activeVersion || artifact.kind !== 'markdown' || activeVersion.content === null) {
      return ''
    }
    return stripDuplicateTocBlock(activeVersion.content)
  }, [artifact, activeVersion])

  const headingPrefix = artifact && activeVersion ? `artifact-${artifact.id}-v${activeVersion.version}` : 'artifact'
  const { headings } = useMemo(
    () => extractMarkdownHeadings(cleanedMarkdown, headingPrefix),
    [cleanedMarkdown, headingPrefix],
  )

  const tablePreview = useMemo(() => {
    if (!artifact || !activeVersion || activeVersion.content === null) return null
    const baseMime = activeVersion.mimeType.split(';')[0]!.trim().toLowerCase()
    if (
      baseMime === 'text/csv' ||
      artifact.title.toLowerCase().endsWith('.csv')
    ) {
      return parseDelimitedPreview(activeVersion.content, ',')
    }
    if (
      baseMime === 'text/tab-separated-values' ||
      artifact.title.toLowerCase().endsWith('.tsv')
    ) {
      return parseDelimitedPreview(activeVersion.content, '\t')
    }
    return null
  }, [artifact, activeVersion])

  function captureBodySelection(): string {
    const sel = window.getSelection()
    const text = sel?.toString().trim() ?? ''
    if (
      text &&
      contentRef.current?.contains(sel?.anchorNode ?? null) &&
      contentRef.current.contains(sel?.focusNode ?? null)
    ) {
      return text
    }
    return ''
  }

  function applySelectionQuote() {
    const picked = captureBodySelection() || liveSelection
    if (!picked) return
    if (picked.length > 8000) {
      setFeedback({ kind: 'error', text: '引用选区最多支持 8000 个字符，请缩短选区。' })
      return
    }
    setPinnedSelection(picked)
    setLiveSelection('')
    window.getSelection()?.removeAllRanges()
    inputRef.current?.focus({ preventScroll: true })
    inputRef.current?.scrollIntoView({ block: 'nearest' })
  }

  async function handleAsk() {
    if (!artifact || !activeVersion || busy !== '' || !prompt.trim()) return
    setBusy('ask')
    setFeedback(null)
    try {
      const res = await fetch(`/api/private/artifacts/${artifact.id}/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: activeVersion.version,
          ...(pinnedSelection ? { selection: pinnedSelection } : {}),
          question: prompt.trim(),
        }),
      }).catch(() => null)
      if (!res?.ok) {
        const body = (await res?.json().catch(() => null)) as { message?: string } | null
        setFeedback({
          kind: 'error',
          text: body?.message || '追问失败，请检查模型配置后重试',
        })
        return
      }
      ArtifactFollowupItem.parse(await res.json())
      setPrompt('')
      setPinnedSelection('')
      await detail.refetch()
    } finally {
      setBusy('')
    }
  }

  async function handleRevise() {
    if (!artifact || !activeVersion || busy !== '' || !prompt.trim() || activeVersion.content === null) {
      return
    }
    setBusy('revise')
    setFeedback(null)
    try {
      const res = await fetch(`/api/private/artifacts/${artifact.id}/revise`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: activeVersion.version,
          ...(pinnedSelection ? { selection: pinnedSelection } : {}),
          instruction: prompt.trim(),
        }),
      }).catch(() => null)
      if (!res?.ok) {
        const body = (await res?.json().catch(() => null)) as { message?: string } | null
        setFeedback({
          kind: 'error',
          text: body?.message || '生成修订版失败，请检查模型配置后重试',
        })
        return
      }
      const result = ArtifactReviseResult.parse(await res.json())
      setPrompt('')
      setPinnedSelection('')
      setSelectedVersion(result.version.version)
      setFeedback({
        kind: 'ok',
        text: `已生成 v${result.version.version} · 历史旧版已完整保留`,
      })
      client.setQueryData(['artifact', artifact.id], result.artifact)
      await client.invalidateQueries({ queryKey: ['artifacts'] })
      scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' })
    } finally {
      setBusy('')
    }
  }

  return (
    <aside className="artifact-drawer" aria-label="产物预览">
      <header className="artifact-drawer-header">
        <div className="artifact-drawer-title-row">
          <div className="artifact-drawer-heading">
            <span className="status-badge badge-muted">
              {artifact ? ARTIFACT_KIND_LABELS[artifact.kind] : '产物'}
            </span>
            <h2>{artifact?.title ?? '正在加载产物…'}</h2>
          </div>
          <button
            type="button"
            className="quiet btn-sm"
            aria-label="关闭产物预览"
            onClick={onClose}
          >
            关闭
          </button>
        </div>

        {artifact && activeVersion && (
          <div className="artifact-drawer-toolbar">
            <div className="reader-version-pills" role="group" aria-label="产物版本">
              {artifact.versions.map((ver) => {
                const isLatest = ver.version === artifact.currentVersion
                const active = ver.version === activeVersion.version
                return (
                  <button
                    key={ver.id}
                    type="button"
                    className="quiet btn-sm"
                    aria-pressed={active}
                    onClick={() => {
                      setSelectedVersion(ver.version)
                      setLiveSelection('')
                      scrollRef.current?.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior })
                    }}
                  >
                    v{ver.version}
                    {isLatest && artifact.versions.length > 1 ? ' · 最新' : ''}
                  </button>
                )
              })}
            </div>

            <a
              className="quiet btn-sm download-link-btn"
              href={`/api/private/artifacts/${artifact.id}/download?version=${activeVersion.version}`}
              download
            >
              下载
            </a>
          </div>
        )}
      </header>

      <div className="artifact-drawer-scroll" ref={scrollRef}>
        {detail.isError && (
          <div role="alert" className="inline-feedback error">
            产物不可用，原文件可能已丢失或损坏。
          </div>
        )}

        {artifact && activeVersion && (
          <>
            {headings.length > 0 && (
              <nav aria-label="目录" className="report-toc artifact-toc">
                <ul>
                  {headings.map((h) => (
                    <li key={h.id} className={`toc-level-${h.level}`}>
                      <button
                        type="button"
                        className="quiet btn-sm"
                        onClick={() => focusHeadingElement(h.id)}
                      >
                        {h.text}
                      </button>
                    </li>
                  ))}
                </ul>
              </nav>
            )}

            {liveSelection && (
              <div className="reader-selection-bar" role="region" aria-label="选区快捷操作">
                <small>
                  已选中 {liveSelection.length} 字：“{liveSelection.slice(0, 32)}
                  {liveSelection.length > 32 ? '…' : ''}”
                </small>
                <button
                  type="button"
                  className="btn-sm"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={applySelectionQuote}
                >
                  引用选区
                </button>
              </div>
            )}

            <div
              ref={contentRef}
              className="reader-content artifact-drawer-content"
              onMouseUp={() => setLiveSelection(captureBodySelection())}
              onKeyUp={() => setLiveSelection(captureBodySelection())}
            >
              {artifact.kind === 'image' || activeVersion.mimeType.startsWith('image/') ? (
                <figure className="artifact-image-preview">
                  <img
                    src={`/api/private/artifacts/${artifact.id}/preview?version=${activeVersion.version}`}
                    alt={artifact.title}
                    className="reader-inline-image"
                  />
                  {activeVersion.summary && <figcaption>{activeVersion.summary}</figcaption>}
                </figure>
              ) : tablePreview && tablePreview.headers.length > 0 ? (
                <div className="artifact-data-preview">
                  <div className="reader-table">
                    <table aria-label="数据表格预览">
                      <thead>
                        <tr>
                          {tablePreview.headers.map((col, idx) => (
                            <th key={idx}>{col}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {tablePreview.rows.map((r, rIdx) => (
                          <tr key={rIdx}>
                            {tablePreview.headers.map((_, cIdx) => (
                              <td key={cIdx}>{r[cIdx] ?? ''}</td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {tablePreview.totalRows > tablePreview.rows.length && (
                    <small className="muted-hint">
                      仅预览前 {tablePreview.rows.length} 行（共 {tablePreview.totalRows} 行），下载可获取完整数据。
                    </small>
                  )}
                </div>
              ) : artifact.kind === 'markdown' && activeVersion.content !== null ? (
                <ReaderMarkdown markdown={cleanedMarkdown} idPrefix={headingPrefix} />
              ) : activeVersion.content !== null ? (
                <pre className="artifact-code-preview">
                  <code>{activeVersion.content}</code>
                </pre>
              ) : (
                <div className="artifact-binary-card">
                  <strong>{artifact.title}</strong>
                  <small className="muted-hint">
                    {activeVersion.mimeType} · {formatFileSize(activeVersion.size)}
                  </small>
                  {activeVersion.summary && <p>{activeVersion.summary}</p>}
                  <div>
                    <a
                      className="download-link-btn"
                      href={`/api/private/artifacts/${artifact.id}/download?version=${activeVersion.version}`}
                      download
                    >
                      下载原文件
                    </a>
                  </div>
                </div>
              )}
            </div>

            <section className="followup artifact-followup-panel" aria-label="产物追问与修订">
              <h4>多轮追问与修订</h4>

              {artifact.followups.length > 0 && (
                <div className="artifact-followup-thread" aria-label="追问对话列表">
                  {artifact.followups.map((item) => (
                    <div key={item.id} className="artifact-followup-turn">
                      <div className="artifact-followup-q">
                        <small className="status-badge badge-muted">v{item.version}</small>
                        <strong>{item.question}</strong>
                      </div>
                      {item.selection && (
                        <blockquote className="artifact-followup-quote">
                          {item.selection.length > 120
                            ? item.selection.slice(0, 120) + '…'
                            : item.selection}
                        </blockquote>
                      )}
                      <div
                        className="reader-followup-answer"
                        role="region"
                        aria-label="追问回答"
                      >
                        <Markdown skipHtml remarkPlugins={[gfm]}>
                          {item.answer}
                        </Markdown>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {pinnedSelection && (
                <div className="pinned-selection-chip">
                  <small>
                    引用选区：“{pinnedSelection.slice(0, 48)}
                    {pinnedSelection.length > 48 ? '…' : ''}”
                  </small>
                  <button
                    type="button"
                    className="ghost btn-xs"
                    aria-label="清除引用选区"
                    onClick={() => setPinnedSelection('')}
                  >
                    ×
                  </button>
                </div>
              )}

              <label>
                追问或修订要求
                <textarea
                  ref={inputRef}
                  rows={2}
                  maxLength={8000}
                  disabled={busy !== ''}
                  className="bordered-textarea"
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  placeholder="直接针对全文追问，或输入修改意见生成新版…"
                />
              </label>

              <div className="controls" aria-busy={busy !== ''}>
                <button
                  type="button"
                  className="quiet"
                  disabled={busy !== '' || !prompt.trim()}
                  onClick={() => void handleAsk()}
                >
                  {busy === 'ask' ? '正在追问…' : '追问'}
                </button>
                {activeVersion.content !== null && (
                  <button
                    type="button"
                    disabled={busy !== '' || !prompt.trim()}
                    onClick={() => void handleRevise()}
                  >
                    {busy === 'revise' ? '正在生成新版…' : '修订生成新版'}
                  </button>
                )}
              </div>

              {feedback && (
                <div
                  role={feedback.kind === 'error' ? 'alert' : 'status'}
                  className={'inline-feedback ' + feedback.kind}
                >
                  {feedback.text}
                </div>
              )}
            </section>

            <footer className="artifact-drawer-footer">
              <span>
                版本 v{activeVersion.version} · {formatFileSize(activeVersion.size)} ·{' '}
                {formatTime(activeVersion.createdAt)}
              </span>
            </footer>
          </>
        )}
      </div>
    </aside>
  )
}
