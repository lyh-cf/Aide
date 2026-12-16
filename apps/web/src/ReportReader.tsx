import React, { useEffect, useRef, useState } from 'react'
import { ReportFollowupResult, ResearchReport } from '@aide/contracts'
import Markdown from 'react-markdown'
import './reader-ux.css'
import gfm from 'remark-gfm'

export function ReportReader({
  path,
  version,
  delegation,
  onChecked,
}: {
  path: string
  version?: string
  delegation: string
  onChecked?: () => void
}) {
  const [quote, setQuote] = useState<{ index: number; text: string } | null>(
    null,
  )
  const evidenceRequest = useRef<AbortController | null>(null)
  const draftVersion = useRef('')
  const body = useRef<HTMLDivElement>(null)
  const sources = useRef<HTMLElement>(null)
  const questionBox = useRef<HTMLTextAreaElement>(null)
  const [actionFailed, setActionFailed] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const [file, setFile] = useState<typeof ResearchReport._output>()
  const [error, setError] = useState(false)
  const [selection, setSelection] = useState('')
  const [question, setQuestion] = useState('')
  const [answer, setAnswer] = useState('')
  const [actionNote, setActionNote] = useState('')
  const [target, setTarget] = useState<'original' | 'new'>('original')
  const [actionBusy, setActionBusy] = useState<'' | 'ask' | 'rework'>('')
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
            ? '追问失败，请检查选区、模型配置或剩余预算'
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
    const request = new AbortController()
    evidenceRequest.current = request
    setQuote({ index, text: '正在读取快照…' })
    const text = await fetch(path + '/' + file.id + '/evidence/' + index, {
      signal: request.signal,
    })
      .then((res) => (res.ok ? res.text() : null))
      .catch(() => null)
    if (!request.signal.aborted)
      setQuote({
        index,
        text:
          text === null
            ? '引用不可用，请检查授权、路径与符号'
            : file.citations[index]?.path + '\n' + text,
      })
  }

  function useSelection() {
    if (followupBusy.current) return
    const range = window.getSelection()
    const text = range?.toString().trim()
    if (
      text &&
      body.current?.contains(range?.anchorNode ?? null) &&
      body.current.contains(range?.focusNode ?? null)
    ) {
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
            <div ref={body} className="reader-content">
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
                  ul: ({ children }) => (
                    <nav aria-label="目录" className="report-toc">
                      <ul>{children}</ul>
                    </nav>
                  ),
                  a: ({ children }) => (
                    <button
                      type="button"
                      className="quiet btn-sm"
                      onClick={() =>
                        document
                          .getElementById(file.id + String(children))
                          ?.focus()
                      }
                    >
                      {children}
                    </button>
                  ),
                  img: () => null,
                }}
              >
                {file.markdown}
              </Markdown>
            </div>

            {file.citations.length > 0 && (
              <section className="citations-panel" ref={sources} tabIndex={-1}>
                <h4>源码定位核验（点击展开快照原文）</h4>
                <div className="citations-list">
                  {file.citations.map((ref, i) => (
                    <div key={i} className="citation-card">
                      <div>{ref.claim}</div>
                      <button
                        type="button"
                        className="quiet btn-sm"
                        aria-expanded={quote?.index === i}
                        onClick={() => void toggleEvidence(i)}
                      >
                        {ref.owner} · {ref.path}:{ref.line} · {ref.symbol}
                      </button>
                      {quote?.index === i && (
                        <pre aria-label="引用原文" aria-live="polite">
                          {quote.text}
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
