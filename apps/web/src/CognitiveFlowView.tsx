import { useRef, useState, type ReactNode } from 'react'
import type { ClarificationAnswerItem, ClarificationQuestion, TrajectoryStep, Turn } from '@aide/contracts'
import { api, notifyExpiredSession } from './chatApi.js'

type ChatTurn = typeof Turn._output
type Activity = ChatTurn['activity']

const marker = { running: '⏳', error: '⚠️', done: '✓' }

function ToolChips({ activity }: { activity: Activity }) {
  return (
    <ul className="tool-activity" aria-label="工具调用">
      {activity.map((item, index) => (
        <li key={index} className={'tool-chip ' + item.status}>
          {marker[item.status]} {item.label}
        </li>
      ))}
    </ul>
  )
}

function activitySummary(activity: Activity) {
  const counts = new Map<string, number>()
  for (const item of activity) {
    const kind = item.label.split('：')[0]!
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
  }
  const kinds = [...counts].sort((a, b) => b[1] - a[1])
  const failed = activity.filter(item => item.status === 'error').length
  return (
    `用了 ${activity.length} 次工具：` +
    kinds.slice(0, 3).map(([kind, n]) => `${kind} ${n} 次`).join('、') +
    (kinds.length > 3 ? ' 等' : '') +
    (failed ? `（${failed} 次失败）` : '')
  )
}

function duration(ms: number) {
  return ms < 1000 ? `${ms} 毫秒` : `${(ms / 1000).toFixed(1)} 秒`
}

export function CognitiveTrajectory({ turn: t, children }: { turn: ChatTurn; children: ReactNode }) {
  const [userToggled, setUserToggled] = useState<boolean>()
  const live = t.state === 'writing' ? t.draft : null
  const running = t.state === 'writing' && !t.answer && live?.phase !== 'final'
  const isOpen = userToggled ?? running
  const steps: TrajectoryStep[] = [...t.progress]
  if (live && (live.thinking || (live.phase === 'tool' && live.text)) && steps.at(-1)?.round !== live.round) {
    steps.push({
      round: live.round,
      narration: live.phase === 'tool' ? live.text : '',
      thinking: live.thinking,
      thinkingMs: live.thinkingMs,
      toolCalls: [],
    })
  }
  const last = steps.at(-1)
  const active = t.activity.findLast(item => item.status === 'running')
  const intent = last?.narration.trim() || active?.label
  const ms = steps.reduce((sum, step) => sum + step.thinkingMs, 0)
  const single = !isOpen && t.activity.length === 1 ? t.activity[0] : undefined
  const summary = running
    ? intent || '正在思考与核实…'
    : [
        `${steps.length || t.activity.length} 步`,
        ms ? `思考 ${duration(ms)}` : '',
        single ? `${marker[single.status]} ${single.label}` : t.activity.length ? activitySummary(t.activity) : '',
      ].filter(Boolean).join(' · ')

  return (
    <details
      className="cognitive-trajectory"
      aria-label="思考与执行轨迹"
      open={isOpen}
      onToggle={event => {
        const next = event.currentTarget.open
        if (next !== isOpen) setUserToggled(next)
      }}
    >
      <summary>
        <span className="trajectory-caption">思考与执行轨迹</span>
        <span className="trajectory-summary" title={summary}>· {summary}</span>
      </summary>
      {isOpen && (steps.length ? (
        <ol className="trajectory-steps">
          {steps.map(step => (
            <li key={step.round} className="trajectory-step">
              {step.narration && <div className="trajectory-intent">{step.narration}</div>}
              {step.thinking && (
                <div className="trajectory-thinking">
                  <strong>思考过程</strong>
                  {step.thinkingMs > 0 && <small>{duration(step.thinkingMs)}</small>}
                  <div>{step.thinking}</div>
                </div>
              )}
              {!!step.toolCalls.length && <ToolChips activity={step.toolCalls} />}
            </li>
          ))}
        </ol>
      ) : t.activity.length > 0 && <ToolChips activity={t.activity} />)}
      {children}
    </details>
  )
}

const statusLabels = {
  answered: '已确认',
  skipped: '已跳过（按默认假设继续）',
  superseded: '已由后续提问接续',
}

