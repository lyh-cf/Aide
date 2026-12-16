import React, { useEffect, useRef, useState } from 'react'
import { ModelList } from '@aide/contracts'

export function ModelPicker({
  base,
  secret,
  reuse,
  value,
  onChange,
  hint,
  busy,
}: {
  base: string | null
  secret: string
  reuse: boolean
  value: string
  onChange: (id: string) => void
  hint: string
  busy: boolean
}) {
  const [ids, setIds] = useState<string[]>([])
  const [manual, setManual] = useState(false)
  const [filter, setFilter] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])
  const pick = ids.length > 0 && !manual
  const matches = ids.filter((id) =>
    id.toLowerCase().includes(filter.trim().toLowerCase()),
  )
  async function load() {
    if (!base || loading || busy) return
    const controller = new AbortController()
    request.current = controller
    setLoading(true)
    setError('')
    setIds([])
    setFilter('')
    try {
      const res = await fetch('/api/private/model/list', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ base, key: secret.trim() }),
        signal: controller.signal,
      })
      if (!res.ok) {
        setError(
          res.status === 403
            ? '密钥认证失败，请检查密钥或列表权限。'
            : res.status === 404
              ? '服务不支持列出模型。'
              : res.status === 504
                ? '获取模型超时，请重试。'
                : res.status === 400
                  ? '请检查服务地址和密钥。'
                  : '无法获取模型，请检查连接。',
        )
        return
      }
      const { models } = ModelList.parse(await res.json())
      if (!models.length) {
        setError('没有找到可选模型。')
        return
      }
      setIds(models)
      setManual(false)
    } catch {
      if (!controller.signal.aborted) setError('暂时无法获取模型。')
    } finally {
      setLoading(false)
    }
  }
  return (
    <>
      <div className="model-key-actions">
        <button
          type="button"
          className="quiet"
          onClick={load}
          disabled={busy || loading || !base || (!reuse && !secret.trim())}
        >
          {loading ? '正在获取…' : ids.length ? '刷新列表' : '获取模型'}
        </button>
        <small aria-live="polite">
          {loading
            ? '正在向当前服务请求模型列表'
            : ids.length
              ? '已获取 ' + ids.length + ' 个模型'
              : '仅查询列表，不发送对话或资料'}
        </small>
      </div>
      {error && (
        <span role="alert" className="inline-feedback warn">
          {error}也可以手动填写模型 ID。
        </span>
      )}
      {pick ? (
        <>
          <input
            disabled={busy}
            aria-label="筛选模型"
            type="search"
            placeholder="输入关键词筛选模型"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          {matches.length === 0 && (
            <small role="status">没有匹配结果，请更换关键词</small>
          )}
          <label>
            模型名称
            <select
              required
              name="model"
              disabled={busy}
              value={value}
              onChange={(e) => onChange(e.target.value)}
            >
              <option value="" disabled>
                {matches.length ? '请选择模型' : '没有匹配结果'}
              </option>
              {value && !matches.includes(value) && (
                <option value={value}>{value}（当前填写）</option>
              )}
              {matches.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
          </label>
        </>
      ) : (
        <label>
          模型名称
          <input
            required
            name="model"
            disabled={busy || loading}
            value={value}
            onChange={(e) => onChange(e.target.value)}
            placeholder={hint}
          />
        </label>
      )}
      {ids.length > 0 && (
        <button
          className="quiet btn-sm model-toggle"
          disabled={busy}
          type="button"
          onClick={() => setManual(!manual)}
        >
          {manual ? '从列表选择' : '手动输入 ID'}
        </button>
      )}
    </>
  )
}
