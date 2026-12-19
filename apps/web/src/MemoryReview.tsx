import React, { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { MemoryRecord, Profile } from '@aide/contracts'
import type { MemoryItem } from './Memories.js'
import { formatDate } from './time.js'

type Action = 'review' | 'supersede' | 'forget'

const brief = (text: string) => (text.length > 60 ? text.slice(0, 60) + '…' : text)

/** 到了复查时间的长期记忆，一次问一条是否仍然成立；最早到期的先问。reveal 为真时首次出现会滚进视口。 */
export function MemoryReview({
  profile,
  reveal,
  memories,
}: {
  profile: typeof Profile._output
  reveal: boolean
  memories: MemoryItem[] | undefined
}) {
  const client = useQueryClient()
  const [notice, setNotice] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const card = useRef<HTMLElement>(null)

  const now = Date.now()
  const item = (memories ?? [])
    .filter((m) => m.status === 'active' && m.reviewAt !== null && m.reviewAt <= now)
    .sort((a, b) => a.reviewAt! - b.reviewAt!)[0]
  const editing = editingId === item?.id
  const visible = !!item || !!notice

  useEffect(() => {
    if (!visible || !reveal) return
    // 等对话页把最新一轮滚到顶部之后再滚，最后一轮很长时卡片也能露出来
    const frame = requestAnimationFrame(() => card.current?.scrollIntoView({ block: 'nearest' }))
    return () => cancelAnimationFrame(frame)
  }, [visible])

  useEffect(() => {
    if (notice) card.current?.scrollIntoView({ block: 'nearest' })
  }, [notice])

  if (!visible) return null

  async function act(target: typeof MemoryRecord._output, action: Action) {
    const text = draft.trim()
    setBusy(true)
    const response = await fetch(`/api/private/memories/${target.id}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(action === 'supersede' ? { text, quote: text } : {}),
    }).catch(() => null)
    if (!response?.ok) {
      setBusy(false)
      return setError('没有保存，请刷新后重试')
    }
    const saved = action === 'forget' ? null : MemoryRecord.parse(await response.json())
    await client.invalidateQueries({ queryKey: ['memories-all'] })
    setBusy(false)
    setError('')
    setEditingId(null)
    const next = saved?.reviewAt ? `${formatDate(saved.reviewAt)} 再问你。` : '有效期不变。'
    setNotice(
      action === 'review'
        ? `好的，${next}`
        : action === 'supersede'
          ? `已更新为「${brief(saved!.text)}」，${next}`
          : `已忘掉「${brief(target.text)}」，之后不再用到。`,
    )
  }

  return (
    <section ref={card} className="turn-assistant-row memory-review" aria-label="核对一条记忆">
      <span className="assistant-mini-avatar" aria-hidden="true">
        {profile.avatar}
      </span>
      <div className="assistant-bubble memory-review-body">
        {notice && (
          <div role="status" className="inline-feedback ok">
            {notice}
          </div>
        )}
        {item && (
          <>
            <span>
              你在 {formatDate(item.validFrom)} 说过「{brief(item.text)}」，现在还是这样吗？
            </span>
            <div className="controls">
              <button type="button" className="btn-sm" disabled={busy} onClick={() => void act(item, 'review')}>
                还是这样
              </button>
              <button
                type="button"
                className="quiet btn-sm"
                aria-expanded={editing}
                disabled={busy}
                onClick={() => {
                  setDraft(item.text)
                  setEditingId(editing ? null : item.id)
                }}
              >
                有变化
              </button>
              <button type="button" className="quiet btn-sm" disabled={busy} onClick={() => void act(item, 'forget')}>
                不再适用
              </button>
            </div>
            {editing && (
              <form
                className="compact-form"
                onSubmit={(e) => {
                  e.preventDefault()
                  void act(item, 'supersede')
                }}
              >
                <textarea
                  aria-label="现在的情况"
                  className="bordered-textarea"
                  autoFocus
                  rows={2}
                  maxLength={2000}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                />
                <div className="controls">
                  <button type="submit" className="btn-sm" disabled={busy || !draft.trim() || draft.trim() === item.text}>
                    保存
                  </button>
                </div>
              </form>
            )}
            {error && (
              <div role="alert" className="inline-feedback warn">
                {error}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  )
}
