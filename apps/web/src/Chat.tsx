import './daily-ux.css'
import { Agreement, useDelegations, command } from './Agreement.js'
import React, { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import Markdown from 'react-markdown'
import gfm from 'remark-gfm'
import {
  HistoryReference,
  HistoryReferences,
  HistoryResult,
  Profile,
  Timeline,
  Turn,
} from '@aide/contracts'

type HistoryRef = typeof HistoryReference._output

const api = '/api/private/chat'
const historyApi = '/api/private/history'
const kindLabels: Record<string, string> = {
  message: '消息',
  delegation: '委托',
  material: '资料',
  report: '报告',
}
const temporalLabels: Record<'then' | 'now' | 'compare', string> = {
  then: '当时',
  now: '现在',
  compare: '对比当时与现在',
}

function notifyExpiredSession() {
  window.dispatchEvent(
    new CustomEvent('aide:unauthorized', {
      detail: '登录已过期，请重新登录',
    }),
  )
}

function focusElement(id: string) {
  const el = document.getElementById(id)
  if (!el) return
  el.scrollIntoView({ behavior: 'smooth', block: 'center' })
  el.focus({ preventScroll: true })
}

function searchSnippet(text: string, term: string) {
  const index = text.toLowerCase().indexOf(term.toLowerCase())
  if (index < 0) return text.slice(0, 64)
  const start = Math.max(0, index - 24)
  const end = index + term.length
  return (
    <>
      {start > 0 && '…'}
      {text.slice(start, index)}
      <mark>{text.slice(index, end)}</mark>
      {text.slice(end, end + 40)}
      {text.length > end + 40 && '…'}
    </>
  )
}

const STARTER_PROMPTS = [
  {
    title: '示例：异步源码研究',
    desc: '睡前交代代码仓研究，区分 SDK 与应用职责并输出可核验报告',
    prompt:
      '睡前我把一个开源项目交给你。请读源码，解释 Agent Loop 怎样调用工具、怎样处理执行中断。把 Pi 提供的机制和应用自己实现的部分分开，给我一份能逐条核对源码的 Markdown 报告。明早我来看。',
  },
  {
    title: '示例：架构与工程探讨',
    desc: '直接提问技术方案取舍，无需建立长期委托',
    prompt:
      '在单用户自托管 Agent 服务中，SQLite WAL 模式配合本地只读快照有哪些需要注意的事务边界？',
  },
  {
    title: '示例：跨时间复盘提问',
    desc: '按当时或现在的有效授权与决定记录回查依据',
    prompt: '我们之前关于运行时恢复策略做过什么决定？现在还有效吗？',
    history: true,
  },
] as const

export function useDraft(signedIn: boolean) {
  const [question, setQuestion] = useState('')
  const [id, setId] = useState(() => crypto.randomUUID())
  const [sending, setSending] = useState(false)
  const [temporary, setTemporary] = useState(false)
  const [historyMode, setHistoryMode] = useState(false)
  const [referenceKey, setReferenceKey] = useState('')
  const [temporal, setTemporal] = useState<'then' | 'now' | 'compare'>('now')
  useEffect(() => {
    if (signedIn) return
    setQuestion('')
    setId(crypto.randomUUID())
    setTemporary(false)
    setHistoryMode(false)
    setTemporal('now')
    setReferenceKey('')
  }, [signedIn])
  return {
    question,
    setQuestion,
    id,
    setId,
    sending,
    setSending,
    temporary,
    setTemporary,
    historyMode,
    setHistoryMode,
    referenceKey,
    setReferenceKey,
    temporal,
    setTemporal,
  }
}

export function Chat({
  origin,
  profile,
  modelConnected = true,
  onOpenSettings,
  draft,
}: {
  origin: string
  profile?: typeof Profile._output
  modelConnected?: boolean
  onOpenSettings?: (target?: string) => void
  draft: ReturnType<typeof useDraft>
}) {
  const {
    question,
    setQuestion,
    id,
    setId,
    sending,
    setSending,
    temporary,
    setTemporary,
    historyMode,
    setHistoryMode,
    referenceKey,
    setReferenceKey,
    temporal,
    setTemporal,
  } = draft
  const agreements = useDelegations()
  const [search, setSearch] = useState('')
  const [note, setNote] = useState('')
  const [retrying, setRetrying] = useState<string | null>(null)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const retryLock = useRef<string | null>(null)

  const { data, refetch } = useQuery({
    queryKey: ['chat'],
    gcTime: 0,
    queryFn: async () => {
      const response = await fetch(api)
      if (response.status === 401) notifyExpiredSession()
      return Timeline.parse(await response.json())
    },
  })
  const references = useQuery({
    queryKey: ['history-references'],
    gcTime: 0,
    queryFn: async () => {
      const response = await fetch(historyApi + '/references')
      if (response.status === 401) notifyExpiredSession()
      return HistoryReferences.parse(await response.json())
    },
  })

  useEffect(() => {
    if (origin && data) focusElement(origin)
  }, [origin, !!data])

  useEffect(() => {
    if (historyMode) void references.refetch()
  }, [historyMode])

  const client = useQueryClient()
  const writing = data?.find((t) => t.state === 'writing')?.id

  useEffect(() => {
    if (!writing) return
    const events = new EventSource(api + '/' + writing + '/events')
    events.onmessage = (event) => {
      const turn = Turn.parse(JSON.parse(event.data))
      if (turn.state !== 'writing') {
        events.close()
        void references.refetch()
      }
      client.setQueryData<typeof Timeline._output>(['chat'], (prior) =>
        prior?.map((t) => (t.id === turn.id ? turn : t)),
      )
    }
    events.onerror = () => void refetch()
    return () => events.close()
  }, [writing, refetch, client])

  async function sendHistory(
    text: string,
    reference: HistoryRef | undefined,
    when: 'then' | 'now' | 'compare',
  ) {
    const trimmed = text.trim()
    if (sending || !trimmed) return
    if (trimmed.length > 8000) return setNote('历史提问不能超过 8000 个字符')
    setSending(true)
    const response = await fetch(api, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: crypto.randomUUID(),
        question: text,
        history: {
          reference,
          temporal: when,
          auto: !reference,
        },
      }),
    }).catch(() => null)
    setSending(false)
    if (response?.status === 401) return notifyExpiredSession()
    if (!response?.ok) return setNote('历史查询失败，请刷新后重试')
    setNote('')
    await Promise.all([refetch(), references.refetch()])
  }

  const fallbackReference = (() => {
    if (!referenceKey) return undefined
    const [kind, objId, ver] = referenceKey.split(':')
    if (
      (kind === 'message' ||
        kind === 'delegation' ||
        kind === 'material' ||
        kind === 'report') &&
      objId
    ) {
      return { kind, id: objId, version: ver || null } as HistoryRef
    }
    return undefined
  })()
  const referenceInput = useRef<HTMLSelectElement>(null)
  const selectedItem = references.data?.find(
    (item) => item.key === referenceKey,
  )
  const selectedReference = selectedItem?.reference ?? fallbackReference
  function exitHistory() {
    setHistoryMode(false)
    setReferenceKey('')
    setTemporal('now')
  }
  const [changingTopic, setChangingTopic] = useState(false)
  const trimmedQuestion = question.trim()
  const maxQuestionLength = historyMode ? 8000 : 16000
  const overLimit = trimmedQuestion.length > maxQuestionLength

  const searchHits = search.trim()
    ? (data?.filter((t) =>
        (t.question + ' ' + t.answer)
          .toLowerCase()
          .includes(search.trim().toLowerCase()),
      ) ?? [])
    : []

  const thread = useRef<HTMLDivElement>(null)
  const [awayFromTools, setAwayFromTools] = useState(false)
  const latest = data?.at(-1)?.id
  useEffect(() => {
    if (!latest || origin) return
    const el = document.getElementById(latest)
    if (el && thread.current) thread.current.scrollTop = el.offsetTop
  }, [latest, origin])

  return (
    <div className="chat-workspace">
      <section className="chat">
        <div
          className="conversation-scroll"
          ref={thread}
          onScroll={(e) => setAwayFromTools(e.currentTarget.scrollTop > 64)}
        >
          <div className="chat-header-card">
            <div className="toolbar">
              <input
                type="search"
                aria-label="搜索记录"
                placeholder="搜索对话记录…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <button
                type="button"
                className="quiet"
                disabled={!!writing || sending || changingTopic}
                onClick={async () => {
                  setChangingTopic(true)
                  try {
                    const result = await fetch(api + '/topic', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: '{}',
                    })
                    if (result.status === 401) return notifyExpiredSession()
                    if (!result.ok) return setNote('切换失败，请检查连接后重试')
                    exitHistory()
                    setSearch('')
                    setId(crypto.randomUUID())
                    setNote('已开始新话题')
                    textarea.current?.focus()
                  } catch {
                    setNote('切换失败，请检查连接后重试')
                  } finally {
                    setChangingTopic(false)
                  }
                }}
              >
                新话题
              </button>
            </div>

            {search.trim() && (
              <aside className="search-results">
                {searchHits.length === 0 ? (
                  <small className="muted-hint">未找到匹配的对话记录</small>
                ) : (
                  searchHits.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      aria-label="定位消息"
                      className="quiet search-hit-btn"
                      onClick={() => {
                        setSearch('')
                        focusElement(t.id)
                      }}
                    >
                      <strong>
                        {searchSnippet(t.question, search.trim())}
                      </strong>
                      {t.answer && (
                        <small>{searchSnippet(t.answer, search.trim())}</small>
                      )}
                    </button>
                  ))
                )}
              </aside>
            )}

            <section className="history-query" aria-label="历史与引用">
              <div className="history-bar-top">
                <label className="checkbox-inline">
                  <input
                    type="checkbox"
                    checked={historyMode}
                    onChange={(e) =>
                      e.target.checked ? setHistoryMode(true) : exitHistory()
                    }
                  />
                  <span>启用历史提问</span>
                </label>
                {historyMode && (
                  <small className="history-caption">
                    按当前授权、范围与时间过滤，区分历史提议与已确认决定
                  </small>
                )}
              </div>
              {historyMode && (
                <div className="history-filters">
                  <label>
                    引用对象
                    <select
                      ref={referenceInput}
                      value={referenceKey}
                      onChange={(e) => setReferenceKey(e.target.value)}
                    >
                      <option value="">自动查找历史（模糊问题）</option>
                      {Object.entries(kindLabels).map(([kind, label]) => {
                        const items =
                          references.data?.filter(
                            (item) => item.reference.kind === kind,
                          ) ?? []
                        return items.length ? (
                          <optgroup key={kind} label={label}>
                            {items.map((item) => (
                              <option key={item.key} value={item.key}>
                                {item.label} · {item.detail}
                              </option>
                            ))}
                          </optgroup>
                        ) : null
                      })}
                    </select>
                  </label>
                  <label>
                    时间范围
                    <select
                      value={temporal}
                      onChange={(e) =>
                        setTemporal(
                          e.target.value as 'then' | 'now' | 'compare',
                        )
                      }
                    >
                      <option value="now">现在</option>
                      <option value="then">当时</option>
                      <option value="compare">对比当时与现在</option>
                    </select>
                  </label>
                  <button
                    type="button"
                    className="quiet"
                    disabled={sending}
                    onClick={async () => {
                      const response = await fetch(historyApi + '/rebuild', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: '{}',
                      }).catch(() => null)
                      if (response?.status === 401)
                        return notifyExpiredSession()
                      setNote(
                        response?.ok
                          ? '历史索引已按当前授权重建'
                          : '重建历史索引失败',
                      )
                    }}
                  >
                    重建历史索引
                  </button>
                </div>
              )}
            </section>
          </div>

          {!modelConnected && (
            <div className="onboarding-banner">
              <div>
                <strong>当前尚未配置模型服务</strong>
                <span>可以先起草委托，日常问答需要连接模型。</span>
              </div>
              {onOpenSettings && (
                <button
                  type="button"
                  className="quiet"
                  onClick={() => onOpenSettings('settings-model')}
                >
                  前往配置模型
                </button>
              )}
            </div>
          )}

          <div className="chat-timeline">
            {data && data.length === 0 && (
              <div className="empty-welcome">
                <div className="welcome-hero">
                  <span className="welcome-avatar" aria-hidden="true">
                    {profile?.avatar ?? '🌿'}
                  </span>
                  <div>
                    <strong>
                      你好{profile?.nickname ? `，${profile.nickname}` : ''}
                      ，我是 {profile?.name ?? 'Aide'}
                    </strong>
                    <span>今天想聊什么，或交给我做什么？</span>
                  </div>
                </div>
                <div className="starter-grid">
                  {STARTER_PROMPTS.map((item) => (
                    <button
                      key={item.title}
                      aria-label={item.title}
                      title={item.desc}
                      type="button"
                      className="quiet starter-card"
                      onClick={() => {
                        setQuestion(item.prompt)
                        setId(crypto.randomUUID())
                        setHistoryMode('history' in item)
                        textarea.current?.focus()
                      }}
                    >
                      {item.title.slice(3)}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {data?.map((t, i) => (
              <article key={t.id} id={t.id} tabIndex={-1} className="chat-turn">
                {i > 0 && data[i - 1]?.topic !== t.topic && (
                  <h3 className="topic-divider">新话题</h3>
                )}
                <div className="turn-user-row">
                  <div className="turn-meta-row">
                    {agreements.data?.some(
                      (d) => d.origin === t.id && d.state === 'Active',
                    ) && <small className="turn-tag">历史消息</small>}
                    {t.memoryDisabled && (
                      <small className="turn-tag muted">临时交流</small>
                    )}
                    {t.created > 0 && (
                      <small className="turn-time">
                        {new Date(t.created).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </small>
                    )}
                  </div>
                  <div className="question">{t.question}</div>
                </div>

                {(t.answer || t.state === 'writing' || t.history) && (
                  <div className="turn-assistant-row">
                    <span className="assistant-mini-avatar" aria-hidden="true">
                      {profile?.avatar ?? '🌿'}
                    </span>
                    <div className="assistant-bubble">
                      {t.state === 'writing' ? (
                        <div className="streaming-text">{t.answer}</div>
                      ) : t.answer ? (
                        <div className="answer-markdown">
                          <Markdown skipHtml remarkPlugins={[gfm]}>
                            {t.answer}
                          </Markdown>
                        </div>
                      ) : null}
                      {t.state === 'writing' && (
                        <small className="writing-pill">回答中…</small>
                      )}
                      {t.history && (
                        <HistoryAnswer
                          result={t.history}
                          onChoose={(reference, when) =>
                            void sendHistory(t.question, reference, when)
                          }
                        />
                      )}
                    </div>
                  </div>
                )}

                <div className="turn-footer-actions">
                  <div className="controls">
                    {t.state === 'done' && (
                      <button
                        type="button"
                        className="quiet btn-sm"
                        onClick={() => {
                          setHistoryMode(true)
                          setReferenceKey('message:' + t.id + ':')
                          void references.refetch()
                          textarea.current?.focus()
                        }}
                      >
                        引用此消息
                      </button>
                    )}
                    {t.kind !== 'clarify' &&
                      agreements.data &&
                      !agreements.data.some((d) => d.origin === t.id) &&
                      t.state === 'done' &&
                      !t.history && (
                        <button
                          type="button"
                          className="quiet btn-sm"
                          onClick={async () => {
                            const res = await command(t.id, 'reference')
                            if (!res?.ok) setNote('引用失败')
                            await agreements.refetch()
                          }}
                        >
                          引用为委托
                        </button>
                      )}
                    {t.kind === 'chat' &&
                      t.state === 'done' &&
                      !t.history &&
                      t.answer.trim() && (
                        <DecisionForm
                          turnId={t.id}
                          onSaved={() => setNote('已记录决定')}
                        />
                      )}
                  </div>
                </div>

                {t.kind === 'clarify' && (
                  <aside className="clarify-box">
                    <small>选择后定位到原约定，不会自动修改。</small>
                    <div className="controls">
                      {agreements.data?.map((d) => (
                        <button
                          key={d.id}
                          type="button"
                          className="quiet"
                          onClick={() => focusElement(d.origin)}
                        >
                          选择 {d.terms.source || d.terms.goal}
                        </button>
                      ))}
                    </div>
                  </aside>
                )}

                {agreements.data
                  ?.filter((d) => d.origin === t.id)
                  .map((d) => (
                    <Agreement key={d.id} item={d} />
                  ))}

                {t.state === 'interrupted' && (
                  <div className="interrupted-bar">
                    <small>回答未完成</small>
                    <button
                      type="button"
                      disabled={!!writing || retrying === t.id}
                      onClick={async () => {
                        if (retryLock.current) return
                        retryLock.current = t.id
                        setRetrying(t.id)
                        setNote('')
                        const response = await fetch(
                          api + '/' + t.id + '/retry',
                          {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: '{}',
                          },
                        ).catch(() => null)
                        retryLock.current = null
                        setRetrying(null)
                        if (response?.status === 401)
                          return notifyExpiredSession()
                        if (!response)
                          return setNote('重试失败，请检查连接后重试')
                        if (!response.ok) {
                          setNote(
                            response.status === 422
                              ? '重试失败，请检查模型配置'
                              : response.status === 409
                                ? '回答状态已变化，请刷新后重试'
                                : '重试失败，请检查连接后重试',
                          )
                          if (response.status === 409) await refetch()
                          return
                        }
                        await refetch()
                      }}
                    >
                      重试
                    </button>
                  </div>
                )}
              </article>
            ))}
          </div>
        </div>
        <form
          className="chat-composer"
          onSubmit={async (e) => {
            e.preventDefault()
            if (sending || changingTopic) return
            if (overLimit)
              return setNote(`消息不能超过 ${maxQuestionLength} 个字符`)
            setNote('')
            setSending(true)
            const response = await fetch(api, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                id,
                question,
                memoryDisabled: temporary,
                ...(historyMode
                  ? {
                      history: {
                        reference: selectedReference,
                        temporal,
                        auto: !selectedReference,
                      },
                    }
                  : {}),
              }),
            }).catch(() => null)
            setSending(false)
            if (!response) {
              setNote('发送结果未知，请重试')
              return
            }
            if (response.status === 401) return notifyExpiredSession()
            setId(crypto.randomUUID())
            if (!response.ok) {
              setNote(
                response.status === 422
                  ? '发送失败，请先在设置中验证模型'
                  : response.status === 409
                    ? '发送请求冲突，请刷新后重试'
                    : '发送失败，请检查输入后重试',
              )
              return
            }
            setQuestion('')
            setTemporary(false)
            exitHistory()
            setNote('')
            await Promise.all([
              refetch(),
              agreements.refetch(),
              references.refetch(),
            ])
          }}
        >
          {(awayFromTools || historyMode) && (
            <div className="conversation-tools">
              {awayFromTools && !historyMode && (
                <button
                  type="button"
                  className="quiet btn-sm"
                  onClick={() => {
                    if (thread.current) thread.current.scrollTop = 0
                    thread.current
                      ?.querySelector<HTMLInputElement>('input[type=search]')
                      ?.focus()
                  }}
                >
                  回到搜索栏 ↑
                </button>
              )}
              {historyMode && (
                <div className="history-context">
                  <button
                    type="button"
                    className="quiet btn-sm"
                    onClick={() => referenceInput.current?.focus()}
                  >
                    {temporalLabels[temporal]} ·{' '}
                    {selectedItem?.label ??
                      (referenceKey ? '检查所选引用' : '自动查找历史')}
                  </button>
                  <button
                    type="button"
                    className="quiet btn-sm"
                    aria-label="退出历史提问"
                    onClick={exitHistory}
                  >
                    ×
                  </button>
                </div>
              )}
            </div>
          )}
          <textarea
            ref={textarea}
            aria-label="输入消息"
            value={question}
            disabled={sending}
            rows={1}
            title="Enter 发送，Shift + Enter 换行"
            onChange={(e) => {
              setQuestion(e.target.value)
              setId(crypto.randomUUID())
            }}
            onKeyDown={(e) => {
              if (
                e.key === 'Enter' &&
                !e.shiftKey &&
                !e.ctrlKey &&
                !e.metaKey &&
                !e.altKey &&
                !e.nativeEvent.isComposing
              ) {
                e.preventDefault()
                if (!sending && !writing && trimmedQuestion && !overLimit) {
                  e.currentTarget.form?.requestSubmit()
                }
              }
            }}
            placeholder={historyMode ? '回查历史…' : '发消息，或交代一件事…'}
          />
          {temporary && (
            <span className="composer-notice">
              本次对话仍保存在历史记录中，附件也保留；不会形成个人记忆。
            </span>
          )}
          {overLimit && (
            <span role="alert" className="inline-feedback error">
              最多输入 {maxQuestionLength} 个字符（当前 {trimmedQuestion.length}
              ）
            </span>
          )}
          {note && (
            <span role="status" className="composer-status">
              {note}
            </span>
          )}
          <div className="composer-bar">
            <label className="checkbox-inline">
              <input
                type="checkbox"
                aria-label="临时交流（禁止写入记忆）"
                checked={temporary}
                onChange={(e) => setTemporary(e.target.checked)}
              />
              <span>临时交流</span>
            </label>
            <div className="composer-submit-group">
              {trimmedQuestion.length > 0 && !overLimit && (
                <small className="char-count">
                  {trimmedQuestion.length} / {maxQuestionLength}
                </small>
              )}
              <button
                type="submit"
                disabled={
                  sending ||
                  changingTopic ||
                  !!writing ||
                  !trimmedQuestion ||
                  overLimit
                }
              >
                {sending ? '发送中…' : '发送'}
              </button>
            </div>
          </div>
        </form>
      </section>
    </div>
  )
}

function DecisionForm({
  turnId,
  onSaved,
}: {
  turnId: string
  onSaved: () => void
}) {
  const [decision, setDecision] = useState<'accepted' | 'rejected'>('accepted')
  const [note, setNote] = useState('')
  const [error, setError] = useState('')
  return (
    <details className="decision-disclosure">
      <summary>记录这条建议的决定</summary>
      <div className="decision-popover">
        <label>
          决定
          <select
            aria-label="决定"
            value={decision}
            onChange={(e) =>
              setDecision(e.target.value as 'accepted' | 'rejected')
            }
          >
            <option value="accepted">采纳</option>
            <option value="rejected">否决</option>
          </select>
        </label>
        <label>
          决定说明
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="例如：实验后改用另一个方案"
          />
        </label>
        <button
          type="button"
          onClick={async () => {
            const response = await fetch(historyApi + '/decisions', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                subjectKind: 'message',
                subjectId: turnId,
                decision,
                note,
              }),
            }).catch(() => null)
            if (response?.status === 401) return notifyExpiredSession()
            if (!response?.ok) return setError('保存决定失败')
            setError('')
            setNote('')
            onSaved()
          }}
        >
          保存决定
        </button>
        {error && (
          <span role="alert" className="inline-feedback error">
            {error}
          </span>
        )}
      </div>
    </details>
  )
}