export function ClarificationCard({ turn, memoryDisabled, writing, onSubmitted, setNote }: {
  turn: ChatTurn
  memoryDisabled: boolean
  writing?: string
  onSubmitted: () => Promise<unknown>
  setNote: (message: string) => void
}) {
  const card = turn.clarification!
  const pending = card.status === 'pending'
  const [busy, setBusy] = useState(false)
  const [values, setValues] = useState<Record<string, ClarificationAnswerItem>>({})
  const request = useRef<{ body: string; id: string } | null>(null)
  const locked = busy || Boolean(writing) || turn.state === 'writing'
  const answers = pending
    ? card.questions.map(q => values[q.id]).filter((a): a is ClarificationAnswerItem => !!a && !!(a.optionIds.length || a.custom?.trim()))
    : card.answers

  function edit(q: ClarificationQuestion, change: { optionId: string } | { custom: string }) {
    setValues(previous => {
      const old = previous[q.id]
      let optionIds = old?.optionIds ?? []
      let custom = old?.custom ?? ''
      if ('custom' in change) {
        custom = change.custom
        if (custom.trim() && !q.multiSelect) optionIds = []
      } else {
        if (!q.multiSelect) custom = ''
        optionIds = optionIds.includes(change.optionId)
          ? optionIds.filter(id => id !== change.optionId)
          : q.multiSelect ? [...optionIds, change.optionId] : [change.optionId]
      }
      return { ...previous, [q.id]: { questionId: q.id, optionIds, custom } }
    })
  }

  async function submit(action: 'answer' | 'skip') {
    if (locked || !pending) return
    setBusy(true)
    setNote('')
    const payload = { cardId: card.id, generation: turn.generation, memoryDisabled, action, answers: action === 'skip' ? [] : answers }
    const body = JSON.stringify(payload)
    if (request.current?.body !== body) request.current = { body, id: crypto.randomUUID() }
    try {
      const response = await fetch(`${api}/${turn.id}/clarification`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, id: request.current.id }),
      })
      if (response.status === 401) return notifyExpiredSession()
      if (response.status === 422) return setNote('请先在设置中配置模型，已保留你的选择。')
      if (response.status === 409) setNote('这张卡片已更新，请查看最新对话。')
      else if (!response.ok) return setNote('偏好未提交，请检查后重试。')
      await onSubmitted()
    } catch {
      setNote('未能确认提交结果，请检查连接后重试。')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="clarification-card" aria-label="确认关键偏好" data-status={card.status}>
      <header className="clarify-header">
        <strong>确认关键偏好</strong>
        <span className="clarify-status" aria-live="polite">
          {card.status === 'pending' ? `已选择 ${answers.length} / ${card.questions.length} 题` : statusLabels[card.status]}
        </span>
      </header>
      {card.intro && <p className="clarify-intro">{card.intro}</p>}
      {card.questions.map((q, i) => {
        const answer = pending ? values[q.id] : answers.find(a => a.questionId === q.id)
        return (
          <div key={q.id} className="clarify-question" role="group" aria-label={q.question}>
            <div className="clarify-prompt">
              <strong>{i + 1}. {q.question}</strong>
              <span>{q.multiSelect ? '可多选' : '单选'}</span>
            </div>
            {q.options.map((option, index) => {
              const selected = !!answer?.optionIds.includes(option.id)
              const className = 'clarify-option' + (selected ? ' is-selected' : pending ? '' : ' is-unselected')
              const content = (
                <>
                  <span className="clarify-letter">{String.fromCharCode(65 + index)}</span>
                  <span className="clarify-copy">
                    <span>{option.label}</span>
                    {option.recommended && <span className="clarify-rec-badge">推荐</span>}
                    {option.description && <small>{option.description}</small>}
                  </span>
                  {selected && <span className="clarify-check">✓</span>}
                </>
              )
              return pending ? (
                <button
                  key={option.id}
                  type="button"
                  className={className}
                  aria-pressed={selected}
                  disabled={locked}
                  onClick={() => edit(q, { optionId: option.id })}
                >{content}</button>
              ) : (
                <div key={option.id} className={className} aria-disabled="true">{content}</div>
              )
            })}
            {q.allowCustom && pending && (
              <input
                type="text"
                aria-label={`${q.question} 自定义补充`}
                placeholder="其他（输入你的具体情况）"
                disabled={locked}
                value={answer?.custom ?? ''}
                maxLength={400}
                onChange={e => edit(q, { custom: e.target.value })}
              />
            )}
            {!pending && answer?.custom && (
              <div className="clarify-option is-selected" aria-disabled="true">
                <span className="clarify-check">✓</span><span>其他：{answer.custom}</span>
              </div>
            )}
          </div>
        )
      })}
      {pending && (
        <footer className="clarify-actions">
          <button type="button" className="quiet btn-sm" disabled={locked} onClick={() => void submit('skip')}>跳过</button>
          <button type="button" className="btn-sm" disabled={locked || !answers.length} onClick={() => void submit('answer')}>
            确认并继续
          </button>
        </footer>
      )}
    </section>
  )
}
