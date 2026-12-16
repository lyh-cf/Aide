import React, { useEffect, useRef, useState } from 'react'
import { ReportFollowupResult, ResearchReport } from '@aide/contracts'
import Markdown from 'react-markdown'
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
  const [quote, setQuote] = useState('')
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
    setQuote('')
    setError(false)
    setAnswer('')
    setActionNote('')
    const selected = versionOverride ?? version
    try {
      const res = await fetch(path + (selected ? '?version=' + selected : ''))
      if (!res.ok) throw Error()
      setFile(ResearchReport.parse(await res.json()))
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
      if (!res?.ok) {
        setActionNote(
          action === 'ask'
            ? '追问失败，请检查选区、模型配置或剩余预算'
            : '返工请求被拒绝，请先停止当前执行或检查授权',
        )
        return
      }
      if (action === 'ask') {
        const value = ReportFollowupResult.parse(await res.json())
        setAnswer(value.answer)
        setActionNote('已绑定此报告版本与选区')
      } else {
        const value = (await res.json()) as {
          delegation?: string
          run?: string
        }
        setActionNote(
          target === 'new'
            ? '已另建依赖此版本的委托草稿'
            : `已为此版本新建返工 Run（${value.run?.slice(0, 8) ?? '等待确认'}），原版保留`,
        )
        onChecked?.()
      }
    } catch {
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
        onClose={() => setFile(undefined)}
      >
        <header>
          <div className="reader-header-meta">
            <strong>源码研究报告</strong>
            {file && (
              <small>
                报告版本 {file.id} · 委托约定 v{file.revision}
              </small>
            )}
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
            <Markdown
              skipHtml
              remarkPlugins={[gfm]}
              components={{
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

            {file.citations.length > 0 && (
              <section className="citations-panel">
                <h4>源码定位核验（点击展开快照原文）</h4>
                <div className="citations-list">
                  {file.citations.map((ref, i) => (
                    <div key={i} className="citation-card">
                      <div>{ref.claim}</div>
                      <button
                        type="button"
                        className="quiet btn-sm"
                        onClick={async () => {
                          const res = await fetch(
                            path + '/' + file.id + '/evidence/' + i,
                          ).catch(() => null)
                          setQuote(
                            res?.ok
                              ? ref.path + '\n' + (await res.text())
                              : '引用不可用，请检查授权、路径与符号',
                          )
                        }}
                      >
                        {ref.owner} · {ref.path}:{ref.line} · {ref.symbol}
                      </button>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {quote && <pre aria-label="引用原文">{quote}</pre>}

            <section className="followup" aria-label="报告追问与返工">
              <div className="card-header-row">
                <h4>绑定此版本的追问或返工</h4>
                <button
                  type="button"
                  className="quiet btn-sm"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    const selected =
                      window.getSelection()?.toString().trim() ?? ''
                    if (selected) setSelection(selected)
                  }}
                >
                  填入页面选区
                </button>
              </div>
              <div className="form-grid-2">
                <label>
                  选中内容
                  <textarea
                    maxLength={8000}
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
                    rows={3}
                    className="bordered-textarea"
                    value={question}
                    onChange={(e) => setQuestion(e.target.value)}
                  />
                </label>
              </div>
              <label>
                修订目标
                <select
                  aria-label="修订目标"
                  value={target}
                  onChange={(e) =>
                    setTarget(e.target.value as 'original' | 'new')
                  }
                >
                  <option value="original">原委托新建返工 Run</option>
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
                  追问此版本
                </button>
                <button
                  type="button"
                  disabled={
                    actionBusy !== '' || !selection.trim() || !question.trim()
                  }
                  onClick={() => void followup('rework')}
                >
                  要求返工
                </button>
              </div>
              {actionNote && (
                <div role="status" className="inline-feedback ok">
                  {actionNote}
                </div>
              )}
              {answer && <pre aria-label="追问回答">{answer}</pre>}
            </section>

            <footer>
              SHA-256 <code>{file.digest}</code>
            </footer>
          </div>
        )}
      </dialog>
    </>
  )
}
