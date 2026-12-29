import React, { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Delegations, DreamSummary,
  Memories as MemoriesSchema,
  MemoryTurnTimes,
} from '@aide/contracts'
import { formatTime } from './time.js'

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

const categoryLabels: Record<string, string> = {
  travel: '出行与住宿',
  comms: '沟通与写作',
  schedule: '日程与时间约束',
  diet: '饮食与健康',
  work: '工作与技术',
  learning: '学习与成长',
  lifestyle: '个人生活',
  device_home: '设备与家庭',
  other: '其他',
}

const evidenceRoleLabels: Record<string, string> = {
  owner_statement: '主人陈述',
  assistant_proposal: '助手方案',
  owner_acceptance: '主人采纳',
  synthesis_support: '综合支撑',
}

const CORE_BUDGET_CHARS = 800

const TOPIC_KEY_LABELS: Record<string, string> = {
  diet_coriander: '香菜忌口',
  residence: '常住地',
  commute: '日常通勤',
  occupation: '职业身份',
  sleep_schedule: '作息时间',
  coffee_preference: '咖啡偏好',
  weekend_leisure: '周末休闲',
  hotel_room: '住宿房间',
  train_seat: '乘车座位',
  movie_seat: '观影座位',
  tech_docs: '文档语言',
  email_style: '邮件风格',
}

