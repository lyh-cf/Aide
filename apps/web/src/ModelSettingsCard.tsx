import React, { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ModelInfo, normalizeModelBase } from '@aide/contracts'
import { ModelPicker } from './ModelPicker.js'

const MODEL_PRESETS = [
  {
    label: 'OpenAI',
    base: 'https://api.openai.com/v1',
    hint: '如 gpt-4o-mini',
  },
  {
    label: 'DeepSeek',
    base: 'https://api.deepseek.com/v1',
    hint: '如 deepseek-chat',
  },
  {
    label: 'OpenRouter',
    base: 'https://openrouter.ai/api/v1',
    hint: '如 openai/gpt-4o-mini',
  },
  {
    label: 'SiliconFlow',
    base: 'https://api.siliconflow.cn/v1',
    hint: '如 deepseek-ai/DeepSeek-V3',
  },
  {
    label: 'Ollama 本地',
    base: 'http://127.0.0.1:11434/v1',
    hint: '如 qwen2.5:7b',
  },
] as const

export function ModelSettingsCard({
  onInitialVerified,
  onEnterChat,
}: {
  onInitialVerified?: (modelName: string) => void
  onEnterChat?: () => void
}) {
  const client = useQueryClient()
  const [feedback, setFeedback] = useState<{
    kind: 'ok' | 'error'
    text: string
  } | null>(null)
  const [busy, setBusy] = useState(false)
  const [base, setBase] = useState('')
  const [model, setModel] = useState('')
  const [key, setKey] = useState('')
  const [callMaxUsd, setCallMaxUsd] = useState('0.05')
  const [revision, resetList] = React.useReducer((n) => n + 1, 0)
  function changeBase(next: string) {
    if (normalizeModelBase(next) !== normalizeModelBase(base)) {
      setKey('')
      setModel('')
      setModelHint('输入服务商提供的模型 ID')
    }
    setBase(next)
    resetList()
    setFeedback(null)
  }
  const [modelHint, setModelHint] = useState('输入服务商提供的模型 ID')

  const config = useQuery({
    queryKey: ['model'],
    gcTime: 0,
    queryFn: async () => {
      const response = await fetch('/api/private/model')
      if (response.status === 401) {
        window.dispatchEvent(
          new CustomEvent('aide:unauthorized', {
            detail: '登录已过期，请重新登录',
          }),
        )
        throw Error('会话已失效')
      }
      return ModelInfo.parse(await response.json())
    },
  })

  const data = config.data
  useEffect(() => {
    if (!data) return
    resetList()
    setKey('')
    setBase(data.base)
    setModel(data.model ?? '')
    setCallMaxUsd(typeof data.callMaxUsd === 'number' && data.callMaxUsd > 0 ? String(data.callMaxUsd) : '0.05')
  }, [data?.base, data?.model, data?.callMaxUsd])

  if (config.isError)
    return (
      <div className="settings-card" role="alert">
        加载模型配置失败
        <button type="button" onClick={() => void config.refetch()}>
          重试
        </button>
      </div>
    )
  if (!data) return <div className="settings-card">正在读取模型配置…</div>

  const normalizedInputBase = normalizeModelBase(base)
  const canReuseSavedKey = Boolean(data.model) && normalizedInputBase === data.base

  return (
    <form
      onKeyDown={(e) => {
        if (e.key === 'Enter' && e.target instanceof HTMLInputElement) e.preventDefault()
      }}
      id="settings-model"
      className="settings-card"
      onSubmit={async (e) => {
        e.preventDefault()
        if (busy) return
        const wasUnconfigured = !data.model
        const submittedBase = base.trim()
        const submittedModel = model.trim()
        const submittedKey = key.trim()
        const parsedCallMax = Number(callMaxUsd)
        resetList()
        setKey('')
        if (!normalizeModelBase(submittedBase)) {
          setFeedback({
            kind: 'error',
            text: '服务地址无效：请填写 https:// 服务地址，或本机 http://127.0.0.1 / localhost 地址（不含账号密码与查询参数）',
          })
          return
        }
        if (!submittedModel) {
          setFeedback({ kind: 'error', text: '请填写模型名称' })
          return
        }
        if (!Number.isFinite(parsedCallMax) || parsedCallMax < 0.001 || parsedCallMax > 100) {
          setFeedback({
            kind: 'error',
            text: '单次调用费用上界需在 0.001–100 美元之间',
          })
          return
        }
        if (!submittedKey && !canReuseSavedKey) {
          setFeedback({
            kind: 'error',
            text: '首次连接或切换服务地址时必须填写新的 API 密钥',
          })
          return
        }
        setFeedback(null)
        setBusy(true)
        try {
          const response = await fetch('/api/private/model', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              base: submittedBase,
              model: submittedModel,
              key: submittedKey,
              callMaxUsd: parsedCallMax,
            }),
          }).catch(() => null)
          if (response?.ok) {
            const refreshed = await config.refetch()
            const verifiedModel = refreshed.data?.model ?? submittedModel
            if (refreshed.data) {
              setBase(refreshed.data.base)
              setModel(verifiedModel)
            }
            await client.invalidateQueries({ queryKey: ['model'] })
            if (wasUnconfigured && onInitialVerified) {
              onInitialVerified(verifiedModel)
              return
            }
            setFeedback({ kind: 'ok', text: '配置已保存' })
          } else if (response?.status === 401) {
            window.dispatchEvent(
              new CustomEvent('aide:unauthorized', {
                detail: '登录已过期，请重新登录',
              }),
            )
          } else {
            setFeedback({
              kind: 'error',
              text:
                response?.status === 422
                  ? '服务地址无效：请填写 https:// 服务地址，或本机 http://127.0.0.1 / localhost 地址'
                  : response?.status === 400
                    ? '请检查模型名称，首次连接或切换服务地址时需填写 API 密钥'
                    : response?.status === 403
                      ? '认证失败，请更换密钥'
                      : response?.status === 504
                        ? '连接超时，请稍后重试'
                        : '验证失败，请检查模型和服务地址',
            })
          }
        } finally {
          setBusy(false)
        }
      }}
    >
      <div className="card-header-row">
        <h2>模型服务</h2>
        <strong
          className={
            !data.model
              ? 'status-badge badge-muted'
              : data.failure
                ? 'status-badge badge-warn'
                : 'status-badge badge-ok'
          }
        >
          {!data.model ? '尚未连接' : data.failure ? '最近一次调用失败 · ' + data.model : '已验证 · ' + data.model}
        </strong>
      </div>
      {data.model && data.failure && (
        <p className="muted-hint" role="status">
          {data.failure.message}
        </p>
      )}

      <div className="preset-bar" aria-label="常用模型服务预设">
        <small>快捷填入：</small>
        {MODEL_PRESETS.map((preset) => (
          <button
            key={preset.label}
            disabled={busy}
            type="button"
            className={normalizedInputBase === preset.base ? 'preset-chip active' : 'quiet preset-chip'}
            onClick={() => {
              changeBase(preset.base)
              setModelHint(preset.hint)
              setFeedback(null)
            }}
          >
            {preset.label}
          </button>
        ))}
      </div>

      <label>
        服务地址
        <input
          name="base"
          disabled={busy}
          required
          value={base}
          onChange={(e) => {
            changeBase(e.target.value)
            setFeedback(null)
          }}
          placeholder="https://api.openai.com/v1 或 http://127.0.0.1:11434/v1"
        />
      </label>

      <label>
        API 密钥
        <input
          name="key"
          disabled={busy}
          type="password"
          value={key}
          required={!canReuseSavedKey}
          autoComplete="off"
          onChange={(e) => {
            resetList()
            setKey(e.target.value)
            setFeedback(null)
          }}
          placeholder={canReuseSavedKey ? '已保存密钥（留空可复用）' : '输入 API 密钥'}
        />
      </label>
      <ModelPicker
        key={revision}
        busy={busy}
        value={model}
        base={normalizedInputBase}
        secret={key}
        reuse={canReuseSavedKey}
        hint={modelHint}
        onChange={(id) => {
          setModel(id)
          setFeedback(null)
        }}
      />
      <label>
        单次调用费用上界（美元）
        <input
          name="callMaxUsd"
          type="number"
          min="0.001"
          max="100"
          step="0.001"
          disabled={busy}
          value={callMaxUsd}
          onChange={(e) => {
            setCallMaxUsd(e.target.value)
            setFeedback(null)
          }}
        />
      </label>
      {data.model && !busy && (normalizedInputBase !== data.base || model.trim() !== data.model || key.trim()) && (
        <div className="pending-model">
          <span>尚未切换，仍在使用 {data.model}</span>
          <button
            type="button"
            className="quiet btn-sm"
            onClick={() => {
              changeBase(data.base)
              setKey('')
              setModel(data.model ?? '')
            }}
          >
            恢复当前配置
          </button>
        </div>
      )}
      <span className="card-desc">验证会发送 “Reply OK”，可能产生费用。更换服务地址后需重新填写对应密钥。</span>
      {feedback && (
        <div role={feedback.kind === 'error' ? 'alert' : 'status'} className={'inline-feedback ' + feedback.kind}>
          {feedback.text}
        </div>
      )}

      <div className="form-actions">
        <button type="submit" disabled={busy}>
          {busy ? '正在验证…' : '验证并保存'}
        </button>
        {data.model && onEnterChat && (
          <button type="button" className="quiet" onClick={onEnterChat}>
            进入主对话
          </button>
        )}
      </div>
    </form>
  )
}
