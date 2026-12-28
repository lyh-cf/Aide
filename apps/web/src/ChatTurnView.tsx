import { DeferredCallCard } from './DeferredCallCard.js'
import React, { useState, useEffect, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { DeliveryFeedback, FeedbackRating, Turn, Profile } from '@aide/contracts'
import { AgreementSummary } from './AgreementSummary.js'
import type { useDelegations } from './useDelegations.js'
import { ARTIFACT_KIND_LABELS, openArtifactDrawer, type useArtifacts } from './ArtifactDrawer.js'
import { formatClock } from './time.js'
import { formatFileSize } from './AttachedImage.js'
import { AnswerMemories } from './TurnMemories.js'
import { BrowserCards } from './BrowserCard.js'
import { ClarificationCard, CognitiveTrajectory } from './CognitiveFlowView.js'
import type { MemoryItem } from './Memories.js'
import { ActionIcon, ICONS } from './ChatIcons.js'
import { api, notifyExpiredSession } from './chatApi.js'
import Markdown, { type Options as MarkdownOptions } from 'react-markdown'
import gfm from 'remark-gfm'
function fileBadgeKind(mime: string): string {
  if (mime.startsWith('video/')) return '视频'
  if (mime.startsWith('audio/')) return '音频'
  return '文档'
}

/** 一轮回答的 Markdown；只在正文变化时重新解析，输入框每打一个字整页重绘时不再逐轮解析。 */
const TurnMarkdown = React.memo(function TurnMarkdown({ text, preview }: {
  text: string
  preview?: 'standalone' | 'trajectory'
}) {
  const options: MarkdownOptions['remarkRehypeOptions'] = {
    handlers: {
      root(state, node) {
        const children = state.wrap(state.all(node))
        const classes = ['turn-markdown']
        if (preview) classes.push('provisional-draft')
        // 用渲染结果区分 Markdown 与纯文本分段，流式更新只解析一次。
        const formatted = preview === 'standalone' && children.some(block =>
          block.type === 'element' && (block.tagName !== 'p' || block.children.some(child => child.type === 'element')),
        )
        if (!preview || formatted) classes.push('answer-markdown')
        return { type: 'element', tagName: 'div', properties: { className: classes }, children }
      },
    },
  }
  return <Markdown skipHtml remarkPlugins={[gfm]} remarkRehypeOptions={options}>{text}</Markdown>
})

export function useTurnActions(
  refetch: () => Promise<unknown>,
  agreements: ReturnType<typeof useDelegations>,
  setNote: (msg: string) => void,
) {
  const [retrying, setRetrying] = useState<string | null>(null)
  const [editingTurn, setEditingTurn] = useState<{
    id: string
  } | null>(null)
  const [editDraft, setEditDraft] = useState('')
  const [editBusy, setEditBusy] = useState(false)
  const retryLock = useRef<string | null>(null)
  async function requestTurnAction(turnId: string, action: 'retry' | 'stop') {
    if (retryLock.current) return
    retryLock.current = turnId
    setRetrying(turnId)
    setNote('')
    const response = await fetch(api + '/' + turnId + '/' + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }).catch(() => null)
    retryLock.current = null
    setRetrying(null)
    if (response?.status === 401) return notifyExpiredSession()
    if (action === 'stop') {
      if (!response?.ok && response?.status !== 409) setNote('停止恢复失败，请检查连接后重试')
      await refetch()
      return
    }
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
    if (!trimmed && !turn.image && !turn.files.length) return
    const fallbackPrompt = turn.image
      ? '请描述这张图片。'
      : turn.files.some((f) => f.mime.startsWith('video/') || f.mime.startsWith('audio/'))
        ? '请查看并说明这段媒体文件。'
        : '请阅读并总结这份文档。'
    const nextQuestion = trimmed || fallbackPrompt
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

  return {
    retrying, editingTurn, setEditingTurn, editDraft, setEditDraft, editBusy, submitEdit,
    regenerate: (id: string) => requestTurnAction(id, 'retry'),
    stopRecovery: (id: string) => requestTurnAction(id, 'stop'),
  }
}

export function ChatTurnView({
  turn: t,
  memoryDisabled,
  actions,
  writing,
  sending,
  profile,
  agreements,
  memories,
  artifactsQuery,
  onSubmitted,
  setNote,
}: {
  turn: typeof Turn._output
  memoryDisabled: boolean
  actions: ReturnType<typeof useTurnActions>
  writing?: string
  sending: boolean
  profile?: typeof Profile._output
  agreements: ReturnType<typeof useDelegations>
  memories?: MemoryItem[]
  artifactsQuery: ReturnType<typeof useArtifacts>
  onSubmitted: () => Promise<unknown>
  setNote: (message: string) => void
}) {
  const { retrying, editingTurn, setEditingTurn, editDraft, setEditDraft, editBusy, regenerate, submitEdit } = actions
  const client = useQueryClient()
  const live = t.state === 'writing' && !t.answer ? t.draft : null
  const hasTrajectory = t.progress.length > 0 || t.activity.length > 0 || !!live?.thinking || live?.phase === 'tool'
  const prose = t.answer || (live?.phase === 'final' ? live.text : t.state === 'interrupted' ? t.partial : '')
  const preview = live?.phase === 'undecided' && live.text && (
    <TurnMarkdown text={live.text} preview={hasTrajectory ? 'trajectory' : 'standalone'} />
  )
  const trajectory = <>
    {hasTrajectory && <CognitiveTrajectory key={t.generation} turn={t}>{preview}</CognitiveTrajectory>}
    {t.activity.length > 0 && <BrowserCards turn={t} />}
  </>
  return (
    <>
      <div className="turn-user-row">
        <div className="turn-meta-row">
          {t.sourceChannel === 'feishu' && <small className="turn-tag channel-badge channel-feishu">来自飞书</small>}
          {t.sourceChannel === 'telegram' && (
            <small className="turn-tag channel-badge channel-telegram">来自 Telegram</small>
          )}
          {agreements.data?.some((d) => d.origin === t.id && d.state === 'Active') && (
            <small className="turn-tag">历史消息</small>
          )}
          {t.memoryDisabled && <small className="turn-tag muted">临时交流</small>}
          {t.created > 0 && <small className="turn-time">{formatClock(t.created)}</small>}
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
                  (!editDraft.trim() && !t.image && !t.files.length) ||
                  editDraft.trim().length > 16000
                }
              >
                {editBusy ? '发送中…' : '发送修改'}
              </button>
              <button type="button" className="quiet btn-sm" disabled={editBusy} onClick={() => setEditingTurn(null)}>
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
            {t.kind === 'chat' && t.state !== 'writing' && !t.pendingRecovery && (
              <div className="controls user-actions">
                <button
                  type="button"
                  className="ghost btn-sm"
                  aria-label="编辑提问"
                  disabled={!!writing || sending || editBusy || retrying === t.id}
                  onClick={() => {
                    setEditingTurn({ id: t.id })
                    setEditDraft(t.question)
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

      {(prose || t.artifacts.length > 0 || t.state === 'writing' || hasTrajectory || t.deferred || t.clarification || t.partial) && (
        <div className="turn-assistant-row">
          <span className="assistant-mini-avatar" aria-hidden="true">
            {profile?.avatar ?? '🌿'}
          </span>
          <div className="assistant-bubble">
            {t.kind !== 'task' && trajectory}
            {prose ? <TurnMarkdown text={prose} /> : !hasTrajectory && preview}
            {t.deferred && <DeferredCallCard key={t.deferred.id} card={t.deferred}
              activity={t.activity.findLast(a=>a.browser?.sessionId===t.deferred?.uiPayload.sessionId)?.browser} refresh={onSubmitted} />}
            {t.clarification && (
              <ClarificationCard key={t.clarification.id} turn={t} memoryDisabled={memoryDisabled}
                writing={writing} onSubmitted={onSubmitted} setNote={setNote} />
            )}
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
                            <span className="status-badge badge-ok">{ARTIFACT_KIND_LABELS[ref.kind]}</span>
                            <small className="turn-artifact-version">
                              v{shownVersion}
                              {shownVersion > 1 ? ' · 最新' : ''}
                            </small>
                          </span>
                          <strong>{shownTitle}</strong>
                          {shownSummary && <span className="turn-artifact-summary">{shownSummary}</span>}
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
            {t.kind === 'task' && trajectory}
            {t.state === 'writing' && (
              <small className="writing-pill">{t.image && !prose && !preview ? '正在处理图片并回答…' : '正在思考与撰写…'}</small>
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

      {t.state !== 'writing' && !t.pendingRecovery && (t.answer.trim() || t.kind === 'chat') && (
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

      {agreements.data
        ?.filter((d) => d.origin === t.id)
        .map((d) => (
          <AgreementSummary key={d.id} item={d} />
        ))}

      {t.state === 'interrupted' && t.kind === 'task' && (
        <div className="interrupted-bar">
          <small>这次执行没有交付（已暂停、取消或中断）。可在「委托与产物」中查看状态。</small>
        </div>
      )}
      {t.pendingRecovery && (
        <div className="interrupted-bar">
          <small role="status">这条消息正在等待恢复。停止恢复后可继续处理后续提问。</small>
          <button type="button" disabled={!!retrying} onClick={() => void actions.stopRecovery(t.id)}>
            停止恢复
          </button>
        </div>
      )}
      {t.state === 'interrupted' && t.kind !== 'task' && !t.pendingRecovery && (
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
          <button type="button" disabled={!!writing || retrying === t.id} onClick={() => void regenerate(t.id)}>
            重试
          </button>
        </div>
      )}
    </>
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
  const body = text
  const lines = body.split('\n')
  let quoted = 0
  while (quoted < lines.length && (lines[quoted]!.startsWith('> ') || lines[quoted] === '>')) quoted++
  return (
    <>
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
        navigator.clipboard?.writeText(text).then(
          () => setState('copied'),
          () => setState('failed'),
        ) ?? setState('failed')
      }
    >
      <ActionIcon d={state === 'copied' ? ICONS.done : ICONS.copy} />
      {state === 'copied' ? '已复制' : state === 'failed' ? '复制失败' : '复制'}
    </button>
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
