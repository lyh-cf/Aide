import React, { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Delegations,
  MemoryDeletionImpact,
  Memories as MemoriesSchema,
  MemoryTurnTimes,
} from '@aide/contracts'
import { formatDate, formatTime } from './time.js'

export const scopeLabel = (scope: 'exchange' | 'delegation' | 'global') =>
  scope === 'global' ? '长期' : scope === 'delegation' ? '委托' : '交流'

export type MemoryItem = (typeof MemoriesSchema._output)[number]

export const pastDeadline = (item: MemoryItem, now = Date.now()) =>
  item.expiresAt !== null && item.expiresAt <= now

const statusLabel: Record<MemoryItem['status'], string> = {
  active: '生效中',
  expired: '已过期',
  superseded: '已取代',
  forgotten: '已遗忘',
}

// 设置页和对话页共用这一份记忆列表，任一处保存后刷新同一个查询
export function useAllMemories() {
  const { data } = useQuery({
    queryKey: ['memories-all'],
    gcTime: 0,
    queryFn: async () =>
      MemoriesSchema.parse(
        await (await fetch('/api/private/memories/all')).json(),
      ),
  })
  const [tick, setTick] = useState(0)
  const now = Date.now()
  let next = Infinity
  const items = data?.map((item) => {
    if (item.expiresAt !== null && item.expiresAt > now) next = Math.min(next, item.expiresAt)
    if (item.status !== 'active') return item
    if (pastDeadline(item, now)) return { ...item, status: 'expired' as const }
    if (item.reviewAt !== null && item.reviewAt > now) next = Math.min(next, item.reviewAt)
    return item
  })
  useEffect(() => {
    if (!Number.isFinite(next)) return
    const timer = setTimeout(() => setTick((n) => n + 1), Math.min(next - Date.now(), 86400000))
    return () => clearTimeout(timer)
  }, [next, tick])
  return items
}

