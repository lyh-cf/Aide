import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { pastDeadline, scopeLabel, type MemoryItem } from './Memories.js'
import { notifyExpiredSession } from './chatApi.js'

/** 这一轮回答里的记忆：依据了哪些、新记住了哪些、忘掉了哪些，都按记忆现在的状态显示；彻底删除的不列出。 */
export function AnswerMemories({ turn, used, all }: { turn: string; used: string[]; all: MemoryItem[] }) {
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
              <UsedMemory
                key={item.id}
                item={item}
                next={all.find((m) => m.supersedes === item.id)}
                onChanged={refresh}
              />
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
          ? next
            ? ` · 已更正为「${next.text}」`
            : ' · 已更正'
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
