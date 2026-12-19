import React, { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { MemoryConsiderResult, Profile } from '@aide/contracts'
import type { MemoryItem } from './Memories.js'

type Question = {
  key: string
  question: string
  placeholder: string
} & ({ target: 'memory'; prefix: string; reviewDays?: number } | { target: 'instructions' })

// 每个问题的答案去向：记为长期记忆（带前缀，只在一段时间内成立的带复查天数），或追加到回答要求
const QUESTIONS: readonly Question[] = [
  {
    key: 'work',
    question: '你平时主要做什么？（工作、学习或手上的项目）',
    placeholder: '例如：做后端开发，业余在学摄影',
    target: 'memory',
    prefix: '我平时主要做：',
  },
  {
    key: 'focus',
    question: '最近最关心或在忙的一件事？',
    placeholder: '例如：准备下个月的面试',
    target: 'memory',
    prefix: '我最近最关心：',
    reviewDays: 30,
  },
  {
    key: 'style',
    question: '希望我回答时注意什么？（例如先给结论、少用套话）',
    placeholder: '例如：先给结论，再分点说明',
    target: 'instructions',
  },
]

const INSTRUCTIONS_MAX = 3000
const DISMISSED_KEY = 'aide-get-to-know-dismissed'

// focus：用户答的“最近最关心的事”，结束页据此请助手提议一项后台委托
type Tally = { remembered: number; instructions: boolean; focus?: string }

/** 填进输入框的请求：先提议、用户同意后再建立，由用户决定发不发。 */
export const proposeRequest = (focus: string) =>
  `我最近最关心：${focus}。有什么可以交给你在后台定期帮我做的？先提议一项具体的（做什么、多久一次、几点），我同意后再建立。`
type Phase =
  | { kind: 'invite' }
  | { kind: 'ask'; index: number; tally: Tally; notice?: string }
  | { kind: 'done'; tally: Tally }
  | { kind: 'closed' }

function readDismissed() {
  try {
    return localStorage.getItem(DISMISSED_KEY) === '1'
  } catch {
    return false
  }
}

function writeDismissed() {
  try {
    localStorage.setItem(DISMISSED_KEY, '1')
  } catch {}
}

/** 还没有长期记忆时，以助手口吻一次问一个问题，把答案存为长期记忆或回答要求。reveal 为真时首次出现会滚进视口。 */
export function GetToKnow({
  profile,
  memories,
  reveal,
  onPropose,
}: {
  profile: typeof Profile._output
  memories: MemoryItem[] | undefined
  reveal: boolean
  onPropose: (request: string) => void
}) {
  const client = useQueryClient()
  const [phase, setPhase] = useState<Phase>(() =>
    readDismissed() ? { kind: 'closed' } : { kind: 'invite' },
  )
  const [answer, setAnswer] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const card = useRef<HTMLElement>(null)

  const knowsUser = (memories ?? []).some(
    (m) => m.scope === 'global' && m.status === 'active',
  )
  const visible =
    phase.kind === 'ask' ||
    phase.kind === 'done' ||
    (phase.kind === 'invite' && !!memories && !knowsUser)

  useEffect(() => {
    if (!visible || !reveal) return
    // 等对话页把最新一轮滚到顶部之后再滚，最后一轮很长时卡片也能露出来
    const frame = requestAnimationFrame(() =>
      card.current?.scrollIntoView({ block: 'nearest' }),
    )
    return () => cancelAnimationFrame(frame)
  }, [visible])

  useEffect(() => {
    if (phase.kind === 'ask' || phase.kind === 'done')
      card.current?.scrollIntoView({ block: 'nearest' })
  }, [phase, error])

  if (!visible) return null

  const current = phase.kind === 'ask' ? QUESTIONS[phase.index] : undefined

  function advance(tally: Tally, notice?: string) {
    if (phase.kind !== 'ask') return
    setAnswer('')
    setError('')
    const index = phase.index + 1
    if (index < QUESTIONS.length) {
      setPhase({ kind: 'ask', index, tally, notice })
      return
    }
    writeDismissed()
    setPhase({ kind: 'done', tally })
  }

  async function remember(text: string, quote: string, reviewDays?: number) {
    const response = await fetch('/api/private/memories/consider', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, quote, source: 'user', scope: 'global', reviewDays }),
    }).catch(() => null)
    const result = response?.ok
      ? MemoryConsiderResult.parse(await response.json())
      : null
    if (result?.status !== 'stored')
      return result?.reason ?? '保存失败，请检查连接后重试'
    await client.invalidateQueries({ queryKey: ['memories-all'] })
    return null
  }

  async function instruct(text: string) {
    const existing = profile.instructions?.trim() ?? ''
    const instructions = existing ? existing + '\n' + text : text
    if (instructions.length > INSTRUCTIONS_MAX)
      return `回答要求最多 ${INSTRUCTIONS_MAX} 字，加上这条会超出。可以先在「设置 → 助手身份」里精简。`
    const response = await fetch('/api/private/profile', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: profile.name,
        avatar: profile.avatar,
        nickname: profile.nickname,
        instructions,
      }),
    }).catch(() => null)
    if (!response?.ok) return '保存失败，请检查连接后重试'
    await client.invalidateQueries({ queryKey: ['session'] })
    return null
  }

  async function submit(question: Question, tally: Tally) {
    const text = answer.trim()
    if (!text || busy) return
    setBusy(true)
    setError('')
    const problem =
      question.target === 'memory'
        ? await remember(question.prefix + text, text, question.reviewDays)
        : await instruct(text)
    setBusy(false)
    if (problem) return setError(problem)
    if (question.target === 'memory')
      advance(
        {
          ...tally,
          remembered: tally.remembered + 1,
          ...(question.key === 'focus' ? { focus: text } : {}),
        },
        `已记住「${question.prefix + text}」`,
      )
    else advance({ ...tally, instructions: true })
  }

  return (
    <section
      ref={card}
      className="turn-assistant-row get-to-know"
      aria-label="了解你"
    >
      <span className="assistant-mini-avatar" aria-hidden="true">
        {profile.avatar}
      </span>
      <div className="assistant-bubble get-to-know-body">
        <strong>
          让 {profile.name} 了解你
          {phase.kind === 'ask' &&
            ` · 第 ${phase.index + 1}/${QUESTIONS.length} 个`}
        </strong>

        {phase.kind === 'invite' && (
          <>
            <span>
              {`我还不太了解你。回答 ${QUESTIONS.length} 个小问题（约 1 分钟），之后的回答和后台委托都会用上。`}
            </span>
            <div className="controls">
              <button
                type="button"
                className="btn-sm"
                onClick={() =>
                  setPhase({
                    kind: 'ask',
                    index: 0,
                    tally: { remembered: 0, instructions: false },
                  })
                }
              >
                开始
              </button>
              <button
                type="button"
                className="quiet btn-sm"
                onClick={() => {
                  writeDismissed()
                  setPhase({ kind: 'closed' })
                }}
              >
                以后再说
              </button>
            </div>
          </>
        )}

        {phase.kind === 'ask' && current && (
          <form
            className="get-to-know-form"
            onSubmit={(e) => {
              e.preventDefault()
              void submit(current, phase.tally)
            }}
          >
            {phase.notice && (
              <div role="status" className="inline-feedback ok">
                {phase.notice}
              </div>
            )}
            <label>
              {current.question}
              <textarea
                key={current.key}
                className="bordered-textarea"
                autoFocus
                rows={3}
                maxLength={1000}
                placeholder={current.placeholder}
                value={answer}
                onChange={(e) => {
                  setAnswer(e.target.value)
                  setError('')
                }}
              />
            </label>
            {error && (
              <div role="alert" className="inline-feedback warn">
                {error}
              </div>
            )}
            <div className="controls">
              <button
                type="submit"
                className="btn-sm"
                disabled={!answer.trim() || busy}
              >
                保存并继续
              </button>
              <button
                type="button"
                className="quiet btn-sm"
                disabled={busy}
                onClick={() => advance(phase.tally)}
              >
                跳过
              </button>
            </div>
          </form>
        )}

        {phase.kind === 'done' && (
          <>
            <div role="status" className="inline-feedback ok">
              {`已记住 ${phase.tally.remembered} 条，回答要求${phase.tally.instructions ? '已更新' : '未改动'}。可以在「设置 → 记忆」和「设置 → 助手身份」里修改。`}
            </div>
            {phase.tally.focus && (
              <span>{`要我为「${phase.tally.focus}」在后台定期做点什么吗？我先提议，你同意了才会建立。`}</span>
            )}
            <div className="controls">
              {phase.tally.focus && (
                <button
                  type="button"
                  className="btn-sm"
                  onClick={() => {
                    onPropose(proposeRequest(phase.tally.focus!))
                    setPhase({ kind: 'closed' })
                  }}
                >
                  {`让 ${profile.name} 提议一项`}
                </button>
              )}
              <button
                type="button"
                className={phase.tally.focus ? 'btn-sm quiet' : 'btn-sm'}
                onClick={() => setPhase({ kind: 'closed' })}
              >
                好的
              </button>
            </div>
          </>
        )}
      </div>
    </section>
  )
}
