import './daily-ux.css'
import { useDelegations } from './useDelegations.js'
import { useArtifacts } from './ArtifactDrawer.js'
import { ChatTurnView, useTurnActions } from './ChatTurnView.js'
import { ChatComposer, useComposerUpload, type useDraft } from './ChatComposer.js'
import { ActionIcon, ICONS } from './ChatIcons.js'
import { api } from './chatApi.js'
import { useAllMemories } from './Memories.js'
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { MAIN_TOPIC_ID, Profile, timelinePageSize as pageSize, Turn } from '@aide/contracts'
import { formatDayTime } from './time.js'
import { flash } from './locate.js'
import { useTimeline } from './useTimeline.js'
import { GetToKnow } from './GetToKnow.js'
import type { Activity } from './agreementStatus.js'
import { AwayBrief } from './AwayBrief.js'
import { BrowserHandoffBanner } from './BrowserProfiles.js'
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

export function Chat({
  topic = MAIN_TOPIC_ID,
  activity,
  onSelectTopic,
  origin,
  onOriginConsumed,
  profile,
  modelConnected = true,
  modelName,
  modelBase,
  onOpenSettings,
  draft,
}: {
  topic?: number
  activity: Activity
  onSelectTopic?: (topic: number) => void
  origin: { id: string; term?: string } | null
  onOriginConsumed: () => void
  profile?: typeof Profile._output
  modelConnected?: boolean
  modelName?: string
  modelBase?: string
  onOpenSettings?: (target?: string) => void
  draft: ReturnType<typeof useDraft>
}) {
  const { setQuestion, setId, sending } = draft
  const agreements = useDelegations()
  const artifactsQuery = useArtifacts()
  const memories = useAllMemories()
  const [note, setNote] = useState('')
  const textarea = useRef<HTMLTextAreaElement>(null)

  const { data: page, paging, refetch, load, update, error: timelineError } = useTimeline(topic, onSelectTopic)

  const actions = useTurnActions(refetch, agreements, setNote)
  const upload = useComposerUpload(draft, textarea, setNote)
  const data = useMemo(() => page?.entries.map((entry) => entry.turn), [page])

  const thread = useRef<HTMLDivElement>(null)
  const anchor = useRef<{ element: HTMLElement; top: number } | null>(null)
  const [destination, setDestination] = useState<{ id: string; term?: string } | null>(null)
  const visible = useMemo(
    () =>
      page?.entries.map((entry, i, entries) => ({
        ...entry,
        gap: entry.index - (entries[i - 1]?.index ?? -1) - 1,
      })) ?? [],
    [page],
  )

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

  const locating = Boolean(destination || origin)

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
    if (origin && originAvailable) {
      locate(origin.id, origin.term)
      onOriginConsumed()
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
    .map((t) => `${t.id}:${t.generation}`)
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

  useEffect(() => {
    if (!streaming) return
    const sources = streaming.split(',').map((key) => {
      const [id, generation] = key.split(':')
      const events = new EventSource(api + '/' + id + '/events')
      events.onmessage = (event) => {
        const turn = Turn.parse(JSON.parse(event.data))
        if (turn.generation < Number(generation)) return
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
    await Promise.all([refetch(), agreements.refetch()])
  }

  const latest = data?.at(-1)
  const previousLatest = useRef<string | null>(null)
  const away = useRef(false)
  const lastViewportHeight = useRef(0)
  const [awayShown, setAwayShown] = useState(false)
  const [unseen, setUnseen] = useState<string[]>([])

  useLayoutEffect(() => {
    previousLatest.current = null
    away.current = false
    setAwayShown(false)
    setUnseen([])
    actions.setEditingTurn(null)
    actions.setEditDraft('')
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
    thread.current.scrollTop = el.offsetTop - parseFloat(getComputedStyle(thread.current).scrollPaddingTop)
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
    // 滚动事件可能先于 ResizeObserver 到达，两边共用同一次高度变更。
    const shrunk = lastViewportHeight.current - el.clientHeight
    lastViewportHeight.current = el.clientHeight
    if (shrunk > 0 && !away.current) el.scrollTo({ top: el.scrollTop + shrunk, behavior: 'instant' })
    const scrolled = String(el.scrollTop > 8)
    if (el.dataset.scrolled !== scrolled) el.dataset.scrolled = scrolled
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    const atBottom = distance <= 4
    const far = !atBottom && distance > 160
    away.current = far
    setAwayShown(far)
    if (!far) setUnseen((ids) => (ids.length ? [] : ids))
  }
  // 内容的尺寸一变就重新判断，后出现的卡片、流式写出的回答都算在内；
  // 停在底部时对话区变矮（上方出现简报、输入框长高），把底边留在原处，不算用户翻走；对话区变高时不动
  useEffect(() => {
    const el = thread.current
    if (!el) return
    lastViewportHeight.current = el.clientHeight
    const observer = new ResizeObserver(measureAway)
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
    const top = first ? first.offsetTop - parseFloat(getComputedStyle(el).scrollPaddingTop) : el.scrollHeight
    el.scrollTo({ top, behavior })
    if (first) flash(first)
    setUnseen([])
  }

  const getToKnow = profile && (
    <GetToKnow
      memories={memories}
      profile={profile}
      deferInvite={data?.some(t => t.clarification?.status === 'pending')}
      reveal={!locating}
      onPropose={(request) => {
        setQuestion(request)
        setId(crypto.randomUUID())
        textarea.current?.focus()
      }}
    />
  )

  return (
    <div
      className={'chat-workspace' + (upload.dragging ? ' dragging' : '')}

      {...upload.dropZone}
    >
      <section className="chat">
        {timelineError && <div role="alert" className="timeline-notice">{timelineError}</div>}
        {page?.staleEarlier && (
          <div role="alert" className="timeline-notice">
            <span>早期对话刷新失败，已保留上次内容</span>
            <button type="button" className="quiet btn-sm" onClick={() => void refetch()}>
              重新刷新对话
            </button>
          </div>
        )}
        {topic === MAIN_TOPIC_ID && <AwayBrief {...activity} />}
        <BrowserHandoffBanner />

        <div className="conversation-scroll" ref={thread} onScroll={measureAway}>
          {!modelConnected && (
            <div className="onboarding-banner">
              <div>
                <strong>当前尚未配置模型服务</strong>
                <span>连接模型后即可对话和创建委托。现在可以查看历史记录。</span>
              </div>
              {onOpenSettings && (
                <button type="button" className="quiet" onClick={() => onOpenSettings('settings-model')}>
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
                        <span>可以直接问我，也可以把要定时做、慢慢做的事交给我在后台完成。</span>
                      </>
                    ) : (
                      <>
                        <strong>从一个问题或一份文件开始</strong>
                        <span>这里的对话单独保留。你仍可以查阅资料库和个人记忆。</span>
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

            {page &&
              visible.flatMap(({ turn: t, index: i, gap, topicStart }, entryIdx) => {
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
                        <button type="button" className="quiet btn-sm" onClick={() => reveal(from, count, keep)}>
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
                    {topicStart && <h3 className="topic-divider">{formatDayTime(t.created)}</h3>}

                    <ChatTurnView
                      turn={t}
                      memoryDisabled={draft.memoryDisabled}
                      onSubmitted={refreshAfterSend}
                      setNote={setNote}
                      actions={actions}
                      writing={writing}
                      sending={sending}
                      profile={profile}
                      agreements={agreements}
                      artifactsQuery={artifactsQuery}
                      memories={memories}
                    />
                  </article>,
                ]
              })}
            {topic === MAIN_TOPIC_ID && !!data?.length && getToKnow}
          </div>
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

        <SelectionQuote
          onQuote={(text) => {
            const quoted = text
              .split('\n')
              .map((line) => '> ' + line)
              .join('\n')
            setQuestion((prev) => quoted + '\n\n' + prev)
            setId(crypto.randomUUID())
            document.getSelection()?.removeAllRanges()
            textarea.current?.focus()
          }}
        />

        <ChatComposer
          draft={draft}
          modelConnected={modelConnected}
          modelBase={modelBase}
          modelName={modelName}
          topic={topic}
          writing={writing}
          note={note}
          setNote={setNote}
          upload={upload}
          textarea={textarea}
          refetch={refetch}
          refreshAfterSend={refreshAfterSend}
        />
      </section>
    </div>
  )
}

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
      if (!range || !el?.closest('.chat-turn .answer-markdown:not(.provisional-draft)')) return setAt(null)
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
