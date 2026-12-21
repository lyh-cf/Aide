import './daily-ux.css'
import { Agreement, useDelegations } from './Agreement.js'
import { ARTIFACT_KIND_LABELS, openArtifactDrawer, useArtifacts } from './ArtifactDrawer.js'
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import Markdown from 'react-markdown'
import gfm from 'remark-gfm'
import {
  DeliveryFeedback,
  FeedbackRating,
  HistoryResult,
  MAIN_TOPIC_ID,
  MediaRef,
  Profile,
  timelinePageSize as pageSize,
  Turn,
} from '@aide/contracts'
import { formatClock, formatDayTime, formatTime } from './time.js'
import { flash } from './locate.js'
import { useTimeline, useTimelineSearch } from './useTimeline.js'
import { UPLOAD_ACCEPT, useUpload } from './Attachments.js'
import { AttachedImage, formatFileSize, type DraftAttachment } from './AttachedImage.js'
import { GetToKnow } from './GetToKnow.js'
import { AwayBrief } from './AwayBrief.js'
import { BrowserHandoffBanner } from './BrowserProfiles.js'
import { useNotifications } from './Notifications.js'
import { pastDeadline, scopeLabel, useAllMemories, type MemoryItem } from './Memories.js'

const api = '/api/private/chat'
const evidenceLabels: Record<string, string> = {
  message: '消息',
  delegation: '委托',
  material: '资料',
  report: '报告',
  decision: '决定',
  memory: '记忆',
}
const temporalLabels: Record<'then' | 'now' | 'compare', string> = {
  then: '当时',
  now: '现在',
  compare: '对比当时与现在',
}

const ATTACHED_HEADER =
  /^\[附件(文档|视频)：([^\n]+?)（(?:资料|附件) id=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}）\]\n?/i

function splitAttachedHeader(text: string): {
  badge: { kind: string; name: string } | null
  header: string
  body: string
} {
  const match = ATTACHED_HEADER.exec(text)
  if (!match) return { badge: null, header: '', body: text }
  return {
    badge: { kind: match[1]!, name: match[2]! },
    header: match[0],
    body: text.slice(match[0].length),
  }
}

function fileBadgeKind(mime: string): string {
  if (mime.startsWith('video/')) return '视频'
  if (mime.startsWith('audio/')) return '音频'
  return '文档'
}

function visibleQuestionText(text: string, files?: readonly MediaRef[]): string {
  const { badge, body } = splitAttachedHeader(text)
  const names = files?.length ? files.map((f) => f.name).join('、') : badge?.name
  if (!names) return text
  return body ? `${names} · ${body}` : names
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
  const area = el.closest('.conversation-scroll')
  const tall = !!area && el.offsetHeight > area.clientHeight
  const behavior: ScrollBehavior = area?.querySelector('.timeline-gap') ? 'instant' : 'smooth'
  el.scrollIntoView({ behavior, block: tall ? 'start' : 'center' })
  el.focus({ preventScroll: true })
  flash(el)
}

function focusMatch(id: string, term: string) {
  const el = document.getElementById(id)
  if (!el) return
  const area = el.closest('.conversation-scroll')
  const behavior: ScrollBehavior = area?.querySelector('.timeline-gap') ? 'instant' : 'smooth'
  el.focus({ preventScroll: true })
  flash(el)
  const needle = term.toLowerCase()
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const at = (node.textContent ?? '').toLowerCase().indexOf(needle)
    if (at < 0) continue
    const range = document.createRange()
    range.setStart(node, at)
    range.setEnd(node, at + term.length)
    node.parentElement?.scrollIntoView({ behavior, block: 'center' })
    if ('highlights' in CSS) CSS.highlights.set('search-hit', new Highlight(range))
    return
  }
  el.scrollIntoView({ behavior, block: 'center' })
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

/** 一轮回答的 Markdown；只在正文变化时重新解析，输入框每打一个字整页重绘时不再逐轮解析。 */
const AnswerMarkdown = React.memo(function AnswerMarkdown({ text }: { text: string }) {
  return (
    <div className="answer-markdown">
      <Markdown skipHtml remarkPlugins={[gfm]}>
        {text}
      </Markdown>
    </div>
  )
})

const STARTER_PROMPTS = [
  {
    title: '示例：每天定时推送',
    tag: '定时委托',
    desc: '到点在后台执行，结果写进对话并发通知，关掉网页也会做',
    prompt: '每天早上 8 点给我推送一条 AI 圈的重要新闻，附原始链接。',
  },
  {
    title: '示例：交给我慢慢做',
    tag: '后台执行',
    desc: '需要查很多资料的事交给我，做完后回来看结果',
    prompt: '帮我调研一下目前主流的个人笔记软件，对比同步方式、价格和导出格式，整理成一份表格，明早我来看。',
  },
  {
    title: '示例：记住关于我的事',
    tag: '个人记忆',
    desc: '记下你的情况与偏好，以后的回答和委托都会参考',
    prompt: '记住，我对花生过敏，推荐吃的时候帮我避开。',
  },
  {
    title: '示例：直接问我',
    tag: '即时回答',
    desc: '几句话能说清的问题，直接在这里回答',
    prompt: 'TCP 和 UDP 的主要区别是什么？分别适合什么场景？',
  },
] as const

export function useDraft(signedIn: boolean) {
  const [question, setQuestion] = useState('')
  const [attachment, setAttachment] = useState<DraftAttachment | null>(null)
  const [id, setId] = useState(() => crypto.randomUUID())
  const [sending, setSending] = useState(false)
  const [temporary, setTemporary] = useState(false)
  useEffect(() => {
    if (signedIn) return
    setAttachment(null)
    setQuestion('')
    setId(crypto.randomUUID())
    setTemporary(false)
  }, [signedIn])
  return {
    question,
    setQuestion,
    attachment,
    setAttachment,
    id,
    setId,
    sending,
    setSending,
    temporary,
    setTemporary,
  }
}