function HistoryAnswer({
  result,
  onChoose,
}: {
  result: typeof HistoryResult._output
  onChoose: (
    reference: HistoryRef | undefined,
    when: 'then' | 'now' | 'compare',
  ) => void
}) {
  return (
    <section className="history-answer" aria-label="历史回答">
      {result.gap && (
        <div role="alert" className="inline-feedback warn">
          {result.gap}
        </div>
      )}
      {result.choices.length > 0 && (
        <div className="controls" role="group" aria-label="选择引用对象">
          {result.choices.map((choice) => (
            <button
              key={choice.reference.id + (choice.reference.version ?? '')}
              type="button"
              onClick={() => onChoose(choice.reference, result.temporal)}
            >
              选择 {choice.label}
            </button>
          ))}
        </div>
      )}
      {result.evidence.map((item) => (
        <div
          key={item.id}
          className="history-evidence"
          role="group"
          aria-label={'历史证据 ' + item.label}
        >
          <div className="evidence-header">
            <small>
              {kindLabels[item.kind] ?? item.kind} ·{' '}
              {item.at ? new Date(item.at).toLocaleString() : '时间未知'}
              {item.version ? ` · 版本 ${item.version}` : ''}
            </small>
            {item.decision && (
              <span className="status-badge badge-muted">
                {item.decision === 'rejected' ? '已否决' : '已采纳'}
              </span>
            )}
          </div>
          <strong>{item.label}</strong>
          {item.kind === 'material' && item.available ? (
            <details>
              <summary>查看资料片段</summary>
              <pre>{item.snippet}</pre>
            </details>
          ) : item.available ? (
            <p>{item.snippet}</p>
          ) : (
            <p>该版本已撤权或不可用，未显示原文。</p>
          )}
          <div className="controls">
            {(item.kind === 'message' || item.kind === 'decision') && (
              <button
                type="button"
                className="quiet btn-sm"
                onClick={() => focusElement(item.objectId)}
              >
                定位原消息
              </button>
            )}
            {item.kind === 'delegation' && (
              <button
                type="button"
                className="quiet btn-sm"
                onClick={() => focusElement('delegation-' + item.objectId)}
              >
                定位委托
              </button>
            )}
            {item.kind === 'report' && (
              <button
                type="button"
                className="quiet btn-sm"
                onClick={() =>
                  window.dispatchEvent(
                    new CustomEvent('aide:open-report', {
                      detail: {
                        delegation: item.objectId,
                        version: item.version,
                      },
                    }),
                  )
                }
              >
                打开{item.label}
              </button>
            )}
          </div>
        </div>
      ))}
      {result.temporal && (
        <small>查询口径：{temporalLabels[result.temporal]}</small>
      )}
    </section>
  )
}
