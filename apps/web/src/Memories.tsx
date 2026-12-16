import React, { useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  MemoryDeletionImpact,
  Memories as MemoriesSchema,
} from '@aide/contracts'

const scopeLabel = (scope: 'exchange' | 'delegation' | 'global') =>
  scope === 'global' ? '长期' : scope === 'delegation' ? '委托' : '交流'

export function Memories() {
  const client = useQueryClient()
  const data = useQuery({
    queryKey: ['memories-all'],
    gcTime: 0,
    queryFn: async () =>
      MemoriesSchema.parse(await (await fetch('/api/private/memories/all')).json()),
  })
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
    scope: 'exchange' | 'delegation' | 'global',
    scopeRef: string | null,
  ) {
    setNote('')
    const query = new URLSearchParams({ scope })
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
    <section>
      <h2>个人记忆</h2>
      <p>
        只有用户明确陈述才能形成记忆；一次拒绝、点击、他人简历和模型建议不会自动成为长期偏好。每条记忆保留原话、作用范围、来源和有效时间。遗忘会阻止后续使用与自动重建；删除按范围清除当前存储的记忆原文，并保留来源对话和其他范围。
      </p>
      <form
        onSubmit={async (e) => {
          e.preventDefault()
          const fd = new FormData(e.currentTarget)
          const scope = String(fd.get('scope')) || undefined
          const response = await fetch('/api/private/memories/consider', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: fd.get('text'),
              quote: fd.get('quote'),
              source: 'user',
              scope,
              delegation: scope === 'delegation' ? fd.get('delegation') : undefined,
              exchange: scope === 'exchange' ? fd.get('exchange') : undefined,
            }),
          }).catch(() => null)
          const result = response?.ok ? await response.json() : null
          setNote(result?.status === 'stored' ? '已记住' : result?.reason ?? '保存失败')
          await refresh()
        }}
      >
        <label>记忆内容<input name="text" required /></label>
        <label>用户原话<input name="quote" required /></label>
        <label>
          作用范围
          <select name="scope">
            <option value="">自动判断／不确定时确认</option>
            <option value="global">长期</option>
            <option value="delegation">当前委托</option>
            <option value="exchange">当前交流</option>
          </select>
        </label>
        <label>委托 ID（仅委托范围）<input name="delegation" /></label>
        <label>交流 ID（仅当前交流）<input name="exchange" /></label>
        <button>请求记住</button>
      </form>
      {note && <div role="status">{note}</div>}
      {data.data?.map((item) => (
        <section
          key={item.id}
          className="agreement"
          aria-label={'记忆 ' + item.text}
        >
          <small>
            {item.scope} · {item.status} · 有效自{' '}
            {new Date(item.validFrom).toLocaleString()}
            {item.validUntil
              ? ' 至 ' + new Date(item.validUntil).toLocaleString()
              : ''}
          </small>
          <h3>{item.text}</h3>
          <div>原话：{item.quote}</div>
          <small>
            来源 {item.source}
            {item.scopeRef ? ` · 范围标识 ${item.scopeRef}` : ''}
            {item.sourceTurn ? ` · 对话 ${item.sourceTurn}` : ''}
            {item.materialVersion ? ` · 资料版本 ${item.materialVersion}` : ''}
          </small>
          {item.supersedes && <small>取代 {item.supersedes}</small>}
          {editing === item.id ? (
            <form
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
                setNote(response?.ok ? '已纠正，旧版本保留历史时间' : '纠正失败')
                if (response?.ok) setEditing(null)
                await refresh()
              }}
            >
              <label>
                纠正后的记忆内容
                <input name="text" required defaultValue={item.text} />
              </label>
              <label>
                纠正依据的用户原话
                <input name="quote" required defaultValue={item.quote} />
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
              {item.status !== 'forgotten' && (
                <>
                  {item.status === 'active' && (
                    <button
                      type="button"
                      className="quiet"
                      onClick={() => setEditing(item.id)}
                    >
                      纠正
                    </button>
                  )}
                  <button
                    type="button"
                    className="quiet"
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
                className="quiet"
                onClick={() => void openDelete(item.scope, item.scopeRef)}
              >
                彻底删除此范围
              </button>
            </div>
          )}
        </section>
      ))}
      <dialog
        ref={dialog}
        aria-label="删除记忆范围确认"
        className="reader"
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
            {!impact.canDelete && <p role="alert">{impact.reason}</p>}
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