export function Chat({
  topic = MAIN_TOPIC_ID,
  topicTitle = '主对话',
  topics = [],
  onSelectTopic,
  searchInputRef,
  verifiedNotice,
  onDismissVerified,
  origin,
  profile,
  modelConnected = true,
  modelName,
  modelBase,
  onOpenSettings,
  onOpenDelegations,
  draft,
}: {
  topic?: number
  topicTitle?: string
  topics?: { id: number; title: string; kind: 'main' | 'thread' }[]
  onSelectTopic?: (topic: number) => void
  searchInputRef?: React.RefObject<HTMLInputElement | null>
  verifiedNotice?: string | null
  onDismissVerified?: () => void
  origin: { id: string } | null
  profile?: typeof Profile._output
  modelConnected?: boolean
  modelName?: string
  modelBase?: string
  onOpenSettings?: (target?: string) => void
  onOpenDelegations?: () => void
  draft: ReturnType<typeof useDraft>
}) {
  const {
    question,
    setQuestion,
    attachment,
    setAttachment,
    id,
    setId,
    sending,
    setSending,
    temporary,
    setTemporary,
  } = draft
  const agreements = useDelegations()
  const artifactsQuery = useArtifacts()
  const memories = useAllMemories()
  const [search, setSearch] = useState('')
  const [note, setNote] = useState('')
  const [retrying, setRetrying] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const [editingTurn, setEditingTurn] = useState<{
    id: string
    header: string
    badge: { kind: string; name: string } | null
  } | null>(null)
  const [editDraft, setEditDraft] = useState('')
  const [editBusy, setEditBusy] = useState(false)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const retryLock = useRef<string | null>(null)

  const {
    data: page,
    paging,
    refetch,
    load,
    update,
    error: timelineError,
  } = useTimeline(topic, onSelectTopic)
  const data = useMemo(() => page?.entries.map((entry) => entry.turn), [page])

  const thread = useRef<HTMLDivElement>(null)
  const anchor = useRef<{ element: HTMLElement; top: number } | null>(null)
  const [destination, setDestination] = useState<{ id: string; term?: string } | null>(null)
  const visible = useMemo(() => page?.entries.map((entry, i, entries) => ({
    ...entry,
    gap: entry.index - (entries[i - 1]?.index ?? -1) - 1,
  })) ?? [], [page])

  function reveal(from: number, count: number, keep?: string) {
    void load(`?start=${from}&limit=${count}`, () => {
      const element = keep ? document.getElementById(keep) : null
      if (element) anchor.current = { element, top: element.getBoundingClientRect().top }
    })
  }
  useLayoutEffect(() => {
    const pinned = anchor.current
    if (pinned && thread.current) {
      thread.current.scrollTop += pinned.element.getBoundingClientRect().top - pinned.top
      anchor.current = null
    }
  }, [page])

  const handledOrigin = useRef<{ id: string } | null>(null)
  const locating = Boolean(destination) || Boolean(origin && handledOrigin.current !== origin)

  function locate(id: string, term?: string) {
    if (document.getElementById(id)) setDestination({ id, term })
    else void load(`?around=${encodeURIComponent(id)}`, () => setDestination({ id, term }))
  }
  useLayoutEffect(() => {
    if (!destination || !document.getElementById(destination.id)) return
    if (destination.term) focusMatch(destination.id, destination.term)
    else focusElement(destination.id)
    setDestination(null)
  }, [destination, page])
  const originAvailable = !!origin && !!page
  useEffect(() => {
    if (origin && originAvailable && handledOrigin.current !== origin) {
      handledOrigin.current = origin
      locate(origin.id)
    }
  }, [origin, originAvailable])

  // 后台委托开始、结束或又到点执行一次时，把它写入的结果拉进时间线；周期委托两次都成功时只有上次执行时间会变
  const runSignature = (agreements.data ?? [])
    .map((d) => `${d.id}:${d.state}:${d.runState ?? ''}:${d.schedule?.lastRun ?? ''}`)
    .join('|')
  useEffect(() => {
    if (runSignature) void refetch()
  }, [runSignature])

  const client = useQueryClient()
  const writing = data?.find((t) => t.state === 'writing' && t.kind === 'chat')?.id
  // 对话回答与后台执行可能同时在写，每一轮都单独订阅
  const streaming = (data ?? [])
    .filter((t) => t.state === 'writing')
    .map((t) => t.id)
    .join(',')
  // 首次读取时就已结束的回答也要刷新模型状态和记忆列表。
  const settled = (data ?? [])
    .filter((t) => t.state !== 'writing')
    .map((t) => t.id + t.state + (t.failure?.kind ?? ''))
    .join(',')
  useEffect(() => {
    if (!settled) return
    void client.invalidateQueries({ queryKey: ['model'] })
    void client.invalidateQueries({ queryKey: ['memories-all'] })
    void client.invalidateQueries({ queryKey: ['artifacts'] })
    void client.invalidateQueries({ queryKey: ['browser-sites'] })
  }, [settled, client])
  const [stopping, setStopping] = useState(false)

  useEffect(() => {
    if (!streaming) return
    const sources = streaming.split(',').map((id) => {
      const events = new EventSource(api + '/' + id + '/events')
      events.onmessage = (event) => {
        const turn = Turn.parse(JSON.parse(event.data))
        if (turn.state !== 'writing') {
          events.close()
          void refetch()
        }
        update(turn)
      }
      events.onerror = () => void refetch()
      return events
    })
    return () => sources.forEach((events) => events.close())
  }, [streaming, refetch, client])

  async function refreshAfterSend() {
    if (client.getQueryData(['chat', topic]) === undefined)
      await client.cancelQueries({ queryKey: ['chat', topic], exact: true })
    await refetch()
  }

  async function regenerate(turnId: string) {
    if (retryLock.current) return
    retryLock.current = turnId
    setRetrying(turnId)
    setNote('')
    const response = await fetch(api + '/' + turnId + '/retry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }).catch(() => null)
    retryLock.current = null
    setRetrying(null)
    if (response?.status === 401) return notifyExpiredSession()
    if (!response) return setNote('重试失败，请检查连接后重试')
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
  }

  async function submitEdit(turn: typeof Turn._output) {
    if (!editingTurn || editingTurn.id !== turn.id || editBusy) return
    const trimmed = editDraft.trim()
    if (!trimmed && !turn.image && !turn.files.length && !editingTurn.header) return
    const fallbackPrompt = turn.image
      ? '请描述这张图片。'
      : turn.files.some((f) => f.mime.startsWith('video/') || f.mime.startsWith('audio/'))
        ? '请查看并说明这段媒体文件。'
        : '请阅读并总结这份文档。'
    const nextQuestion = editingTurn.header + (trimmed || fallbackPrompt)
    if (nextQuestion.length > 16000) return setNote('消息不能超过 16000 个字符')
    setEditBusy(true)
    setNote('')
    const response = await fetch(`${api}/${turn.id}/edit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: nextQuestion }),
    }).catch(() => null)
    setEditBusy(false)
    if (response?.status === 401) return notifyExpiredSession()
    if (!response) return setNote('修改失败，请检查连接后重试')
    if (!response.ok) {
      setNote(
        response.status === 422
          ? '修改失败，请检查模型配置'
          : response.status === 409
            ? '回答状态已变化，请刷新后重试'
            : '修改失败，请检查连接后重试',
      )
      if (response.status === 409) await refetch()
      return
    }
    setEditingTurn(null)
    setEditDraft('')
    await Promise.all([refetch(), agreements.refetch()])
  }

  function attach(next: DraftAttachment | null) {
    setAttachment(next)
    setId(crypto.randomUUID())
    setNote('')
    if (next) textarea.current?.focus()
  }
  const transfer = useUpload(attach, notifyExpiredSession)
  const trimmedQuestion = question.trim()
  const maxQuestionLength = 16000
  const overLimit = trimmedQuestion.length > maxQuestionLength

  const matches = useTimelineSearch(search)
  const searchHits = matches.data?.items ?? []

  const latest = data?.at(-1)
  const previousLatest = useRef<string | null>(null)
  const away = useRef(false)
  const [awayShown, setAwayShown] = useState(false)
  const [unseen, setUnseen] = useState<string[]>([])

  useLayoutEffect(() => {
    previousLatest.current = null
    away.current = false
    setAwayShown(false)
    setUnseen([])
    setEditingTurn(null)
    setEditDraft('')
  }, [topic])

  useLayoutEffect(() => {
    if (!latest || previousLatest.current === latest.id) return
    const firstLoad = previousLatest.current === null
    previousLatest.current = latest.id
    if (firstLoad && (originAvailable || destination)) return
    const el = document.getElementById(latest.id)
    if (!el || !thread.current) return
    if (latest.kind === 'task' && away.current) {
      setUnseen((ids) => (ids.includes(latest.id) ? ids : [...ids, latest.id]))
      return
    }
    thread.current.scrollTop = el.offsetTop
    setUnseen([])
  }, [latest?.id, originAvailable, destination])

  const gapSignature = visible
    .filter((v) => v.gap > 0)
    .map((v) => `${v.turn.id}:${v.index}:${v.gap}`)
    .join('|')

  useEffect(() => {
    const root = thread.current
    if (!root || !gapSignature || paging || locating || timelineError) return
    const nodes = root.querySelectorAll<HTMLElement>('.timeline-gap[data-from]')
    if (!nodes.length) return
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          const node = entry.target as HTMLElement
          const from = Number(node.dataset.from)
          const count = Number(node.dataset.count)
          const keep = node.dataset.keep || undefined
          if (Number.isInteger(from) && from >= 0 && count > 0) {
            observer.disconnect()
            reveal(from, count, keep)
            return
          }
        }
      },
      { root, rootMargin: '160px 0px 160px 0px', threshold: 0 },
    )
    nodes.forEach((node) => observer.observe(node))
    return () => observer.disconnect()
  }, [gapSignature, paging, locating, timelineError])
  function measureAway() {
    const el = thread.current
    if (!el) return
    const far = el.scrollHeight - el.scrollTop - el.clientHeight > 160
    away.current = far
    setAwayShown(far)
    if (!far) setUnseen((ids) => (ids.length ? [] : ids))
  }
  // 内容的尺寸一变就重新判断，后出现的卡片、流式写出的回答都算在内；
  // 停在底部时对话区变矮（上方出现简报、输入框长高），把底边留在原处，不算用户翻走；对话区变高时不动
  useEffect(() => {
    const el = thread.current
    if (!el) return
    let height = el.clientHeight
    const observer = new ResizeObserver(() => {
      const shrunk = height - el.clientHeight
      height = el.clientHeight
      if (shrunk > 0 && !away.current) el.scrollTo({ top: el.scrollTop + shrunk, behavior: 'instant' })
      measureAway()
    })
    observer.observe(el)
    const timeline = el.querySelector('.chat-timeline')
    if (timeline) observer.observe(timeline)
    return () => observer.disconnect()
  }, [])
  function jumpToLatest() {
    const el = thread.current
    if (!el) return
    const first = unseen[0] ? document.getElementById(unseen[0]) : null
    const behavior: ScrollBehavior = el.querySelector('.timeline-gap') ? 'instant' : 'smooth'
    el.scrollTo({ top: first ? first.offsetTop : el.scrollHeight, behavior })
    if (first) flash(first)
    setUnseen([])
  }

  const notifications = useNotifications()
  const allDelegations = agreements.data ?? []
  const liveDelegations = allDelegations.filter((d) => d.state !== 'Cancelled')
  const runningDelegations = liveDelegations.filter(
    (d) =>
      d.runState === 'running' ||
      d.runState === 'queued' ||
      d.runState === 'retry_scheduled',
  )
  const decisionDelegations = liveDelegations.filter(
    (d) => d.runState === 'waiting_for_input',
  )
  // 与回来简报数的是同一批：还没看过的站内通知
  const unread = notifications.data?.unread ?? 0

  const pulseTone =
    runningDelegations.length > 0
      ? 'running'
      : decisionDelegations.length > 0
        ? 'decision'
        : unread > 0
          ? 'delivered'
          : 'idle'
  const pulseLabel =
    runningDelegations.length > 0
      ? `${runningDelegations.length} 项委托后台执行中`
      : decisionDelegations.length > 0
        ? `${decisionDelegations.length} 项待你决定`
        : `${unread} 条新结果`
  const getToKnow = profile && (
    <GetToKnow
      memories={memories}
      profile={profile}
      reveal={!origin}
      onPropose={(request) => {
        setQuestion(request)
        setId(crypto.randomUUID())
        textarea.current?.focus()
      }}
    />
  )

  return (
    <div
      className={'chat-workspace' + (dragging ? ' dragging' : '')}
      onDragOver={(e) => {
        if (!e.dataTransfer?.types.includes('Files')) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        if (!dragging) setDragging(true)
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
        setDragging(false)
      }}
      onDrop={(e) => {
        if (!e.dataTransfer?.files?.length && !e.dataTransfer?.types.includes('Files')) return
        e.preventDefault()
        setDragging(false)
        if (sending || transfer.busy) return
        const file = [...(e.dataTransfer?.files ?? [])].find((item) => item.type.startsWith('image/')) ?? e.dataTransfer?.files[0]
        if (file) void transfer.upload(file)
      }}
    >
      <section className="chat">
        <div className="chat-utility-bar">
          <div className="chat-utility-inner">
            <div className="chat-utility-left">
              {topic !== MAIN_TOPIC_ID ? (
                <span className="topic-context-pill" title={topicTitle}>
                  <strong>{topicTitle}</strong>
                  <small>独立话题</small>
                </span>
              ) : (
                pulseTone !== 'idle' && (
                  <button
                    type="button"
                    className={'quiet activity-pulse-pill tone-' + pulseTone}
                    onClick={() => {
                      const target =
                        decisionDelegations[0] ?? runningDelegations[0]
                      if (target) {
                        const node = document.getElementById(
                          'delegation-' + target.id,
                        )
                        if (node) {
                          focusElement('delegation-' + target.id)
                          return
                        }
                      }
                      if (!target && unread > 0) {
                        focusElement('away-brief')
                        return
                      }
                      onOpenDelegations?.()
                    }}
                  >
                    <span className="pulse-dot" aria-hidden="true" />
                    <span>{pulseLabel}</span>
                  </button>
                )
              )}
              {verifiedNotice && (
                <span role="status" className="status-badge badge-ok verified-toast-pill">
                  <span>{verifiedNotice}</span>
                  {onDismissVerified && (
                    <button
                      type="button"
                      className="ghost btn-xs"
                      aria-label="关闭模型验证提示"
                      onClick={onDismissVerified}
                    >
                      ×
                    </button>
                  )}
                </span>
              )}
            </div>

            <div className="toolbar">
              <input
                ref={searchInputRef}
                type="search"
                aria-label="搜索记录"
                placeholder="搜索对话…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <label
                className={
                  'composer-pill topbar-incognito-pill' +
                  (temporary ? ' active incognito' : '')
                }
                title="无痕交流：开启期间不读取也不写入个人记忆"
              >
                <input
                  type="checkbox"
                  className="pill-checkbox-overlay"
                  aria-label="临时交流（禁止写入记忆）"
                  checked={temporary}
                  onChange={(e) => setTemporary(e.target.checked)}
                />
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" />
                  <line x1="1" y1="1" x2="23" y2="23" />
                </svg>
                <span>无痕</span>
              </label>
            </div>
          </div>

          {temporary && (
            <div className="chat-utility-inner">
              <span className="composer-notice">
                无痕模式开启中：对话仍保存在历史记录中，不会读取也不会写入个人记忆。
              </span>
            </div>
          )}

          {timelineError && <div role="alert" className="chat-utility-inner">{timelineError}</div>}
          {page?.staleEarlier && (
            <div role="alert" className="chat-utility-inner">
              <span>早期对话刷新失败，已保留上次内容</span>
              <button type="button" className="quiet btn-sm" onClick={() => void refetch()}>重新刷新对话</button>
            </div>
          )}
          {search.trim() && (
            <aside className="search-results chat-utility-inner">
              {matches.isPending ? <small>正在搜索…</small> : matches.isError ? (
                <button type="button" onClick={() => void matches.refetch()}>搜索失败，重试</button>
              ) : !matches.data.total ? (
                <small className="muted-hint">未找到匹配的对话记录</small>
              ) : (
                <>
                  <small className="muted-hint">{matches.data.total} 条匹配，最近的在前</small>
                  {matches.skip > 0 && <button type="button" onClick={matches.previous}>上一页匹配</button>}
                  {matches.skip + searchHits.length < matches.data.total && (
                    <button type="button" onClick={matches.next}>下一页匹配</button>
                  )}
                  {searchHits.map((t) => {
                    const hitTopic = topics.find((item) => item.id === t.topic)
                    return (
                      <button
                        key={t.id}
                        type="button"
                        aria-label="定位消息"
                        className="quiet search-hit-btn"
                        onClick={() => {
                          const term = search.trim()
                          setSearch('')
                          locate(t.id, term)
                        }}
                      >
                        <span className="search-hit-time">
                          {formatTime(t.created)}
                          {hitTopic ? ` · ${hitTopic.title}` : ''}
                        </span>
                        <strong>{searchSnippet(visibleQuestionText(t.question), search.trim())}</strong>
                        {t.answer && (
                          <small>{searchSnippet(t.answer, search.trim())}</small>
                        )}
                      </button>
                    )
                  })}
                </>
              )}
            </aside>
          )}
        </div>

        {topic === MAIN_TOPIC_ID && (
          <AwayBrief
            delegations={liveDelegations}
            decisions={decisionDelegations.length}
            onDecide={() => {
              const target = 'delegation-' + decisionDelegations[0]!.id
              if (document.getElementById(target)) focusElement(target)
              else onOpenDelegations?.()
            }}
          />
        )}
        <BrowserHandoffBanner />

        <div className="conversation-scroll" ref={thread} onScroll={measureAway}>
          {!modelConnected && (
            <div className="onboarding-banner">
              <div>
                <strong>当前尚未配置模型服务</strong>
                <span>连接模型后即可对话和创建委托。现在可以查看历史记录。</span>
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
                    {topic === MAIN_TOPIC_ID ? (
                      <>
                        <strong>
                          你好{profile?.nickname ? `，${profile.nickname}` : ''}
                          ，我是 {profile?.name ?? 'Aide'}
                        </strong>
                        <span>
                          可以直接问我，也可以把要定时做、慢慢做的事交给我在后台完成。
                        </span>
                      </>
                    ) : (
                      <>
                        <strong>{topicTitle}</strong>
                        <span>
                          独立话题：与主对话隔离短期上下文，同时共享你的个人记忆与资料库。
                        </span>
                      </>
                    )}
                  </div>
                </div>
                {topic === MAIN_TOPIC_ID && getToKnow}
                {topic === MAIN_TOPIC_ID && (
                  <div className="starter-cards-grid">
                    {STARTER_PROMPTS.map((item) => (
                      <button
                        key={item.title}
                        aria-label={item.title}
                        type="button"
                        className="quiet starter-scenario-card"
                        onClick={() => {
                          setQuestion(item.prompt)
                          setId(crypto.randomUUID())
                          textarea.current?.focus()
                        }}
                      >
                        <small className="scenario-tag">{item.tag}</small>
                        <strong>{item.title.slice(3)}</strong>
                        <span>{item.desc}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {page && visible.flatMap(({ turn: t, index: i, gap, topicStart }, entryIdx) => {
              const isForwardGap = entryIdx > 0 && gap > 0
              const from = isForwardGap ? i - gap : i - Math.min(gap, pageSize)
              const count = Math.min(gap, pageSize)
              const keep = isForwardGap ? visible[entryIdx - 1]!.turn.id : t.id
              return [
              gap > 0 && (
                <div
                  key={'gap-' + t.id}
                  className="timeline-gap"
                  data-from={from}
                  data-count={count}
                  data-keep={keep}
                >
                  {timelineError ? (
                    <button
                      type="button"
                      className="quiet btn-sm"
                      onClick={() => reveal(from, count, keep)}
                    >
                      重试加载对话
                    </button>
                  ) : (
                    <small>{paging ? '正在加载对话…' : `向上滚动自动加载（还有 ${gap} 轮）`}</small>
                  )}
                </div>
              ),
              <article
                key={t.id}
                id={t.id}
                tabIndex={-1}
                className={'chat-turn' + (i === page.total - 1 ? ' latest' : '')}
              >
                {topicStart && (
                  <h3 className="topic-divider">{formatDayTime(t.created)}</h3>
                )}
                <div className="turn-user-row">
                  <div className="turn-meta-row">
                    {t.sourceChannel === 'feishu' && (
                      <small className="turn-tag channel-badge channel-feishu">
                        来自飞书
                      </small>
                    )}
                    {t.sourceChannel === 'telegram' && (
                      <small className="turn-tag channel-badge channel-telegram">
                        来自 Telegram
                      </small>
                    )}
                    {agreements.data?.some(
                      (d) => d.origin === t.id && d.state === 'Active',
                    ) && <small className="turn-tag">历史消息</small>}
                    {t.memoryDisabled && (
                      <small className="turn-tag muted">临时交流</small>
                    )}
                    {t.created > 0 && (
                      <small className="turn-time">
                        {formatClock(t.created)}
                      </small>
                    )}
                  </div>
                  {t.kind === 'task' ? (
                    <small className="turn-tag">{t.question} · 后台执行</small>
                  ) : t.kind === 'chat' && editingTurn?.id === t.id ? (
                    <form
                      className="turn-edit-form"
                      onSubmit={(e) => {
                        e.preventDefault()
                        void submitEdit(t)
                      }}
                    >
                      {t.image && <TurnImage id={t.image.id} />}
                      {t.files.map((f) => (
                        <small key={f.id} className="turn-file-badge">
                          {fileBadgeKind(f.mime)} · {f.name} · {formatFileSize(f.size)}
                        </small>
                      ))}
                      {editingTurn.badge && (
                        <small className="turn-file-badge">
                          {editingTurn.badge.kind} · {editingTurn.badge.name}
                        </small>
                      )}
                      <textarea
                        aria-label="编辑提问内容"
                        value={editDraft}
                        disabled={editBusy}
                        rows={2}
                        autoFocus
                        onChange={(e) => setEditDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            e.preventDefault()
                            setEditingTurn(null)
                          } else if (
                            e.key === 'Enter' &&
                            !e.shiftKey &&
                            !e.ctrlKey &&
                            !e.metaKey &&
                            !e.altKey &&
                            !e.nativeEvent.isComposing
                          ) {
                            e.preventDefault()
                            e.currentTarget.form?.requestSubmit()
                          }
                        }}
                      />
                      <div className="controls">
                        <button
                          type="submit"
                          className="btn-sm"
                          disabled={
                            editBusy ||
                            !!writing ||
                            (!editDraft.trim() && !t.image && !t.files.length && !editingTurn.header) ||
                            editingTurn.header.length + editDraft.trim().length > 16000
                          }
                        >
                          {editBusy ? '发送中…' : '发送修改'}
                        </button>
                        <button
                          type="button"
                          className="quiet btn-sm"
                          disabled={editBusy}
                          onClick={() => setEditingTurn(null)}
                        >
                          取消
                        </button>
                      </div>
                    </form>
                  ) : (
                    <>
                      <div className="question">
                        {t.image && <TurnImage id={t.image.id} />}
                        {t.files.map((f) => (
                          <small key={f.id} className="turn-file-badge">
                            <span>
                              {fileBadgeKind(f.mime)} · {f.name} · {formatFileSize(f.size)}
                            </span>{' '}
                            <a href={`/api/private/attachments/${f.id}`} download={f.name}>
                              下载
                            </a>
                          </small>
                        ))}
                        <QuestionText text={t.question} />
                      </div>
                      {t.kind === 'chat' && t.state !== 'writing' && (
                        <div className="controls user-actions">
                          <button
                            type="button"
                            className="ghost btn-sm"
                            aria-label="编辑提问"
                            disabled={!!writing || sending || editBusy || retrying === t.id}
                            onClick={() => {
                              const parsed = splitAttachedHeader(t.question)
                              setEditingTurn({
                                id: t.id,
                                header: parsed.header,
                                badge: parsed.badge,
                              })
                              setEditDraft(parsed.body)
                            }}
                          >
                            <ActionIcon d={ICONS.edit} />
                            编辑提问
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>

                {(t.answer || t.artifacts.length > 0 || t.state === 'writing' || t.history || t.activity.length > 0) && (
                  <div className="turn-assistant-row">
                    <span className="assistant-mini-avatar" aria-hidden="true">
                      {profile?.avatar ?? '🌿'}
                    </span>
                    <div className="assistant-bubble">
                      {t.activity.length > 0 &&
                        (t.state !== 'writing' && t.activity.length > 3 ? (
                          <details className="tool-activity-summary" aria-label="工具调用摘要">
                            <summary>{activitySummary(t.activity)}</summary>
                            <ToolChips activity={t.activity} />
                          </details>
                        ) : (
                          <ToolChips activity={t.activity} />
                        ))}
                      {t.answer ? <AnswerMarkdown text={t.answer} /> : null}
                      {t.artifacts.length > 0 && (
                        <div className="turn-artifacts-list" aria-label="本轮生成产物">
                          {t.artifacts.map((ref) => {
                            const liveItem = artifactsQuery.data?.find((item) => item.id === ref.id)
                            const shownTitle = liveItem?.title ?? ref.title
                            const shownVersion = liveItem?.currentVersion ?? ref.version
                            const shownSummary = liveItem?.summary ?? ref.summary
                            return (
                              <div key={ref.id} className="turn-artifact-card">
                                <button
                                  type="button"
                                  className="quiet turn-artifact-open"
                                  aria-label={`打开产物 ${shownTitle}`}
                                  onClick={() => openArtifactDrawer(ref.id)}
                                >
                                  {ref.kind === 'image' && (
                                    <img
                                      src={`/api/private/artifacts/${ref.id}/preview?version=${shownVersion}`}
                                      alt={shownTitle}
                                      className="turn-artifact-thumb"
                                    />
                                  )}
                                  <span className="turn-artifact-body">
                                    <span className="turn-artifact-badges">
                                      <span className="status-badge badge-ok">
                                        {ARTIFACT_KIND_LABELS[ref.kind]}
                                      </span>
                                      <small className="turn-artifact-version">
                                        v{shownVersion}
                                        {shownVersion > 1 ? ' · 最新' : ''}
                                      </small>
                                    </span>
                                    <strong>{shownTitle}</strong>
                                    {shownSummary && (
                                      <span className="turn-artifact-summary">{shownSummary}</span>
                                    )}
                                  </span>
                                </button>
                                <a
                                  className="quiet btn-sm download-link-btn turn-artifact-download"
                                  href={`/api/private/artifacts/${ref.id}/download`}
                                  download
                                >
                                  下载
                                </a>
                              </div>
                            )
                          })}
                        </div>
                      )}
                      {t.state === 'writing' && (
                        <small className="writing-pill">{t.image && !t.answer ? '正在处理图片并回答…' : '正在思考与撰写…'}</small>
                      )}
                      {t.history && <HistoryAnswer result={t.history} onLocate={locate} />}
                      {t.state === 'done' &&
                        t.suggestions.map((s, index) =>
                          s.state === 'dismissed' ? null : (
                            <MemorySuggestion
                              key={index}
                              turnId={t.id}
                              index={index}
                              suggestion={s}
                              onChanged={() =>
                                client.invalidateQueries({ queryKey: ['chat'] })
                              }
                            />
                          ),
                        )}
                      {t.state === 'done' && <AnswerMemories turn={t.id} used={t.memories} all={memories ?? []} />}
                      {t.delivery && (
                        <DeliveryRating
                          turnId={t.id}
                          feedback={t.delivery.feedback}
                          onChanged={() => client.invalidateQueries({ queryKey: ['chat'] })}
                        />
                      )}
                    </div>
                  </div>
                )}

                {t.state !== 'writing' && (t.answer.trim() || t.kind === 'chat') && (
                  <div className="turn-footer-actions">
                    <div className="controls answer-actions">
                      {t.answer.trim() && <CopyAnswer text={t.answer} />}
                      {t.kind === 'chat' && (
                        <button
                          type="button"
                          className="ghost btn-sm"
                          aria-label="重新生成"
                          disabled={!!writing || sending || editBusy || retrying === t.id}
                          onClick={() => void regenerate(t.id)}
                        >
                          <ActionIcon d={ICONS.refresh} />
                          重新生成
                        </button>
                      )}
                    </div>
                  </div>
                )}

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

                {t.state === 'interrupted' && t.kind === 'task' && (
                  <div className="interrupted-bar">
                    <small>这次执行没有交付（已暂停、取消或中断）。可在「委托与产物」中查看状态。</small>
                  </div>
                )}
                {t.state === 'interrupted' && t.kind !== 'task' && (
                  <div className="interrupted-bar">
                    <small role="status">
                      {t.stopped
                        ? '已停止，以下为停止前写出的部分'
                        : t.failure
                          ? '回答未完成：' + t.failure.message
                          : '回答未完成'}
                    </small>
                    {t.failure && ['auth', 'model', 'network', 'config'].includes(t.failure.kind) && (
                      <button
                        type="button"
                        className="quiet"
                        onClick={() =>
                          window.dispatchEvent(
                            new CustomEvent('aide:view', {
                              detail: { view: '设置', target: 'settings-model' },
                            }),
                          )
                        }
                      >
                        打开设置
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={!!writing || retrying === t.id}
                      onClick={() => void regenerate(t.id)}
                    >
                      重试
                    </button>
                  </div>
                )}
              </article>,
              ]
            })}
            {topic === MAIN_TOPIC_ID && !!data?.length && getToKnow}
          </div>
          {awayShown && (
            <div className="jump-latest-dock">
              <button
                type="button"
                className={'quiet jump-latest' + (unseen.length ? '' : ' icon-only')}
                aria-label={unseen.length ? `${unseen.length} 条新消息` : '回到最新'}
                onClick={jumpToLatest}
              >
                {unseen.length > 0 && <span>{unseen.length} 条新消息</span>}
                <ActionIcon d={ICONS.down} />
              </button>
            </div>
          )}
        </div>

        <SelectionQuote
          onQuote={(text) => {
            const quoted = text.split('\n').map((line) => '> ' + line).join('\n')
            setQuestion((prev) => quoted + '\n\n' + prev)
            setId(crypto.randomUUID())
            document.getSelection()?.removeAllRanges()
            textarea.current?.focus()
          }}
        />
        <form
          className={
            'chat-composer' + (temporary ? ' composer-incognito' : '')
          }
          onSubmit={async (e) => {
            e.preventDefault()
            if (sending || transfer.busy || (!trimmedQuestion && !attachment)) return
            if (attachment?.kind === 'image' && !modelConnected) {
              return setNote('请先在设置中连接模型。')
            }
            if (overLimit)
              return setNote(`消息不能超过 ${maxQuestionLength} 个字符`)
            const defaultPrompt =
              attachment?.kind === 'image'
                ? '请描述这张图片。'
                : attachment?.kind === 'file'
                  ? attachment.mime.startsWith('video/') || attachment.mime.startsWith('audio/')
                    ? '请查看并说明这段媒体文件。'
                    : '请阅读并总结这份文档。'
                  : ''
            const finalQuestion = trimmedQuestion || defaultPrompt
            setNote('')
            setSending(true)
            const response = await fetch(api, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                id,
                ...(topic !== MAIN_TOPIC_ID ? { topic } : {}),
                question: finalQuestion,
                image:
                  attachment?.kind === 'image'
                    ? {
                        id: attachment.id,
                        mode: attachment.mode,
                        ...(modelName ? { model: modelName } : {}),
                        ...(modelBase ? { base: modelBase } : {}),
                      }
                    : undefined,
                files:
                  attachment?.kind === 'file'
                    ? [
                        {
                          id: attachment.id,
                          name: attachment.name,
                          mime: attachment.mime,
                          size: attachment.size,
                          ...(attachment.sha256 ? { sha256: attachment.sha256 } : {}),
                        },
                      ]
                    : undefined,
                memoryDisabled: temporary,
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
            setAttachment(null)
            setNote('')
            await Promise.all([
              refreshAfterSend(),
              agreements.refetch(),
              client.invalidateQueries({ queryKey: ['chat-topics'] }),
            ])
          }}
        >
          <div className="composer-scroll-area">
            {attachment && (
              <AttachedImage
                key={attachment.id}
                attachment={attachment}
                onChange={attach}
                disabled={sending || transfer.busy}
              />
            )}
            {transfer.busy && (
              <span role="status" className="composer-status">正在上传…</span>
            )}
            {transfer.error && (
              <span role="alert" className="inline-feedback error">{transfer.error}</span>
            )}
            <textarea
              ref={textarea}
              aria-label="输入消息"
              onPaste={(event) => {
                const files = [...event.clipboardData.files]
                if (!files.length) return
                const file = files.find((item) => item.type.startsWith('image/')) ?? files[0]
                if (!file) return
                event.preventDefault()
                if (sending || transfer.busy) return
                void transfer.upload(file)
              }}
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
                  if (!sending && !writing && !transfer.busy && (trimmedQuestion || attachment) && !overLimit) {
                    e.currentTarget.form?.requestSubmit()
                  }
                }
              }}
              placeholder={
                attachment?.kind === 'image'
                  ? '想了解这张图片的什么内容？'
                  : attachment?.kind === 'file'
                    ? '按 Enter 直接分析文件，或输入具体问题…'
                    : temporary
                      ? '无痕交流：不会记入个人记忆…'
                      : '发消息，或交代一件要在后台完成的事…'
              }
            />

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
          </div>

          <div className="composer-bar">
            <div className="composer-pills">
              <label
                className={
                  'composer-pill composer-upload-pill' +
                  (sending || transfer.busy ? ' is-disabled' : '')
                }
                title="添加图片、音视频、PDF、Office 文档、表格或代码文件（单件最多 256 MiB）"
              >
                <input
                  type="file"
                  hidden
                  disabled={sending || transfer.busy}
                  aria-label="添加文件"
                  accept={UPLOAD_ACCEPT}
                  onChange={(e) => {
                    const file = e.target.files?.[0]
                    e.target.value = ''
                    if (file) void transfer.upload(file)
                  }}
                />
                 <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M12 5v14M5 12h14" />
                </svg>
                <span>添加</span>
              </label>
            </div>

            <div className="composer-submit-group">
              {trimmedQuestion.length > 400 && !overLimit && (
                <small className="char-count">
                  {trimmedQuestion.length} / {maxQuestionLength}
                </small>
              )}
              {writing && (
                <button
                  type="button"
                  className="quiet"
                  disabled={stopping}
                  onClick={async () => {
                    setStopping(true)
                    try {
                      const response = await fetch(api + '/' + writing + '/stop', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: '{}',
                      }).catch(() => null)
                      if (response?.status === 401) return notifyExpiredSession()
                      if (!response?.ok && response?.status !== 409) setNote('停止失败，请检查连接后重试')
                      await refetch()
                    } finally {
                      setStopping(false)
                    }
                  }}
                >
                  {stopping ? '正在停止…' : '停止回答'}
                </button>
              )}
              <button
                type="submit"
                disabled={
                  sending ||
                  !!writing ||
                  transfer.busy ||
                  (!trimmedQuestion && !attachment) ||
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

type Activity = { label: string; status: 'running' | 'done' | 'error' }[]

/** 复制一轮回答的原文（Markdown），复制后按钮短暂显示结果。 */
/** 选中回答里的文字后，在选区上方浮出「引用这段」；点了把这段作为引文放进输入框。 */
function SelectionQuote({ onQuote }: { onQuote: (text: string) => void }) {
  const [at, setAt] = useState<{ x: number; y: number; below: boolean; text: string } | null>(null)
  useEffect(() => {
    let down = false
    let timer = 0
    const check = () => {
      const selection = document.getSelection()
      const text = selection && !selection.isCollapsed ? selection.toString().trim() : ''
      const range = text ? selection!.getRangeAt(0) : null
      const node = range?.commonAncestorContainer
      const el = node && (node instanceof Element ? node : node.parentElement)
      if (!range || !el?.closest('.chat-turn .answer-markdown')) return setAt(null)
      const rect = range.getBoundingClientRect()
      // 触屏上系统的复制菜单在选区上方，「引用」放到下方
      const below = rect.top < 56 || window.matchMedia('(pointer: coarse)').matches
      setAt({ x: rect.left + rect.width / 2, y: below ? rect.bottom : rect.top, below, text: text.slice(0, 1500) })
    }
    const later = () => {
      clearTimeout(timer)
      if (!down) timer = window.setTimeout(check, 120)
    }
    const onDown = (e: PointerEvent) => {
      if ((e.target as Element | null)?.closest?.('.selection-quote')) return
      down = true
      setAt(null)
    }
    const onUp = () => {
      down = false
      later()
    }
    document.addEventListener('selectionchange', later)
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('pointerup', onUp)
    document.addEventListener('scroll', later, true)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('selectionchange', later)
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('pointerup', onUp)
      document.removeEventListener('scroll', later, true)
    }
  }, [])
  if (!at) return null
  return (
    <button
      type="button"
      className={'selection-quote' + (at.below ? ' below' : '')}
      style={{ left: at.x, top: at.y }}
      aria-label="引用所选内容"
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => {
        onQuote(at.text)
        setAt(null)
      }}
    >
      <ActionIcon d={ICONS.quote} />
      引用这段
    </button>
  )
}

function TurnImage({ id }: { id: string }) {
  const [failed, setFailed] = useState(false)
  if (failed) return <small className="turn-image-missing">原图已删除</small>
  return (
    <img
      className="turn-image-thumb"
      src={`/api/private/attachments/${id}/thumbnail`}
      alt="对话附图"
      loading="lazy"
      onError={() => setFailed(true)}
    />
  )
}

function QuestionText({ text }: { text: string }) {
  const { badge, body } = splitAttachedHeader(text)
  const lines = body.split('\n')
  let quoted = 0
  while (quoted < lines.length && (lines[quoted]!.startsWith('> ') || lines[quoted] === '>')) quoted++
  return (
    <>
      {badge && (
        <small className="turn-file-badge">
          {badge.kind} · {badge.name}
        </small>
      )}
      {quoted > 0 ? (
        <>
          <blockquote className="question-quote">
            {lines
              .slice(0, quoted)
              .map((line) => line.slice(2))
              .join('\n')}
          </blockquote>
          {lines.slice(quoted).join('\n').trim()}
        </>
      ) : (
        body
      )}
    </>
  )
}

const ICONS = {
  copy: 'M9 9h10v11H9zM5 15V4h10',
  done: 'M5 12.5l4.5 4.5L19 7.5',
  quote: 'M4 19.5V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H8l-4 3.5ZM8.5 9h7M8.5 12h4',
  refresh: 'M20 11a8 8 0 1 0 2 5.3M20 4v7h-7',
  edit: 'M4 20h4L18.5 9.5a2.1 2.1 0 0 0-3-3L5 17v3ZM13.5 6.5l4 4',
  down: 'M12 5v14M6 13l6 6 6-6',
}

/** 回答下方操作按钮前的小图标。 */
function ActionIcon({ d }: { d: string }) {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
    </svg>
  )
}

function CopyAnswer({ text }: { text: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle')
  useEffect(() => {
    if (state === 'idle') return
    const timer = setTimeout(() => setState('idle'), 2000)
    return () => clearTimeout(timer)
  }, [state])
  return (
    <button
      type="button"
      className="ghost btn-sm"
      aria-label="复制回答"
      onClick={() =>
        navigator.clipboard
          ?.writeText(text)
          .then(() => setState('copied'), () => setState('failed')) ?? setState('failed')
      }
    >
      <ActionIcon d={state === 'copied' ? ICONS.done : ICONS.copy} />
      {state === 'copied' ? '已复制' : state === 'failed' ? '复制失败' : '复制'}
    </button>
  )
}

function ToolChips({ activity }: { activity: Activity }) {
  return (
    <ul className="tool-activity" aria-label="工具调用">
      {activity.map((item, index) => (
        <li key={index} className={'tool-chip ' + item.status}>
          {item.status === 'running' ? '⏳ ' : item.status === 'error' ? '⚠️ ' : '✓ '}
          {item.label}
        </li>
      ))}
    </ul>
  )
}

/** 一轮工具调用的一行摘要，例如“用了 13 次工具：读取网页 11 次、需要提醒 1 次（4 次失败）”。 */
function activitySummary(activity: Activity) {
  const counts = new Map<string, number>()
  for (const item of activity) {
    const kind = item.label.split('：')[0]!
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
  }
  const kinds = [...counts].sort((a, b) => b[1] - a[1])
  const failed = activity.filter((item) => item.status === 'error').length
  return (
    `用了 ${activity.length} 次工具：` +
    kinds
      .slice(0, 3)
      .map(([kind, n]) => `${kind} ${n} 次`)
      .join('、') +
    (kinds.length > 3 ? ' 等' : '') +
    (failed ? `（${failed} 次失败）` : '')
  )
}

/** 模型建议记住的长期事实：用户点记住才写入个人记忆。 */
function MemorySuggestion({
  turnId,
  index,
  suggestion,
  onChanged,
}: {
  turnId: string
  index: number
  suggestion: { text: string; state: 'pending' | 'saved' | 'dismissed' }
  onChanged: () => Promise<unknown>
}) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(suggestion.text)
  async function act(action: 'save' | 'dismiss') {
    setBusy(true)
    const edited = editing && draft.trim() && draft.trim() !== suggestion.text ? draft.trim() : undefined
    const response = await fetch(
      `/api/private/chat/${turnId}/suggestions/${index}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(edited ? { action, text: edited } : { action }),
      },
    ).catch(() => null)
    setBusy(false)
    if (response?.status === 401) return notifyExpiredSession()
    if (!response?.ok) {
      const body = await response?.json().catch(() => null)
      return setError(body?.reason ? '没有记住：' + body.reason : '操作失败，请重试')
    }
    setError('')
    await onChanged()
  }
  if (suggestion.state === 'saved')
    return (
      <aside className="clarify-box" aria-label="建议记住">
        <small>已记住：{suggestion.text.replace(/[。.]$/, '')}。可在「资料与记忆」查看或修改。</small>
      </aside>
    )
  return (
    <aside className="clarify-box" aria-label="建议记住">
      <small>要把这条记为长期记忆吗？以后的对话和委托都会参考它。</small>
      {editing ? (
        <input
          aria-label="要记住的内容"
          value={draft}
          maxLength={2000}
          onChange={(e) => setDraft(e.target.value)}
        />
      ) : (
        <strong>{suggestion.text}</strong>
      )}
      <div className="controls">
        <button type="button" className="btn-sm" disabled={busy || (editing && !draft.trim())} onClick={() => void act('save')}>
          记住
        </button>
        {!editing && (
          <button type="button" className="quiet btn-sm" disabled={busy} onClick={() => setEditing(true)}>
            改一下
          </button>
        )}
        <button type="button" className="quiet btn-sm" disabled={busy} onClick={() => void act('dismiss')}>
          不用
        </button>
      </div>
      {error && <small role="alert">{error}</small>}
    </aside>
  )
}