function formatTopicKeyLabel(topicKey: string | null): string | null {
  if (!topicKey) return null
  if (TOPIC_KEY_LABELS[topicKey]) return TOPIC_KEY_LABELS[topicKey]!
  if (/[0-9a-f]{8}-[0-9a-f]{4}-|global|superseded|active/i.test(topicKey)) {
    return null
  }
  return topicKey
}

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
  const [organizing, setOrganizing] = useState(false)
  const dream = useQuery({
    queryKey: ['dream'],
    queryFn: async () => {
      const res = await fetch('/api/private/memories/dream')
      if (!res.ok) throw Error('状态暂不可用')
      return DreamSummary.parse(await res.json())
    },
    refetchInterval: query => query.state.data?.lastStatus === 'running' ? 2000 : 60000,
  })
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
  const [selectedTier, setSelectedTier] = useState<'core' | 'episodic'>('core')
  const [delegationId, setDelegationId] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'superseded' | 'expired' | 'forgotten'>('all')
  const [note, setNote] = useState('')
  const [toast, setToast] = useState<{ text: string; undo?: string } | null>(null)
  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(null), 8000)
    return () => clearTimeout(timer)
  }, [toast])
  const [editingMode, setEditingMode] = useState<{
    id: string
    kind: 'inline' | 'supersede'
  } | null>(null)

  async function refresh() {
    await client.invalidateQueries({ queryKey: ['memories-all'] })
  }

  async function forget(item: MemoryItem) {
    setNote('')
    const response = await fetch('/api/private/memories/' + item.id + '/forget', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }).catch(() => null)
    setToast(
      response?.ok
        ? { text: `已遗忘「${item.text}」`, undo: pastDeadline(item) ? undefined : item.id }
        : { text: '遗忘失败，请刷新后重试' },
    )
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

  async function promoteToCore(item: MemoryItem) {
    setNote('')
    const response = await fetch('/api/private/memories/' + item.id + '/promote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }).catch(() => null)
    setToast({
      text: response?.ok
        ? `已提升为核心画像「${item.text}」`
        : '提升失败，请刷新后重试',
    })
    await refresh()
  }

  async function removeOne(item: MemoryItem) {
    setNote('')
    const response = await fetch('/api/private/memories/' + item.id + '/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }).catch(() => null)
    setToast({
      text: response?.ok ? `已删除「${item.text}」` : '删除失败，请刷新后重试',
    })
    await refresh()
  }

  const active = memories.filter((item) => item.status === 'active')
  const coreActive = active.filter((item) => item.tier === 'core')
  const episodicActive = active.filter((item) => item.tier === 'episodic')
  const coreCharsUsed = coreActive.reduce((sum, item) => sum + item.text.length, 0)
  const history = memories.filter((item) => item.status !== 'active')
  const filteredHistory = statusFilter === 'all' || statusFilter === 'active'
    ? history
    : history.filter((item) => item.status === statusFilter)
  const expired = history.filter((item) => item.status === 'expired').length
  const supersededCount = history.filter((item) => item.status === 'superseded').length
  const forgottenCount = history.filter((item) => item.status === 'forgotten').length
  const undo = toast?.undo ? memories.find((item) => item.id === toast.undo) : undefined

  function provenanceBadge(item: MemoryItem) {
    if (item.origin === 'external_untrusted') {
      return <span className="status-badge badge-warn">外部线索</span>
    }
    if (item.origin === 'assistant_inferred') {
      return <span className="status-badge badge-muted">助手归纳</span>
    }
    if (item.tier === 'episodic') {
      return <span className="status-badge badge-muted">情景记录</span>
    }
    return null
  }

  function memoryCard(item: (typeof MemoriesSchema._output)[number]) {
    const turn = item.sourceTurn
      ? timeline.data?.find((t) => t.id === item.sourceTurn)
      : undefined
    const previous = item.supersedes
      ? memories.find((m) => m.id === item.supersedes)
      : undefined
    const next = memories.find((m) => m.supersedes === item.id || m.id === item.supersededBy)
    const restorable =
      (item.status === 'forgotten' || item.status === 'superseded') &&
      next?.status !== 'superseded' &&
      !pastDeadline(item)
    const delegation =
      item.scope === 'delegation'
        ? delegations.data?.find((d) => d.id === item.scopeRef)
        : undefined
    const topicLabel = item.tier === 'core' ? formatTopicKeyLabel(item.topicKey) : null
    const catLabel = item.category ? categoryLabels[item.category] : null
    const decayHint =
      item.tier === 'episodic' && item.status === 'active' && item.validUntil === null
        ? item.memoryKind === 'durable' && item.origin !== 'external_untrusted'
          ? ' · 持久留存'
          : ' · 30天自然衰减'
        : ''
    const isEditingInline =
      editingMode?.id === item.id && editingMode.kind === 'inline' && item.status === 'active'
    const isEditingSupersede =
      editingMode?.id === item.id && editingMode.kind === 'supersede' && item.status === 'active'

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
            {item.validUntil !== null &&
              (item.expiresAt === item.validUntil
                ? ` · ${formatTime(item.validUntil)} 起失效`
                : ' 至 ' + formatTime(item.validUntil))}
            {decayHint}
            {topicLabel ? ` · 主题：${topicLabel}` : ''}
          </small>
          <div className="memory-badges">
            {catLabel && <span className="status-badge badge-muted">{catLabel}</span>}
            {provenanceBadge(item)}
          </div>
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
                      detail: { view: '主对话', origin: turn.id },
                    }),
                  )
                }
              >
                来自 {formatTime(turn.created)} 的对话
              </button>
            ) : (
              '来自一段已不在时间线中的对话'
            )
          ) : item.origin === 'external_untrusted' ? (
            '来自外部网页或搜索线索（隔离存储）'
          ) : item.origin === 'assistant_inferred' ? (
            '来自后台委托或会话归纳'
          ) : item.supersedes ? (
            '你手动更正'
          ) : (
            '你手动添加'
          )}
        </small>
        {item.supersedes && (
          <small className="meta-line">
            更正自「{previous?.text ?? '一条已删除的记忆'}」
          </small>
        )}
        {next && (
          <small className="meta-line">已被「{next.text}」取代</small>
        )}
        {item.evidence && item.evidence.length > 0 && (
          <details className="memory-evidence-details">
            <summary>来源证据（{item.evidence.length} 条）</summary>
            <ul>
              {item.evidence.map((ev) => (
                <li key={ev.id}>
                  <small className="meta-line">
                    [{evidenceRoleLabels[ev.role] ?? ev.role}] {ev.quote}
                  </small>
                </li>
              ))}
            </ul>
          </details>
        )}
        {isEditingInline ? (
          <form
            className="compact-form"
            onSubmit={async (e) => {
              e.preventDefault()
              const fd = new FormData(e.currentTarget)
              const updatedText = String(fd.get('text') ?? '').trim()
              const response = await fetch('/api/private/memories/' + item.id, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ text: updatedText }),
              }).catch(() => null)
              setNote(response?.ok ? '已保存修改' : '修改失败')
              if (response?.ok) setEditingMode(null)
              await refresh()
            }}
          >
            <label>
              编辑记忆内容
              <input name="text" required defaultValue={item.text} />
            </label>
            <div className="controls">
              <button type="submit">保存编辑</button>
              <button
                type="button"
                className="quiet"
                onClick={() => setEditingMode(null)}
              >
                取消编辑
              </button>
            </div>
          </form>
        ) : isEditingSupersede ? (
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
              if (response?.ok) setEditingMode(null)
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
                onClick={() => setEditingMode(null)}
              >
                取消纠正
              </button>
            </div>
          </form>
        ) : (
          <div className="controls">
            {item.status === 'active' && item.tier === 'episodic' && (
              <button
                type="button"
                className="btn-sm"
                onClick={() => void promoteToCore(item)}
              >
                提升为核心画像
              </button>
            )}
            {item.status === 'active' && (
              <button
                type="button"
                className="quiet btn-sm"
                onClick={() => setEditingMode({ id: item.id, kind: 'inline' })}
              >
                编辑
              </button>
            )}
            {item.status === 'active' && (
              <button
                type="button"
                className="quiet btn-sm"
                onClick={() => setEditingMode({ id: item.id, kind: 'supersede' })}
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
              className="quiet danger-quiet btn-sm"
              onClick={() => void removeOne(item)}
            >
              删除此条
            </button>
          </div>
        )}
      </section>
    )
  }

  const effectiveAddTier = until || delegationId ? 'episodic' : selectedTier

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
              tier: effectiveAddTier,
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
          <div className="dream-status">
            <small role="status">{organizing ? '整理中…' : dream.data?.lastStatus
              ? ({ running: '整理中', completed: '上次已整理', failed: '上次整理失败', skipped: '上次已跳过' })[dream.data.lastStatus]
              : dream.isError ? '状态暂不可用' : '尚未整理'}
              {!organizing && dream.data?.lastRunAt ? ' · ' + formatTime(dream.data.lastRunAt) : ''}</small>
            <button className="quiet btn-sm" type="button" disabled={organizing || dream.data?.lastStatus === 'running'}
              onClick={async () => {
                setNote('')
                setOrganizing(true)
                try {
                  const response = await fetch('/api/private/memories/dream', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
                  })
                  if (!response.ok) throw Error()
                  client.setQueryData(['dream'], DreamSummary.parse(await response.json()))
                  await refresh()
                } catch { setNote('记忆整理失败，请稍后重试') }
                finally { setOrganizing(false) }
              }}>立即整理记忆</button>
          </div>
          <span className="card-desc">
            分层管理长期身份偏好与近期情景线索。核心画像精简置顶（≤800 字）并在会话内保持冻结，其余核心与情景线索通过按需语义检索调用，支持空闲与手动整理去重。遗忘后不再使用，删除此条会彻底移除单条记录。
          </span>
        </div>

        <div className="form-grid-3">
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
            记忆层级
            <select
              name="tier"
              value={effectiveAddTier}
              disabled={Boolean(until || delegationId)}
              onChange={(e) =>
                setSelectedTier(e.target.value === 'episodic' ? 'episodic' : 'core')
              }
            >
              <option value="core">核心画像（长期身份与偏好）</option>
              <option value="episodic">情景与外部线索（30天自然衰减）</option>
            </select>
          </label>
          <label>
            有效至（可选，含当天）
            <input
              type="date"
              min={new Date().toLocaleDateString('sv-SE')}
              value={until}
              onChange={(e) => setUntil(e.target.value)}
            />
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

      {memories.length > 0 && (
        <div className="filter-pills" role="group" aria-label="按状态筛选记忆">
          {([
            ['all', `全部 (${memories.length})`],
            ['active', `生效中 (${active.length})`],
            ['superseded', `已取代 (${supersededCount})`],
            ['expired', `已过期 (${expired})`],
            ['forgotten', `已遗忘 (${forgottenCount})`],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={statusFilter === key ? 'preset-chip active' : 'quiet preset-chip'}
              aria-pressed={statusFilter === key}
              onClick={() => setStatusFilter(key)}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      {(statusFilter === 'all' || statusFilter === 'active') && active.length > 0 && (
        <section className="memory-tier-group" aria-label="核心画像">
          <div className="memory-tier-header">
            <h3>核心画像（长期身份与偏好）</h3>
            <small className="meta-line">
              {coreActive.length} 条生效 · 已用 {coreCharsUsed} / {CORE_BUDGET_CHARS} 字
            </small>
          </div>
          {coreActive.length > 0 ? (
            coreActive.map(memoryCard)
          ) : (
            <small className="meta-line">
              暂无核心画像，可在上方添加长期偏好，或将下方情景线索提升为核心画像。
            </small>
          )}
        </section>
      )}

      {(statusFilter === 'all' || statusFilter === 'active') && episodicActive.length > 0 && (
        <section className="memory-tier-group" aria-label="情景与外部线索">
          <div className="memory-tier-header">
            <h3>情景与外部线索</h3>
            <small className="meta-line">
              {episodicActive.length} 条生效 · 按需混合语义召回（持久事实留存，限时线索自然衰减）
            </small>
          </div>
          {episodicActive.map(memoryCard)}
        </section>
      )}

      {statusFilter === 'all' && history.length > 0 && (
        <details className="memory-history" aria-label="记忆历史">
          <summary>
            历史：{history.length} 条{expired ? `，其中 ${expired} 条已过期` : '已取代或已遗忘'}
          </summary>
          {history.map(memoryCard)}
        </details>
      )}

      {statusFilter !== 'all' && statusFilter !== 'active' && (
        <section className="memory-tier-group" aria-label={'筛选记忆 ' + statusLabel[statusFilter]}>
          <div className="memory-tier-header">
            <h3>{statusLabel[statusFilter]}</h3>
            <small className="meta-line">{filteredHistory.length} 条记录</small>
          </div>
          {filteredHistory.length > 0 ? (
            filteredHistory.map(memoryCard)
          ) : (
            <small className="meta-line">当前状态下暂无记录。</small>
          )}
        </section>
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
    </section>
  )
}
