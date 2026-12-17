import React, { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import {
  normalizeObservationUrl,
  ReportFollowupResult,
  ReportVersion,
  ResearchReport,
} from '@aide/contracts'
import Markdown from 'react-markdown'
import './reader-ux.css'
import { trackingScheduleText } from './TrackingPanel.js'
import gfm from 'remark-gfm'

const TOC_SECTIONS = ['用户陈述', '来源事实', '模型判断'] as const

function stripDuplicateTocBlock(markdown: string) {
  return markdown.replace(
    /\n## 目录\n\n(?:- \[[^\]]+\]\(#[^)]+\)\n?)+\n*/m,
    '\n',
  )
}

export function ReportReader({
  path,
  version,
  versions = [],
  delegation,
  onVersionChange,
  onChecked,
}: {
  path: string
  version?: string
  versions?: (typeof ReportVersion._output)[]
  delegation: string
  onVersionChange?: (versionId: string | undefined) => void
  onChecked?: () => void
}) {
  const client = useQueryClient()
  const [quote, setQuote] = useState<{
    index: number
    citedLine: number
    headerPath: string
    text: string
  } | null>(null)
  const evidenceRequest = useRef<AbortController | null>(null)
  const draftVersion = useRef('')
  const body = useRef<HTMLDivElement>(null)
  const sources = useRef<HTMLElement>(null)
  const quoteBox = useRef<HTMLPreElement>(null)
  const questionBox = useRef<HTMLTextAreaElement>(null)
  const trackingSection = useRef<HTMLDetailsElement>(null)
  const [actionFailed, setActionFailed] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const [file, setFile] = useState<typeof ResearchReport._output>()
  const [error, setError] = useState(false)
  const [selection, setSelection] = useState('')
  const [liveSelection, setLiveSelection] = useState('')
  const [question, setQuestion] = useState('')
  const [answer, setAnswer] = useState('')
  const [actionNote, setActionNote] = useState('')
  const [target, setTarget] = useState<'original' | 'new'>('original')
  const [actionBusy, setActionBusy] = useState<'' | 'ask' | 'rework'>('')
  const [trackConclusion, setTrackConclusion] = useState('')
  const [trackKeywords, setTrackKeywords] = useState('')
  const [trackRepo, setTrackRepo] = useState('')
  const [trackNote, setTrackNote] = useState('')
  const [trackBusy, setTrackBusy] = useState(false)
  const followupBusy = useRef(false)
  const openBusy = useRef(false)

  async function open(versionOverride?: string) {
    if (openBusy.current) return
    openBusy.current = true
    evidenceRequest.current?.abort()
    setQuote(null)
    setError(false)
    setAnswer('')
    setActionNote('')
    setTrackNote('')
    setLiveSelection('')
    const selected = versionOverride ?? version
    try {
      const res = await fetch(path + (selected ? '?version=' + selected : ''))
      if (!res.ok) throw Error()
      const next = ResearchReport.parse(await res.json())
      if (draftVersion.current !== next.id) {
        draftVersion.current = next.id
        setSelection('')
        setQuestion('')
        setTarget('original')
        const defaultClaim =
          next.citations[0]?.claim ?? 'Agent Loop 工具调用与执行恢复边界'
        const symbols = [
          ...new Set(next.citations.map((c) => c.symbol).filter(Boolean)),
        ].slice(0, 3)
        setTrackConclusion(defaultClaim)
        setTrackKeywords(['breaking change', ...symbols].join(', '))
      }
      setFile(next)
      dialog.current?.scrollTo(0, 0)
      if (!dialog.current?.open) dialog.current?.showModal()
      onChecked?.()
    } catch {
      setError(true)
      onChecked?.()
    } finally {
      openBusy.current = false
    }
  }

  const openRef = useRef(open)
  openRef.current = open

  useEffect(() => {
    const listener = (event: Event) => {
      const detail = (
        event as CustomEvent<{ delegation?: string; version?: string }>
      ).detail
      if (detail?.delegation === delegation)
        void openRef.current(detail.version)
    }
    window.addEventListener('aide:open-report', listener)
    return () => window.removeEventListener('aide:open-report', listener)
  }, [delegation])

  useEffect(() => {
    if (quote && quote.text !== '正在读取快照…') {
      quoteBox.current?.scrollIntoView({ block: 'nearest' })
    }
  }, [quote])

  async function followup(action: 'ask' | 'rework') {
    if (!file || followupBusy.current) return
    if (!selection.trim() || !question.trim()) return
    followupBusy.current = true
    setActionBusy(action)
    setActionFailed(false)
    setAnswer('')
    setActionNote('')
    try {
      const res = await fetch(path + '/' + file.id + '/followup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          version: file.id,
          selection,
          question,
          action,
          target,
        }),
      }).catch(() => null)
      if (draftVersion.current !== file.id) return
      if (!res?.ok) {
        setActionFailed(true)
        setActionNote(
          action === 'ask'
            ? '追问失败，请检查选区、模型配置、单次费用上界或剩余预算'
            : '返工请求被拒绝，请先停止当前执行或检查授权',
        )
        return
      }
      if (action === 'ask') {
        const value = ReportFollowupResult.parse(await res.json())
        if (draftVersion.current !== file.id) return
        setAnswer(value.answer)
        setActionNote('已绑定此报告版本与选区')
      } else {
        const value = (await res.json()) as {
          delegation?: string
          run?: string
        }
        if (draftVersion.current !== file.id) return
        setActionNote(
          target === 'new'
            ? '已另建依赖此版本的委托草稿'
            : `已为此版本新建返工 Run（${value.run?.slice(0, 8) ?? '等待确认'}），原版保留`,
        )
        onChecked?.()
      }
    } catch {
      if (draftVersion.current !== file.id) return
      setActionFailed(true)
      setActionNote(
        action === 'ask'
          ? '追问失败，请检查选区、模型配置或剩余预算'
          : '返工请求被拒绝，请先停止当前执行或检查授权',
      )
    } finally {
      followupBusy.current = false
      setActionBusy('')
    }
  }

  async function toggleEvidence(index: number) {
    if (!file) return
    evidenceRequest.current?.abort()
    if (quote?.index === index) {
      setQuote(null)
      return
    }
    const cited = file.citations[index]
    const request = new AbortController()
    evidenceRequest.current = request
    setQuote({
      index,
      citedLine: cited?.line ?? 0,
      headerPath: cited?.path ?? '',
      text: '正在读取快照…',
    })
    const text = await fetch(path + '/' + file.id + '/evidence/' + index, {
      signal: request.signal,
    })
      .then((res) => (res.ok ? res.text() : null))
      .catch(() => null)
    if (!request.signal.aborted)
      setQuote({
        index,
        citedLine: cited?.line ?? 0,
        headerPath: cited?.path ?? '',
        text:
          text === null
            ? '引用不可用，请检查授权、路径与符号'
            : text,
      })
  }

  function captureCurrentBodySelection(): string {
    const range = window.getSelection()
    const text = range?.toString().trim() ?? ''
    if (
      text &&
      body.current?.contains(range?.anchorNode ?? null) &&
      body.current.contains(range?.focusNode ?? null)
    ) {
      return text
    }
    return ''
  }

  function useSelection() {
    if (followupBusy.current) return
    const text = captureCurrentBodySelection() || liveSelection
    if (text) {
      if (text.length > 8000) {
        setActionFailed(true)
        setActionNote('请缩短选区，最多 8000 个字符。')
        setSelection('')
      } else {
        setSelection(text)
        setAnswer('')
        setActionNote('')
      }
    }
    questionBox.current?.focus({ preventScroll: true })
    questionBox.current?.scrollIntoView({ block: 'center' })
  }

  function trackSelectedConclusion() {
    const picked = captureCurrentBodySelection() || liveSelection
    if (picked && picked.length <= 2000) {
      setTrackConclusion(picked)
    }
    if (trackingSection.current) {
      trackingSection.current.open = true
      trackingSection.current.scrollIntoView({
        behavior: 'smooth',
        block: 'center',
      })
    }
  }

  function downloadReport() {
    if (!file) return
    const url = URL.createObjectURL(
      new Blob([file.markdown], { type: 'text/markdown;charset=utf-8' }),
    )
    const link = document.createElement('a')
    link.href = url
    link.download = 'aide-' + file.id + '.md'
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const orderedVersions = [...versions].reverse()
  const activeVersionIndex = file
    ? orderedVersions.findIndex((v) => v.id === file.id)
    : -1

  return (
    <>
      <button type="button" onClick={() => void open()}>
        阅读报告
      </button>
      {error && (
        <div role="alert" className="inline-feedback error">
          报告不可用，请检查文件完整性和授权。
        </div>
      )}
      <dialog
        ref={dialog}
        aria-label="研究报告"
        className="reader"
        onClose={() => {
          evidenceRequest.current?.abort()
          setFile(undefined)
          setLiveSelection('')
        }}
      >
        <header>
          <div className="reader-shortcuts">
            <button
              type="button"
              className="quiet btn-sm"
              onClick={() => dialog.current?.scrollTo(0, 0)}
            >
              回到目录
            </button>
            {file && file.citations.length > 0 && (
              <button
                type="button"
                className="quiet btn-sm"
                onClick={() => sources.current?.focus()}
              >
                核验源码
              </button>
            )}
            <button
              type="button"
              className="quiet btn-sm"
              onMouseDown={(event) => event.preventDefault()}
              onClick={useSelection}
            >
              追问或返工
            </button>
          </div>
          <div className="controls">
            {orderedVersions.length > 1 && file && (
              <div className="reader-version-pills" aria-label="阅读器内切换版本">
                {orderedVersions.map((ver, idx) => (
                  <button
                    key={ver.id}
                    type="button"
                    className={
                      ver.id === file.id ? 'btn-sm' : 'quiet btn-sm'
                    }
                    onClick={() => {
                      onVersionChange?.(ver.id)
                      void open(ver.id)
                    }}
                  >
                    v{idx + 1}
                  </button>
                ))}
              </div>
            )}
            {file && (
              <a
                className="quiet download-link-btn"
                href={path + '/' + file.id + '/download'}
                download={'aide-' + file.id + '.md'}
                onClick={(event) => {
                  event.preventDefault()
                  downloadReport()
                }}
              >
                下载 Markdown
              </a>
            )}
            <button type="button" onClick={() => dialog.current?.close()}>
              关闭报告
            </button>
          </div>
        </header>
        {file && (
          <div className="reader-body">
            {file.rework && (
              <div className="rework-provenance-banner">
                <strong>
                  局部返工修订版
                  {activeVersionIndex >= 0 ? `（v${activeVersionIndex + 1}）` : ''}
                </strong>
                <span>
                  基于原报告版本 <code>{file.rework.sourceVersion.slice(0, 8)}</code>{' '}
                  修订，原版完整保留，可在顶栏切换对照。
                </span>
              </div>
            )}

            <nav aria-label="目录" className="report-toc">
              <ul>
                {TOC_SECTIONS.map((sec) => (
                  <li key={sec}>
                    <button
                      type="button"
                      className="quiet btn-sm"
                      onClick={() => {
                        const targetEl = document.getElementById(file.id + sec)
                        targetEl?.scrollIntoView({
                          behavior: 'smooth',
                          block: 'start',
                        })
                        targetEl?.focus({ preventScroll: true })
                      }}
                    >
                      {sec}
                    </button>
                  </li>
                ))}
              </ul>
            </nav>

            {liveSelection && (
              <div className="reader-selection-bar" role="region" aria-label="选区快捷操作">
                <small>
                  已选中 {liveSelection.length} 字：“
                  {liveSelection.slice(0, 36)}
                  {liveSelection.length > 36 ? '…' : ''}”
                </small>
                <div className="controls">
                  <button
                    type="button"
                    className="btn-sm"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={useSelection}
                  >
                    追问或要求返工
                  </button>
                  <button
                    type="button"
                    className="quiet btn-sm"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={trackSelectedConclusion}
                  >
                    以后影响这个设计再告诉我
                  </button>
                </div>
              </div>
            )}

            <div
              ref={body}
              className="reader-content"
              onMouseUp={() => setLiveSelection(captureCurrentBodySelection())}
              onKeyUp={() => setLiveSelection(captureCurrentBodySelection())}
            >
              <Markdown
                skipHtml
                remarkPlugins={[gfm]}
                components={{
                  table: ({ children }) => (
                    <div className="reader-table">
                      <table>{children}</table>
                    </div>
                  ),
                  h2: ({ children }) => (
                    <h2 tabIndex={-1} id={file.id + String(children)}>
                      {children}
                    </h2>
                  ),
                  a: ({ href, children }) =>
                    href?.startsWith('#') ? (
                      <button
                        type="button"
                        className="quiet btn-sm"
                        onClick={() =>
                          document
                            .getElementById(file.id + href.slice(1))
                            ?.focus()
                        }
                      >
                        {children}
                      </button>
                    ) : (
                      <a href={href} target="_blank" rel="noreferrer">
                        {children}
                      </a>
                    ),
                  img: () => null,
                }}
              >
                {stripDuplicateTocBlock(file.markdown)}
              </Markdown>
            </div>

            {file.citations.length > 0 && (
              <section className="citations-panel" ref={sources} tabIndex={-1}>
                <h4>源码定位核验（点击展开只读快照上下文）</h4>
                <div className="citations-list">
                  {file.citations.map((ref, i) => (
                    <div key={i} className="citation-card">
                      <div className="citation-claim">
                        <span
                          className={
                            'citation-owner-tag ' +
                            (ref.owner === 'SDK' ? 'owner-sdk' : 'owner-app')
                          }
                        >
                          {ref.owner}
                        </span>
                        <span>{ref.claim}</span>
                      </div>
                      <button
                        type="button"
                        className="quiet btn-sm"
                        aria-expanded={quote?.index === i}
                        onClick={() => void toggleEvidence(i)}
                      >
                        {ref.owner} · {ref.path}:{ref.line} · {ref.symbol}
                      </button>
                      {quote?.index === i && (
                        <pre
                          ref={quoteBox}
                          aria-label="引用原文"
                          aria-live="polite"
                        >
                          {quote.headerPath
                            ? quote.headerPath + '\n'
                            : ''}
                          {quote.text.split('\n').map((ln, idx) => {
                            const num = Number(ln.split(' ', 1)[0])
                            const isTarget = num === quote.citedLine
                            return (
                              <div
                                key={idx}
                                className={
                                  isTarget
                                    ? 'snapshot-line cited'
                                    : 'snapshot-line'
                                }
                              >
                                {ln}
                              </div>
                            )
                          })}
                        </pre>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            )}

            <section className="followup" aria-label="报告追问与返工">
              <div className="card-header-row">
                <h4>绑定此版本的追问或返工</h4>
                <button
                  type="button"
                  className="quiet btn-sm"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={useSelection}
                >
                  填入页面选区
                </button>
              </div>
              <div className="form-grid-2">
                <label>
                  选中内容
                  <textarea
                    maxLength={8000}
                    disabled={actionBusy !== ''}
                    rows={3}
                    className="bordered-textarea"
                    value={selection}
                    onChange={(e) => setSelection(e.target.value)}
                    placeholder="在上方正文中划选段落后点击「填入页面选区」，或直接输入…"
                  />
                </label>
                <label>
                  追问或修订要求
                  <textarea
                    maxLength={8000}
                    disabled={actionBusy !== ''}
                    rows={3}
                    className="bordered-textarea"
                    ref={questionBox}
                    value={question}
                    onChange={(e) => setQuestion(e.target.value)}
                    placeholder="提问细节（不改原版），或要求修订补充后生成新版报告…"
                  />
                </label>
              </div>
              <label>
                修订目标
                <select
                  aria-label="修订目标"
                  disabled={actionBusy !== ''}
                  value={target}
                  onChange={(e) =>
                    setTarget(e.target.value as 'original' | 'new')
                  }
                >
                  <option value="original">在原委托中生成新版，保留原版</option>
                  <option value="new">另建委托草稿</option>
                </select>
              </label>
              <div className="controls" aria-busy={actionBusy !== ''}>
                <button
                  type="button"
                  className="quiet"
                  disabled={
                    actionBusy !== '' || !selection.trim() || !question.trim()
                  }
                  onClick={() => void followup('ask')}
                >
                  {actionBusy === 'ask' ? '正在追问…' : '追问此版本'}
                </button>
                <button
                  type="button"
                  disabled={
                    actionBusy !== '' || !selection.trim() || !question.trim()
                  }
                  onClick={() => void followup('rework')}
                >
                  {actionBusy === 'rework' ? '正在提交…' : '要求返工'}
                </button>
              </div>
              {actionNote && (
                <div
                  role={actionFailed ? 'alert' : 'status'}
                  className={
                    'inline-feedback ' + (actionFailed ? 'error' : 'ok')
                  }
                >
                  {actionNote}
                </div>
              )}
              {answer && <pre aria-label="追问回答">{answer}</pre>}
            </section>

            <details
              ref={trackingSection}
              className="reader-tracking-box"
              aria-label="在此报告上建立持续追踪"
            >
              <summary>
                持续追踪此设计结论（“以后影响这个设计的更新再告诉我”）
              </summary>
              <form
                className="compact-form"
                onSubmit={async (e) => {
                  e.preventDefault()
                  if (trackBusy || !file) return
                  const keywords = trackKeywords
                    .split(/[,，]/)
                    .map((k) => k.trim())
                    .filter(Boolean)
                  if (!trackConclusion.trim() || !keywords.length) {
                    setTrackNote('请填写需要守住的原结论与至少一个关注词')
                    return
                  }
                  setTrackBusy(true)
                  setTrackNote('')
                  try {
                    if (trackRepo.trim()) {
                      const srcRes = await fetch('/api/private/observations', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                          delegation,
                          kind: 'releases',
                          url: trackRepo.trim(),
                          label: trackRepo.trim() + ' 发布',
                          firstBehavior: 'baseline',
                          notifyPolicy: 'manual',
                        }),
                      }).catch(() => null)
                      if (!srcRes?.ok) {
                        setTrackNote(
                          '发布源配置失败：请填写有效的 GitHub owner/repo 或公开 Releases 地址',
                        )
                        return
                      }
                      await fetch(
                        '/api/private/observations/' + delegation + '/check',
                        {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: '{}',
                        },
                      ).catch(() => null)
                    }
                    const res = await fetch('/api/private/tracking', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        delegation,
                        reportDelegation: delegation,
                        reportVersion: file.id,
                        conclusion: trackConclusion.trim(),
                        keywords,
                      }),
                    }).catch(() => null)
                    if (!res?.ok) {
                      setTrackNote('建立报告影响追踪失败')
                      return
                    }
                    setTrackRepo('')
                    setTrackNote(
                      `已绑定当前报告版本建立设计影响追踪，${await trackingScheduleText(res)}；无关更新保持安静，命中关键变化时将通过站内通知提醒。`,
                    )
                    await Promise.all([
                      client.invalidateQueries({
                        queryKey: ['tracking', delegation],
                      }),
                      client.invalidateQueries({
                        queryKey: ['observations', delegation],
                      }),
                      client.invalidateQueries({ queryKey: ['delegations'] }),
                    ])
                  } finally {
                    setTrackBusy(false)
                  }
                }}
              >
                <small className="card-desc">
                  将锁定当前报告版本 <code>{file.id.slice(0, 8)}</code>
                  （后续返工不会静默替换此基准）。
                </small>
                <label>
                  需要守住的原结论
                  <textarea
                    rows={2}
                    className="bordered-textarea"
                    value={trackConclusion}
                    onChange={(e) => setTrackConclusion(e.target.value)}
                    required
                  />
                </label>
                <div className="form-grid-2">
                  <label>
                    关注词（逗号分隔）
                    <input
                      value={trackKeywords}
                      onChange={(e) => setTrackKeywords(e.target.value)}
                      placeholder="breaking change, runAgentLoop"
                      required
                    />
                  </label>
                  <label>
                    关联 GitHub 仓库或发布地址（可选，一键建立基准）
                    <input
                      value={trackRepo}
                      onChange={(e) => setTrackRepo(e.target.value)}
                      placeholder="例如 openai/openai-node"
                    />
                    {trackRepo.trim() && (
                      <small className="muted-hint">
                        <code>
                          {normalizeObservationUrl('releases', trackRepo)}
                        </code>
                      </small>
                    )}
                  </label>
                </div>
                <div className="controls">
                  <button type="submit" disabled={trackBusy}>
                    {trackBusy ? '正在建立追踪…' : '以后影响这个设计再告诉我'}
                  </button>
                </div>
                {trackNote && (
                  <div
                    role="status"
                    className={
                      'inline-feedback ' +
                      (trackNote.startsWith('已绑定') ? 'ok' : 'warn')
                    }
                  >
                    {trackNote}
                  </div>
                )}
              </form>
            </details>

            <footer>
              <div>
                报告版本 {file.id} · 委托约定 v{file.revision}
              </div>
              SHA-256 <code>{file.digest}</code>
            </footer>
          </div>
        )}
      </dialog>
    </>
  )
}
