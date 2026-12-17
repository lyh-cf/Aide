import React, { useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Delegations,
  MemoryDeletionImpact,
  Memories as MemoriesSchema,
  Timeline,
} from '@aide/contracts'
import { formatTime } from './time.js'

const scopeLabel = (scope: 'exchange' | 'delegation' | 'global') =>
  scope === 'global' ? '长期' : scope === 'delegation' ? '委托' : '交流'

const statusLabel: Record<'active' | 'superseded' | 'forgotten', string> = {
  active: '生效中',
  superseded: '已取代',
  forgotten: '已遗忘',
}

export function Memories() {
  const client = useQueryClient()
  const data = useQuery({
    queryKey: ['memories-all'],
    gcTime: 0,
    queryFn: async () =>
      MemoriesSchema.parse(
        await (await fetch('/api/private/memories/all')).json(),
      ),
  })
  const delegations = useQuery({
    queryKey: ['delegations'],
    gcTime: 0,
    queryFn: async () =>
      Delegations.parse(
        await (await fetch('/api/private/delegations')).json(),
      ),
  })
  const timeline = useQuery({
    queryKey: ['chat'],
    gcTime: 0,
    queryFn: async () =>
      Timeline.parse(await (await fetch('/api/private/chat')).json()),
  })

  const [text, setText] = useState('')
  const [quote, setQuote] = useState('')
  const [scope, setScope] = useState<'' | 'global' | 'delegation' | 'exchange'>(
    '',
  )
  const [delegationId, setDelegationId] = useState('')
  const [exchangeId, setExchangeId] = useState('')
  const [note, setNote] = useState('')
  const [editing, setEditing] = useState<string | null>(null)
  const [impact, setImpact] = useState<
    ReturnType<typeof MemoryDeletionImpact.parse> | undefined
  >()
  const dialog = useRef<HTMLDialogElement>(null)

  async function refresh() {
    await client.invalidateQueries({ queryKey: ['memories-all'] })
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

  return (
    <section className="settings-section">
      <form
        className="settings-card"
        onSubmit={async (e) => {
          e.preventDefault()
          const chosenScope = scope || undefined
          const response = await fetch('/api/private/memories/consider', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: text.trim(),
              quote: quote.trim(),
              source: 'user',
              scope: chosenScope,
              delegation:
                chosenScope === 'delegation' ? delegationId.trim() : undefined,
              exchange:
                chosenScope === 'exchange' ? exchangeId.trim() : undefined,
            }),
          }).catch(() => null)
          const result = response?.ok ? await response.json() : null
          if (result?.status === 'stored') {
            setText('')
            setQuote('')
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
            只有用户明确陈述才能形成记忆；一次拒绝、点击、他人简历和模型建议不会自动成为长期偏好。遗忘会阻止后续使用与自动重建；删除按范围清除当前存储的记忆原文。
          </span>
        </div>

        <div className="form-grid-2">
          <label>
            记忆内容
            <input
              name="text"
              required
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="如：偏好上海的 Agent 工程岗位"
            />
          </label>
          <label>
            用户原话
            <input
              name="quote"
              required
              value={quote}
              onChange={(e) => setQuote(e.target.value)}
              placeholder="如：以后我只找上海的 Agent 岗位"
            />
          </label>
        </div>

        <div
          className={
            scope === 'delegation' || scope === 'exchange'
              ? 'form-grid-2'
              : undefined
          }
        >
          <label>
            作用范围
            <select
              name="scope"
              value={scope}
              onChange={(e) =>
                setScope(
                  e.target.value as '' | 'global' | 'delegation' | 'exchange',
                )
              }
            >
              <option value="">自动判断／不确定时确认</option>
              <option value="global">长期</option>
              <option value="delegation">当前委托</option>
              <option value="exchange">当前交流</option>
            </select>
          </label>

          {scope === 'delegation' && (
            <label>
              委托 ID（仅委托范围）
              {delegations.data && delegations.data.length > 0 ? (
                <select
                  name="delegation"
                  value={delegationId}
                  onChange={(e) => setDelegationId(e.target.value)}
                >
                  <option value="">请选择委托…</option>
                  {delegations.data.map((d) => (
                    <option key={d.id} value={d.id}>
                      {(d.terms.source || d.terms.goal.slice(0, 32)) +
                        ` (${d.id.slice(0, 8)})`}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  name="delegation"
                  value={delegationId}
                  onChange={(e) => setDelegationId(e.target.value)}
                  placeholder="输入目标委托 ID"
                />
              )}
            </label>
          )}

          {scope === 'exchange' && (
            <label>
              交流 ID（仅当前交流）
              {timeline.data && timeline.data.length > 0 ? (
                <select
                  name="exchange"
                  value={exchangeId}
                  onChange={(e) => setExchangeId(e.target.value)}
                >
                  <option value="">请选择对话消息…</option>
                  {timeline.data.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.question.slice(0, 36) + ` (${t.id.slice(0, 8)})`}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  name="exchange"
                  value={exchangeId}
                  onChange={(e) => setExchangeId(e.target.value)}
                  placeholder="输入目标对话消息 ID"
                />
              )}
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
          <button type="submit">请求记住</button>
        </div>
      </form>

      {data.data?.map((item) => {
        const turn = item.sourceTurn
          ? timeline.data?.find((t) => t.id === item.sourceTurn)
          : undefined
        const previous = item.supersedes
          ? data.data?.find((m) => m.id === item.supersedes)
          : undefined
        const next = data.data?.find((m) => m.supersedes === item.id)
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
              {item.validUntil
                ? ' 至 ' + formatTime(item.validUntil)
                : ''}
            </small>
          </div>
          <h3>{item.text}</h3>
          <div>原话：{item.quote}</div>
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
              '在设置中更正'
            ) : (
              '在设置中添加'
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
          {editing === item.id ? (
            <form
              className="compact-form"
              onSubmit={async (e) => {
                e.preventDefault()
                const fd = new FormData(e.currentTarget)
                const response = await fetch(
                  '/api/private/memories/' + item.id + '/supersede',
                  {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      text: fd.get('text'),
                      quote: fd.get('quote'),
                    }),
                  },
                ).catch(() => null)
                setNote(
                  response?.ok ? '已纠正，旧版本保留历史时间' : '纠正失败',
                )
                if (response?.ok) setEditing(null)
                await refresh()
              }}
            >
              <div className="form-grid-2">
                <label>
                  纠正后的记忆内容
                  <input name="text" required defaultValue={item.text} />
                </label>
                <label>
                  纠正依据的用户原话
                  <input name="quote" required defaultValue={item.quote} />
                </label>
              </div>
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
              {item.status !== 'forgotten' && (
                <>
                  {item.status === 'active' && (
                    <button
                      type="button"
                      className="quiet btn-sm"
                      onClick={() => setEditing(item.id)}
                    >
                      纠正
                    </button>
                  )}
                  <button
                    type="button"
                    className="quiet btn-sm"
                    onClick={async () => {
                      const res = await fetch(
                        '/api/private/memories/' + item.id + '/forget',
                        {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: '{}',
                        },
                      )
                      setNote(
                        res.ok
                          ? '已遗忘，不再用于后续上下文'
                          : '遗忘失败',
                      )
                      await refresh()
                    }}
                  >
                    遗忘
                  </button>
                </>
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
      })}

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