const ratingLabels: Record<typeof FeedbackRating._output, string> = { useful: '有用', not_useful: '没用' }

/** 后台交付下方的评价：有用或没用，可补一句说明，下一次执行会参考；再点一次已选的评价即清除。 */
function DeliveryRating({
  turnId,
  feedback,
  onChanged,
}: {
  turnId: string
  feedback: typeof DeliveryFeedback._output | null
  onChanged: () => Promise<unknown>
}) {
  const [draft, setDraft] = useState(feedback?.note ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const status = useRef<HTMLElement>(null)
  const reveal = useRef(false)
  useEffect(() => setDraft(feedback?.note ?? ''), [feedback?.note])
  // 对话区较矮时，点了评价或保存说明后把“下次执行会参考”这一行滚进可见范围
  useEffect(() => {
    if (!reveal.current) return
    reveal.current = false
    status.current?.scrollIntoView({ block: 'nearest' })
  }, [feedback?.rating, feedback?.note])
  async function save(next: typeof DeliveryFeedback._output | null) {
    setBusy(true)
    const response = await fetch(`${api}/${turnId}/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(next ?? { rating: null }),
    }).catch(() => null)
    setBusy(false)
    if (response?.status === 401) return notifyExpiredSession()
    if (!response?.ok) return setError('没有保存，请重试')
    setError('')
    reveal.current = true
    await onChanged()
  }
  return (
    <div className="delivery-rating" role="group" aria-label="评价这次交付">
      <div className="controls">
        <small>这次交付</small>
        {(['useful', 'not_useful'] as const).map((rating) => (
          <button
            key={rating}
            type="button"
            className="quiet btn-sm"
            aria-pressed={feedback?.rating === rating}
            disabled={busy}
            onClick={() => void save(feedback?.rating === rating ? null : { rating, note: feedback?.note ?? '' })}
          >
            {ratingLabels[rating]}
          </button>
        ))}
      </div>
      {feedback && (
        <>
          <div className="delivery-rating-note">
            <input
              aria-label="补一句说明"
              placeholder="例如：太长了，只要三条；多看开源模型"
              value={draft}
              maxLength={200}
              onChange={(e) => setDraft(e.target.value)}
            />
            <button
              type="button"
              className="quiet btn-sm"
              disabled={busy || draft.trim() === feedback.note}
              onClick={() => void save({ rating: feedback.rating, note: draft.trim() })}
            >
              保存说明
            </button>
          </div>
          <small role="status" ref={status}>
            下次执行会参考：{ratingLabels[feedback.rating]}
            {feedback.note && ' · ' + feedback.note}
          </small>
        </>
      )}
      {error && <small role="alert">{error}</small>}
    </div>
  )
}

/** 这一轮回答里的记忆：依据了哪些、新记住了哪些、忘掉了哪些，都按记忆现在的状态显示；彻底删除的不列出。 */
function AnswerMemories({ turn, used, all }: { turn: string; used: string[]; all: MemoryItem[] }) {
  const client = useQueryClient()
  const usedItems = used.flatMap((id) => all.find((m) => m.id === id) ?? [])
  const created = all.filter((m) => m.sourceTurn === turn)
  const forgotten = all.filter((m) => m.forgottenTurn === turn)
  if (!usedItems.length && !created.length && !forgotten.length) return null
  const refresh = () => client.invalidateQueries({ queryKey: ['memories-all'] })
  const counts = [
    usedItems.length ? `用到 ${usedItems.length}` : '',
    created.length ? `新增 ${created.length}` : '',
    forgotten.length ? `删除 ${forgotten.length}` : '',
  ].filter(Boolean)
  return (
    <details className="used-memories" aria-label="这一轮的记忆">
      <summary>记忆：{counts.join(' · ')}</summary>
      {usedItems.length > 0 && (
        <section aria-label="用到">
          <h4>用到</h4>
          <ul>
            {usedItems.map((item) => (
              <UsedMemory key={item.id} item={item} next={all.find((m) => m.supersedes === item.id)} onChanged={refresh} />
            ))}
          </ul>
        </section>
      )}
      {created.length > 0 && (
        <section aria-label="新增">
          <h4>新增</h4>
          <ul>
            {created.map((item) => (
              <ChangedMemory key={item.id} kind="created" item={item} all={all} onChanged={refresh} />
            ))}
          </ul>
        </section>
      )}
      {forgotten.length > 0 && (
        <section aria-label="删除">
          <h4>删除</h4>
          <ul>
            {forgotten.map((item) => (
              <ChangedMemory key={item.id} kind="forgotten" item={item} all={all} onChanged={refresh} />
            ))}
          </ul>
        </section>
      )}
    </details>
  )
}

/** 这一轮新记住或忘掉的一条：新记住的可以撤销（是更正时撤销即恢复原来那条），忘掉的可以恢复。 */
function ChangedMemory({
  kind,
  item,
  all,
  onChanged,
}: {
  kind: 'created' | 'forgotten'
  item: MemoryItem
  all: MemoryItem[]
  onChanged: () => Promise<unknown>
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const previous = item.supersedes ? all.find((m) => m.id === item.supersedes) : undefined
  async function post(id: string, action: 'forget' | 'restore') {
    setBusy(true)
    const response = await fetch(`/api/private/memories/${id}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }).catch(() => null)
    setBusy(false)
    if (response?.status === 401) return notifyExpiredSession()
    if (!response?.ok) return setError('没有改成，请刷新后重试')
    setError('')
    await onChanged()
  }
  const action =
    item.status === 'forgotten' && !pastDeadline(item)
      ? { label: '恢复', run: () => post(item.id, 'restore') }
      : kind === 'created' && item.status === 'active'
        ? { label: '撤销', run: () => (previous ? post(previous.id, 'restore') : post(item.id, 'forget')) }
        : null
  const state = (() => {
    if (item.status === 'expired') return '已过期'
    if (item.status === 'superseded') return '之后又更正过'
    if (item.status === 'forgotten') {
      if (kind === 'created') return '已撤销'
      return pastDeadline(item) ? '已归档，已过期' : '已归档，可以恢复'
    }
    if (kind === 'forgotten') return '已恢复'
    return previous ? `更正了「${previous.text}」` : ''
  })()
  return (
    <li>
      <span>{item.text}</span>
      <small className="meta-line">
        {scopeLabel(item.scope)}
        {state && ' · ' + state}
      </small>
      {action && (
        <div className="controls">
          <button type="button" className="quiet btn-sm" disabled={busy} onClick={() => void action.run()}>
            {action.label}
          </button>
        </div>
      )}
      {error && <small role="alert">{error}</small>}
    </li>
  )
}