export function Memories() {
  const client = useQueryClient()
  const memories = useAllMemories() ?? []
  const delegations = useQuery({
    queryKey: ['delegations'],
    gcTime: 0,
    queryFn: async () =>
      Delegations.parse(
        await (await fetch('/api/private/delegations')).json(),
      ),
  })
  const timeline = useQuery({
    queryKey: ['memory-turn-times', memories.map((item) => item.sourceTurn)],
    enabled: memories.some((item) => item.sourceTurn),
    gcTime: 0,
    queryFn: async () =>
      MemoryTurnTimes.parse(await (await fetch('/api/private/chat/memory-times')).json()),
  })
  const activeDelegations = (delegations.data ?? []).filter(
    (d) => d.state === 'Active' || d.state === 'Paused',
  )

  const [text, setText] = useState('')
  const [until, setUntil] = useState('')
  // 留空表示长期记忆；选了委托则只用于那项委托
  const [delegationId, setDelegationId] = useState('')
  const [note, setNote] = useState('')
  // 底部提示：遗忘后可以当场撤销，恢复后告诉用户恢复了哪条；8 秒后收起
  const [toast, setToast] = useState<{ text: string; undo?: string } | null>(null)
  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(null), 8000)
    return () => clearTimeout(timer)
  }, [toast])
  const [editing, setEditing] = useState<string | null>(null)
  const [impact, setImpact] = useState<
    ReturnType<typeof MemoryDeletionImpact.parse> | undefined
  >()
  const dialog = useRef<HTMLDialogElement>(null)

  async function refresh() {
    await client.invalidateQueries({ queryKey: ['memories-all'] })
  }

  // 遗忘与恢复只在底部提示里反馈，顶部那行上一次操作的结果清掉
  async function forget(item: MemoryItem) {
    setNote('')
    const response = await fetch('/api/private/memories/' + item.id + '/forget', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }).catch(() => null)
    setToast(response?.ok ? { text: `已遗忘「${item.text}」`, undo: pastDeadline(item) ? undefined : item.id } : { text: '遗忘失败，请刷新后重试' })
    await refresh()
  }

  async function restore(item: { id: string; text: string }) {
    setNote('')
    const response = await fetch('/api/private/memories/' + item.id + '/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }).catch(() => null)
    setToast({ text: response?.ok ? `已恢复「${item.text}」` : '没有恢复，请刷新后重试' })
    await refresh()
  }

  async function openDelete(
    targetScope: 'exchange' | 'delegation' | 'global',
    scopeRef: string | null,
  ) {
    setNote('')
    const query = new URLSearchParams({ scope: targetScope })
    if (scopeRef) query.set('scopeRef', scopeRef)
    const response = await fetch(
      '/api/private/memories/delete-impact?' + query.toString(),
    ).catch(() => null)
    if (!response?.ok) return setNote('无法读取删除影响')
    setImpact(MemoryDeletionImpact.parse(await response.json()))
    dialog.current?.showModal()
  }

  async function confirmDelete() {
    if (!impact) return
    const response = await fetch('/api/private/memories/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scope: impact.scope,
        scopeRef: impact.scopeRef,
        confirm: true,
      }),
    }).catch(() => null)
    if (!response?.ok) return setNote('删除失败，请刷新后重试')
    const count = impact.memories
    const label = scopeLabel(impact.scope)
    dialog.current?.close()
    setImpact(undefined)
    setNote(`已永久删除 ${count} 条${label}记忆`)
    await refresh()
  }

  const active = memories.filter((item) => item.status === 'active')
  const history = memories.filter((item) => item.status !== 'active')
  const expired = history.filter((item) => item.status === 'expired').length
  const undo = toast?.undo ? memories.find((item) => item.id === toast.undo) : undefined

  function memoryCard(item: (typeof MemoriesSchema._output)[number]) {
    const turn = item.sourceTurn
      ? timeline.data?.find((t) => t.id === item.sourceTurn)
      : undefined
    const previous = item.supersedes
      ? memories.find((m) => m.id === item.supersedes)
      : undefined
    const next = memories.find((m) => m.supersedes === item.id)
    // 更正链往后又更正过时，不能越过中间那条恢复
    const restorable = (item.status === 'forgotten' || item.status === 'superseded') &&
      next?.status !== 'superseded' && !pastDeadline(item)
    const delegation =
      item.scope === 'delegation'
        ? delegations.data?.find((d) => d.id === item.scopeRef)
        : undefined
    return (
    <section
      key={item.id}
      className="agreement memory-card"
      aria-label={'记忆 ' + item.text}
    >
      <div className="card-header-row">
        <small className="meta-line">
          {item.scope === 'exchange'
            ? '仅用于那次交流'
            : delegation
              ? `委托「${delegation.terms.goal}」`
              : scopeLabel(item.scope)}{' '}
          · {statusLabel[item.status]} · 有效自{' '}
          {formatTime(item.validFrom)}
          {item.validUntil !== null && (item.expiresAt === item.validUntil
            ? ` · ${formatTime(item.validUntil)} 起失效`
            : ' 至 ' + formatTime(item.validUntil))}
          {item.status === 'active' && item.reviewAt !== null && (
            <>
              {' · 复查：' + formatDate(item.reviewAt)}
              {item.reviewAt <= Date.now() && ' · 该复查了'}
            </>
          )}
        </small>
      </div>
      <h3>{item.text}</h3>
      {item.quote.trim() !== item.text.trim() && <div>原话：{item.quote}</div>}
      <small className="meta-line">
        {item.sourceTurn ? (
          turn ? (
            <button
              type="button"
              className="btn-sm quiet"
              onClick={() =>
                window.dispatchEvent(
                  new CustomEvent('aide:view', {
                    detail: { view: '助手', origin: turn.id },
                  }),
                )
              }
            >
              来自 {formatTime(turn.created)} 的对话
            </button>
          ) : (
            '来自一段已不在时间线中的对话'
          )
        ) : item.supersedes ? (
          '你手动更正'
        ) : (
          '你手动添加'
        )}
        {item.materialVersion ? ` · 资料版本 ${item.materialVersion}` : ''}
      </small>
      {item.supersedes && (
        <small className="meta-line">
          更正自「{previous?.text ?? '一条已删除的记忆'}」
        </small>
      )}
      {next && (
        <small className="meta-line">已被「{next.text}」取代</small>
      )}
      {editing === item.id && item.status === 'active' ? (
        <form
          className="compact-form"
          onSubmit={async (e) => {
            e.preventDefault()
            const fd = new FormData(e.currentTarget)
            const corrected = String(fd.get('text') ?? '').trim()
            const response = await fetch(
              '/api/private/memories/' + item.id + '/supersede',
              {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ text: corrected, quote: corrected }),
              },
            ).catch(() => null)
            setNote(
              response?.ok ? '已纠正，旧版本保留历史时间' : '纠正失败',
            )
            if (response?.ok) setEditing(null)
            await refresh()
          }}
        >
          <label>
            纠正后的记忆内容
            <input name="text" required defaultValue={item.text} />
          </label>
          <div className="controls">
            <button type="submit">保存纠正</button>
            <button
              type="button"
              className="quiet"
              onClick={() => setEditing(null)}
            >
              取消纠正
            </button>
          </div>
        </form>
      ) : (
        <div className="controls">
          {item.status === 'active' && (
            <button
              type="button"
              className="quiet btn-sm"
              onClick={() => setEditing(item.id)}
            >
              纠正
            </button>
          )}
          {restorable && (
            <button type="button" className="quiet btn-sm" onClick={() => void restore(item)}>
              {item.status === 'superseded' ? '改回这条' : '恢复'}
            </button>
          )}
          {item.status !== 'forgotten' && (
            <button type="button" className="quiet btn-sm" onClick={() => void forget(item)}>
              遗忘
            </button>
          )}
          <button
            type="button"
            className="quiet btn-sm"
            onClick={() => void openDelete(item.scope, item.scopeRef)}
          >
            彻底删除此范围
          </button>
        </div>
      )}
    </section>
    )
  }

  return (
    <section className="settings-section">
      <form
        className="settings-card"
        onSubmit={async (e) => {
          e.preventDefault()
          const content = text.trim()
          const validUntil = until ? new Date(`${until}T00:00:00`).setHours(24, 0, 0, 0) : undefined
          if (validUntil !== undefined && (!Number.isFinite(validUntil) || validUntil <= Date.now()))
            return setNote('有效至请选择今天或之后的日期')
          const response = await fetch('/api/private/memories/consider', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: content,
              quote: content,
              source: 'user',
              scope: delegationId ? 'delegation' : 'global',
              delegation: delegationId || undefined,
              validUntil,
            }),
          }).catch(() => null)
          const result = response?.ok ? await response.json() : null
          if (result?.status === 'stored') {
            setText('')
            setUntil('')
            setNote('已记住')
          } else {
            setNote(result?.reason ?? '保存失败')
          }
          await refresh()
        }}
      >
        <div>
          <h2>个人记忆</h2>
          <span className="card-desc">
            这里的内容会作为背景，参与以后的对话和后台委托。你在对话里说“记住……”也会记到这里；顺带提到的事，会先问你要不要记。遗忘后不再使用，彻底删除会清除原文。
          </span>
        </div>

        <div className={activeDelegations.length ? 'form-grid-3' : 'form-grid-2'}>
          <label>
            记忆内容
            <input
              name="text"
              required
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="如：我住在杭州，周末常带女儿出去玩"
            />
          </label>
          <label>
            有效至（可选，含当天）
            <input type="date" min={new Date().toLocaleDateString('sv-SE')} value={until} onChange={(e) => setUntil(e.target.value)} />
          </label>
          {activeDelegations.length > 0 && (
            <label>
              用于
              <select
                name="delegation"
                value={delegationId}
                onChange={(e) => setDelegationId(e.target.value)}
              >
                <option value="">所有对话和委托（长期）</option>
                {activeDelegations.map((d) => (
                  <option key={d.id} value={d.id}>
                    只用于委托「{d.terms.goal.slice(0, 32)}」
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        {note && (
          <div
            role="status"
            className={
              note.startsWith('已')
                ? 'inline-feedback ok'
                : 'inline-feedback warn'
            }
          >
            {note}
          </div>
        )}

        <div className="form-actions">
          <button type="submit">记住</button>
        </div>
      </form>

      {active.map(memoryCard)}
      {history.length > 0 && (
        <details className="memory-history" aria-label="记忆历史">
          <summary>历史：{history.length} 条{expired ? `，其中 ${expired} 条已过期` : '已取代或已遗忘'}</summary>
          {history.map(memoryCard)}
        </details>
      )}

      {toast && (
        <div className="undo-toast" role="status" aria-label="操作提示">
          <span>{toast.text}</span>
          {undo && !pastDeadline(undo) && (
            <button
              type="button"
              className="quiet btn-sm"
              onClick={() => void restore(undo)}
            >
              撤销
            </button>
          )}
        </div>
      )}

      <dialog
        ref={dialog}
        aria-label="删除记忆范围确认"
        className="confirm-dialog"
      >
        {impact && (
          <>
            <h3>
              删除{scopeLabel(impact.scope)}记忆
              {impact.scopeRef ? `（${impact.scopeRef}）` : ''}
            </h3>
            <p>请确认这次永久删除的范围和保留内容：</p>
            <ul>
              {impact.effects.map((effect) => (
                <li key={effect}>{effect}</li>
              ))}
            </ul>
            {!impact.canDelete && (
              <div role="alert" className="inline-feedback error">
                {impact.reason}
              </div>
            )}
            <div className="controls">
              <button
                type="button"
                disabled={!impact.canDelete}
                onClick={() => void confirmDelete()}
              >
                确认删除范围
              </button>
              <button
                type="button"
                className="quiet"
                onClick={() => dialog.current?.close()}
              >
                保留
              </button>
            </div>
          </>
        )}
      </dialog>
    </section>
  )
}