function UsedMemory({
  item,
  next,
  onChanged,
}: {
  item: MemoryItem
  next: MemoryItem | undefined
  onChanged: () => Promise<unknown>
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(item.text)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function act(action: 'supersede' | 'forget' | 'restore') {
    setBusy(true)
    const response = await fetch(`/api/private/memories/${item.id}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(action === 'supersede' ? { text: draft.trim(), quote: draft.trim() } : {}),
    }).catch(() => null)
    setBusy(false)
    if (response?.status === 401) return notifyExpiredSession()
    if (!response?.ok) return setError('没有改成，请刷新后重试')
    setError('')
    setEditing(false)
    await onChanged()
  }
  const state =
    item.status === 'expired'
      ? ' · 已过期'
      : item.status === 'forgotten'
        ? ' · 已忘掉'
        : item.status === 'superseded'
          ? next ? ` · 已更正为「${next.text}」` : ' · 已更正'
          : ''
  return (
    <li>
      <span>{item.text}</span>
      <small className="meta-line">
        {scopeLabel(item.scope)} · 记于{' '}
        {new Date(item.validFrom).toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })}
        {state}
      </small>
      {item.status === 'forgotten' && !pastDeadline(item) && (
        <div className="controls">
          <button type="button" className="quiet btn-sm" disabled={busy} onClick={() => void act('restore')}>
            恢复
          </button>
        </div>
      )}
      {item.status === 'active' &&
        (editing ? (
          <form
            className="compact-form"
            onSubmit={(e) => {
              e.preventDefault()
              void act('supersede')
            }}
          >
            <label>
              更正后的内容
              <textarea value={draft} maxLength={2000} rows={2} onChange={(e) => setDraft(e.target.value)} />
            </label>
            <div className="controls">
              <button type="submit" className="btn-sm" disabled={busy || !draft.trim() || draft.trim() === item.text}>
                保存更正
              </button>
              <button type="button" className="quiet btn-sm" disabled={busy} onClick={() => setEditing(false)}>
                取消更正
              </button>
            </div>
          </form>
        ) : (
          <div className="controls">
            <button type="button" className="quiet btn-sm" disabled={busy} onClick={() => setEditing(true)}>
              更正
            </button>
            <button type="button" className="quiet btn-sm" disabled={busy} onClick={() => void act('forget')}>
              忘掉
            </button>
          </div>
        ))}
      {error && <small role="alert">{error}</small>}
    </li>
  )
}

function HistoryAnswer({
  result,
  onLocate,
}: {
  result: typeof HistoryResult._output
  onLocate: (id: string) => void
}) {
  if (!result.evidence.length && !result.gap) return null
  return (
    <section className="history-answer" aria-label="历史回答">
      {result.gap && (result.status === 'related' ? (
        <small className="muted-hint">{result.gap}</small>
      ) : (
        <div role="alert" className="inline-feedback warn">
          {result.gap}
        </div>
      ))}
      {result.evidence.map((item) => (
        <div
          key={item.id}
          className="history-evidence"
          role="group"
          aria-label={'历史证据 ' + item.label}
        >
          <div className="evidence-header">
            <small>
              {evidenceLabels[item.kind] ?? item.kind} ·{' '}
              {item.at ? formatTime(item.at) : '时间未知'}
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
                onClick={() => onLocate(item.objectId)}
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
