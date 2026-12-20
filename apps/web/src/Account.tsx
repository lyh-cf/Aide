import { ModelPicker } from './ModelPicker.js'
import './settings.css'
import { DelegationList, useDelegations } from './Agreement.js'
import { Chat, useDraft } from './Chat.js'
import React, { useEffect, useState } from 'react'
import { formatDayTime } from './time.js'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Session,
  Profile,
  ModelInfo,
  SearchInfo,
  normalizeModelBase,
  type ModelFailure,
} from '@aide/contracts'
import { Materials } from './Materials.js'
import { Memories } from './Memories.js'
import { Notifications } from './Notifications.js'
import { Diagnostics } from './Diagnostics.js'

type ViewName = '助手' | '我的委托' | '设置'
type ThemeMode = 'auto' | 'light' | 'dark'

// 顶部模型标签在最近一次调用失败时显示的短说明
const failureLabels: Record<ModelFailure['kind'], string> = {
  auth: '密钥被拒绝',
  model: '找不到模型',
  rate: '限流或额度不足',
  server: '服务出错',
  network: '连不上服务',
  timeout: '调用超时',
  config: '未配置',
  other: '调用出错',
}

function viewFromHash(hash: string): ViewName {
  return hash === '#settings'
    ? '设置'
    : hash === '#delegations'
      ? '我的委托'
      : '助手'
}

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

export function Account({ statusBadge }: { statusBadge: React.ReactNode }) {
  const [view, setView] = useState<ViewName>(() => viewFromHash(location.hash))
  const [origin, setOrigin] = useState<{ id: string } | null>(null)
  const [authNote, setAuthNote] = useState('')
  const [authBusy, setAuthBusy] = useState(false)
  const [theme, setTheme] = useState<ThemeMode>(() => {
    try {
      const saved = localStorage.getItem('aide-theme')
      return saved === 'light' || saved === 'dark' ? saved : 'auto'
    } catch {
      return 'auto'
    }
  })
  const client = useQueryClient()

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try {
      localStorage.setItem('aide-theme', theme)
    } catch {}
  }, [theme])

  useEffect(() => {
    const onView = (event: Event) => {
      const detail = (
        event as CustomEvent<string | { view: ViewName; target?: string; origin?: string }>
      ).detail
      if (typeof detail === 'string' && detail) {
        setView(detail as ViewName)
      } else if (detail && typeof detail === 'object' && detail.view) {
        setView(detail.view)
        if (detail.origin) {
          setOrigin({ id: detail.origin })
          location.hash = 'chat'
        }
        if (detail.target) {
          setTimeout(() => {
            document
              .getElementById(detail.target!)
              ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
          }, 60)
        }
      }
    }
    const onHash = () => setView(viewFromHash(location.hash))
    window.addEventListener('aide:view', onView)
    window.addEventListener('hashchange', onHash)
    return () => {
      window.removeEventListener('aide:view', onView)
      window.removeEventListener('hashchange', onHash)
    }
  }, [])

  const session = useQuery({
    queryKey: ['session'],
    queryFn: async () =>
      Session.parse(await (await fetch('/api/session')).json()),
  })

  // 标签页标题用用户给助手起的名字，没登录时用产品名
  const assistantName = session.data?.profile?.name?.trim() || 'Aide'
  useEffect(() => {
    document.title = `${assistantName} · ${view}`
  }, [assistantName, view])

  const modelSummary = useQuery({
    queryKey: ['model'],
    enabled: Boolean(session.data?.profile),
    gcTime: 0,
    queryFn: async () => {
      const response = await fetch('/api/private/model')
      if (!response.ok) return null
      return ModelInfo.parse(await response.json())
    },
  })

  useEffect(() => {
    const handler = (event: Event) => {
      const message =
        (event as CustomEvent<string>).detail || '登录已过期，请重新登录'
      setAuthNote(message)
      void client.invalidateQueries({ queryKey: ['session'] })
    }
    window.addEventListener('aide:unauthorized', handler)
    return () => window.removeEventListener('aide:unauthorized', handler)
  }, [client])

  const draft = useDraft(Boolean(session.data?.profile))
  const delegationsSummary = useDelegations(Boolean(session.data?.profile))
  const data = session.data
  if (!data) return null
  const profile = data.profile
  const activeOrPendingCount =
    delegationsSummary.data?.filter(
      (d) =>
        d.state === 'Draft' ||
        d.pending !== null ||
        (d.state === 'Active' &&
          d.runState !== null &&
          ['queued', 'running', 'waiting_for_input', 'retry_scheduled'].includes(
            d.runState,
          )),
    ).length ?? 0

  function switchView(next: ViewName, targetId?: string) {
    setOrigin(null)
    setView(next)
    location.hash =
      next === '助手'
        ? 'chat'
        : next === '我的委托'
          ? 'delegations'
          : 'settings'
    if (targetId) {
      setTimeout(() => {
        document
          .getElementById(targetId)
          ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      }, 60)
    } else {
      window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior })
    }
  }

  async function handleAuth(path: 'login' | 'setup', password: string) {
    setAuthNote('')
    setAuthBusy(true)
    try {
      const response = await fetch('/api/' + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      }).catch(() => null)
      if (response?.ok) {
        if (path === 'setup') switchView('设置')
        await session.refetch()
        setAuthNote('')
      } else {
        setAuthNote(
          response?.status === 401
            ? '密码不正确'
            : response?.status === 409
              ? '账户已初始化，请使用已有密码登录'
              : '操作失败，请检查输入或刷新页面',
        )
      }
    } finally {
      setAuthBusy(false)
    }
  }

  async function handleLogout() {
    await fetch('/api/private/logout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }).catch(() => null)
    setAuthNote('')
    await session.refetch()
  }

  if (!profile) {
    return (
      <main className="auth-shell">
        <div className="auth-brand">
          <h1>Aide</h1>
          <div className="auth-tagline">单用户自托管 · 持续性委托私人助手</div>
          {statusBadge}
        </div>
        <form
          className="auth-card"
          onSubmit={(e) => {
            e.preventDefault()
            const values = Object.fromEntries(new FormData(e.currentTarget))
            const pwd = String(values.password ?? '')
            if (!data.initialized && !pwd.trim()) {
              setAuthNote('密码不能只有空白字符')
              return
            }
            void handleAuth(data.initialized ? 'login' : 'setup', pwd)
          }}
        >
          <h2>{data.initialized ? '欢迎回来' : '建立私人空间'}</h2>
          <span className="card-desc">
            {data.initialized
              ? '输入本机私人空间密码继续访问你的对话、委托与研究报告。'
              : '这台服务只保留一个账户。设置密码后即可开始，无需上传资料。'}
          </span>
          <label>
            密码
            <input
              type="password"
              name="password"
              required
              minLength={12}
              maxLength={256}
              autoComplete={
                data.initialized ? 'current-password' : 'new-password'
              }
              placeholder="至少 12 个字符"
            />
          </label>
          {authNote && (
            <div role="alert" className="inline-feedback error">
              {authNote}
            </div>
          )}
          <button disabled={authBusy}>
            {authBusy ? '正在验证…' : data.initialized ? '登录' : '创建账户'}
          </button>
        </form>
      </main>
    )
  }

  const nextTheme: Record<ThemeMode, ThemeMode> = {
    auto: 'light',
    light: 'dark',
    dark: 'auto',
  }
  const themeText: Record<ThemeMode, string> = {
    auto: '外观：自动',
    light: '外观：浅色',
    dark: '外观：深色',
  }

  return (
    <div className="workspace-shell">
      <header className="app-topbar">
        <div className="topbar-brand">
          <span className="brand-avatar" aria-hidden="true">
            {profile.avatar}
          </span>
          <div className="brand-meta">
            <div className="brand-title-row">
              <h1>{assistantName}</h1>
            </div>
            {statusBadge}
          </div>
        </div>

        <nav className="primary-nav" aria-label="主导航">
          {(['助手', '我的委托', '设置'] as const).map((item) => (
            <button
              type="button"
              className={view === item ? 'nav-tab active' : 'nav-tab quiet'}
              aria-current={view === item ? 'page' : undefined}
              key={item}
              onClick={() => switchView(item)}
            >
              <svg
                width="22"
                height="22"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinejoin="round"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <path
                  d={
                    {
                      助手: 'M21 11a9 8 0 0 1-9 8q-2 0-4-.7L3 21l1.6-5.5A9 8 0 1 1 21 11ZM8 10h8M8 14h4',
                      我的委托: 'M8 5H5v16h14V5h-3M8 3h8v4H8zM8 14l3 3 5-6',
                      设置: 'M3 7h4m4 0h10M3 17h10m4 0h4M7 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0M13 17a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
                    }[item]
                  }
                />
              </svg>
              <span>{item}</span>
              {item === '我的委托' && activeOrPendingCount > 0 && (
                <span className="nav-count-badge" aria-hidden="true">
                  {activeOrPendingCount}
                </span>
              )}
            </button>
          ))}
        </nav>

        <div className="topbar-actions">
          <button
            type="button"
            className={
              modelSummary.data?.model && !modelSummary.data.failure
                ? 'quiet topbar-chip model-ready'
                : 'quiet topbar-chip model-missing'
            }
            title={modelSummary.data?.failure?.message}
            onClick={() => switchView('设置', 'settings-model')}
          >
            {!modelSummary.data?.model
              ? '去配置模型'
              : modelSummary.data.failure
                ? `模型：${failureLabels[modelSummary.data.failure.kind]}`
                : `模型：${modelSummary.data.model}`}
          </button>
          <button
            type="button"
            className="quiet topbar-chip"
            onClick={() => setTheme(nextTheme[theme])}
          >
            {themeText[theme]}
          </button>
          <Notifications />
        </div>
      </header>

      <main className="workspace-main">
        {view === '助手' ? (
          <Chat
            origin={origin}
            profile={profile}
            modelConnected={Boolean(modelSummary.data?.model)}
            modelName={modelSummary.data?.model ?? undefined}
            modelBase={modelSummary.data?.base}
            onOpenSettings={(target) => switchView('设置', target)}
            onOpenDelegations={() => switchView('我的委托')}
            draft={draft}
          />
        ) : view === '我的委托' ? (
          <DelegationList
            locate={(id) => {
              setOrigin({ id })
              setView('助手')
              location.hash = 'chat'
            }}
            onStartInChat={() => switchView('助手')}
          />
        ) : (
          <div className="settings-layout">
            <aside className="settings-sidebar" aria-label="设置目录">
              <div className="sidebar-card">
                <strong className="sidebar-heading">设置</strong>
                <div className="sidebar-links">
                  {(
                    [
                      ['settings-model', '连接模型'],
                      ['settings-search', '联网搜索'],
                      ['settings-profile', '助手身份'],
                      ['settings-materials', '个人资料'],
                      ['settings-memories', '记忆'],
                      ['settings-diagnostics', '诊断'],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      className="quiet sidebar-link"
                      onClick={() => {
                        const node = document.getElementById(id)
                        if (id === 'settings-diagnostics')
                          node
                            ?.querySelector('details')
                            ?.setAttribute('open', '')
                        node?.scrollIntoView({ block: 'start' })
                        node
                          ?.querySelector<HTMLElement>('input,summary')
                          ?.focus({ preventScroll: true })
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            </aside>
            <div className="settings-main">
              <div className="settings-top-grid">
                <ModelSettings />
                <ProfileSettings
                  profile={profile}
                  onSaved={async () => {
                    await session.refetch()
                  }}
                  onLogout={() => void handleLogout()}
                />
              </div>
              <SearchSettings />
              <div id="settings-materials">
                <Materials />
              </div>
              <div id="settings-memories">
                <Memories />
              </div>
              <div id="settings-diagnostics">
                <Diagnostics />
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  )
}

function ProfileSettings({
  profile,
  onSaved,
  onLogout,
}: {
  profile: typeof Profile._output
  onSaved: () => Promise<void>
  onLogout: () => void
}) {
  const [name, setName] = useState(profile.name)
  const [avatar, setAvatar] = useState(profile.avatar)
  const [nickname, setNickname] = useState(profile.nickname)
  const [instructions, setInstructions] = useState(profile.instructions ?? '')
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<{
    kind: 'ok' | 'error'
    text: string
  } | null>(null)

  useEffect(() => {
    setName(profile.name)
    setAvatar(profile.avatar)
    setNickname(profile.nickname)
    setInstructions(profile.instructions ?? '')
  }, [profile.name, profile.avatar, profile.nickname, profile.instructions])

  return (
    <form
      id="settings-profile"
      className="settings-card"
      onSubmit={async (e) => {
        e.preventDefault()
        if (busy) return
        const trimmedName = name.trim()
        if (!trimmedName) {
          setFeedback({
            kind: 'error',
            text: '请填写助手名称（不能只有空白字符）',
          })
          return
        }
        setBusy(true)
        setFeedback(null)
        try {
          const response = await fetch('/api/private/profile', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: trimmedName,
              avatar,
              nickname: nickname.trim(),
              instructions: instructions.trim(),
            }),
          }).catch(() => null)
          if (response?.ok) {
            await onSaved()
            setFeedback({ kind: 'ok', text: '资料已保存' })
          } else if (response?.status === 401) {
            window.dispatchEvent(
              new CustomEvent('aide:unauthorized', {
                detail: '登录已过期，请重新登录',
              }),
            )
          } else {
            setFeedback({
              kind: 'error',
              text: '保存失败，请检查输入长度或刷新后重试',
            })
          }
        } finally {
          setBusy(false)
        }
      }}
    >
      <div className="card-header-row">
        <div>
          <h2>
            {avatar} {name.trim() || profile.name}
          </h2>
          <span className="card-desc">
            {nickname.trim()
              ? `日常交流中将称呼你为「${nickname.trim()}」`
              : '设置助手名称、头像与对你的称呼，随时可改。'}
          </span>
        </div>
      </div>

      <div className="form-grid-2">
        <label>
          助手名称
          <input
            required
            maxLength={40}
            name="name"
            value={name}
            onChange={(e) => {
              setName(e.target.value)
              setFeedback(null)
            }}
          />
        </label>
        <label>
          头像
          <select
            name="avatar"
            value={avatar}
            onChange={(e) => {
              setAvatar(e.target.value as (typeof Profile._output)['avatar'])
              setFeedback(null)
            }}
          >
            {Profile.shape.avatar.options.map((icon) => (
              <option key={icon} value={icon}>
                {icon}
              </option>
            ))}
          </select>
        </label>
      </div>

      <label>
        如何称呼我
        <input
          name="nickname"
          maxLength={40}
          value={nickname}
          placeholder="例如：老罗、小林（可选）"
          onChange={(e) => {
            setNickname(e.target.value)
            setFeedback(null)
          }}
        />
      </label>

      <label>
        回答要求
        <textarea
          name="instructions"
          rows={4}
          maxLength={3000}
          value={instructions}
          placeholder="例如：先给结论再展开；默认用中文；技术问题附可运行的示例（可选）"
          onChange={(e) => {
            setInstructions(e.target.value)
            setFeedback(null)
          }}
        />
        <small className="muted-hint">
          对话和后台执行都会遵守；某次对话里的明确要求和委托约定优先于这里。
        </small>
      </label>

      {feedback && (
        <div
          role={feedback.kind === 'error' ? 'alert' : 'status'}
          className={'inline-feedback ' + feedback.kind}
        >
          {feedback.text}
        </div>
      )}

      <div className="form-actions">
        <button type="submit" disabled={busy}>
          {busy ? '正在保存…' : '保存资料'}
        </button>
        <button type="button" className="quiet" onClick={onLogout}>
          退出登录
        </button>
      </div>
    </form>
  )
}

function ModelSettings() {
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
    setCallMaxUsd(
      typeof data.callMaxUsd === 'number' && data.callMaxUsd > 0
        ? String(data.callMaxUsd)
        : '0.05',
    )
  }, [data?.base, data?.model, data?.callMaxUsd])

  if (!data) return <div className="settings-card">正在读取模型配置…</div>

  const normalizedInputBase = normalizeModelBase(base)
  const canReuseSavedKey =
    Boolean(data.model) && normalizedInputBase === data.base

  return (
    <form
      onKeyDown={(e) => {
        if (e.key === 'Enter' && e.target instanceof HTMLInputElement)
          e.preventDefault()
      }}
      id="settings-model"
      className="settings-card"
      onSubmit={async (e) => {
        e.preventDefault()
        if (busy) return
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
        if (
          !Number.isFinite(parsedCallMax) ||
          parsedCallMax <= 0 ||
          parsedCallMax > 100
        ) {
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
            if (refreshed.data) {
              setBase(refreshed.data.base)
              setModel(refreshed.data.model ?? submittedModel)
            }
            await client.invalidateQueries({ queryKey: ['resources'] })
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
          {!data.model
            ? '尚未连接'
            : data.failure
              ? '最近一次调用失败 · ' + data.model
              : '已验证 · ' + data.model}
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
            className={
              normalizedInputBase === preset.base
                ? 'preset-chip active'
                : 'quiet preset-chip'
            }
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
          placeholder={
            canReuseSavedKey ? '已保存密钥（留空可复用）' : '输入 API 密钥'
          }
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
      {data.model &&
        !busy &&
        (normalizedInputBase !== data.base ||
          model.trim() !== data.model ||
          key.trim()) && (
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
      <span className="card-desc">
        验证会发送 “Reply OK”，可能产生费用。换服务后需重新授权资料。
      </span>
      {feedback && (
        <div
          role={feedback.kind === 'error' ? 'alert' : 'status'}
          className={'inline-feedback ' + feedback.kind}
        >
          {feedback.text}
        </div>
      )}

      <div className="form-actions">
        <button type="submit" disabled={busy}>
          {busy ? '正在验证…' : '验证并保存'}
        </button>
      </div>
    </form>
  )
}

function SearchSettings() {
  const { data, refetch } = useQuery({
    queryKey: ['search'],
    queryFn: async () =>
      SearchInfo.parse(await (await fetch('/api/private/search')).json()),
  })
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<{
    kind: 'ok' | 'error'
    text: string
  } | null>(null)
  const [confirmStop, setConfirmStop] = useState(false)
  useEffect(() => {
    if (!confirmStop) return
    const timer = setTimeout(() => setConfirmStop(false), 4000)
    return () => clearTimeout(timer)
  }, [confirmStop])
  const failed = !!data?.configured && data.last?.ok === false
  return (
    <form
      id="settings-search"
      className="settings-card"
      onSubmit={async (e) => {
        e.preventDefault()
        if (busy || !key.trim()) return
        setBusy(true)
        setFeedback(null)
        const response = await fetch('/api/private/search', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: key.trim() }),
        }).catch(() => null)
        setBusy(false)
        if (response?.status === 204) {
          setKey('')
          setFeedback({ kind: 'ok', text: '已验证并保存，助手现在可以联网搜索' })
          await refetch()
        } else
          setFeedback({
            kind: 'error',
            text:
              response?.status === 403
                ? '密钥无效，请检查后重试'
                : response?.status === 400
                  ? '密钥格式不正确'
                  : '无法连接搜索服务，请稍后重试',
          })
      }}
    >
      <div className="card-header-row">
        <h2>联网搜索</h2>
        <strong
          className={
            'status-badge ' +
            (failed ? 'badge-warn' : data?.configured ? 'badge-ok' : 'badge-muted')
          }
        >
          {failed ? '最近一次搜索失败' : data?.configured ? '已启用 · Tavily' : '未启用'}
        </strong>
      </div>
      <div className="search-summary">
        <p className="card-desc">
          {data?.configured
            ? '助手需要最新信息（新闻、价格、版本发布）时会先搜索网页再回答，并附上来源链接。'
            : '没有启用时，助手只能凭模型自己的知识回答，查不了今天的新闻、价格这类最新信息。填一个 Tavily 密钥就能开启。'}
        </p>
        {data?.configured && data.last && (
          <p className={'card-desc' + (data.last.ok ? '' : ' search-last-failed')}>
            {data.last.ok
              ? `最近一次搜索：${formatDayTime(data.last.at)} 成功`
              : `最近一次搜索失败：${data.last.message ?? '原因未知'}（${formatDayTime(data.last.at)}）`}
          </p>
        )}
      </div>
      <label>
        Tavily 搜索密钥
        <input
          type="password"
          autoComplete="off"
          value={key}
          disabled={busy}
          onChange={(e) => {
            setKey(e.target.value)
            setFeedback(null)
          }}
          placeholder={data?.configured ? '已保存，填写新密钥可替换' : 'tvly-…'}
        />
      </label>
      <span className="card-desc">
        只把助手生成的检索词发给 Tavily，不发你的对话原文。在{' '}
        <a href="https://app.tavily.com" target="_blank" rel="noreferrer">
          app.tavily.com
        </a>{' '}
        免费申请，每月约 1000 次。
      </span>
      {feedback && (
        <div
          role={feedback.kind === 'error' ? 'alert' : 'status'}
          className={'inline-feedback ' + feedback.kind}
        >
          {feedback.text}
        </div>
      )}
      <div className="form-actions">
        <button type="submit" disabled={busy || !key.trim()}>
          {busy ? '正在验证…' : '保存搜索密钥'}
        </button>
        {data?.configured && (
          <button
            type="button"
            className="quiet danger-quiet"
            disabled={busy}
            onClick={async () => {
              if (!confirmStop) return setConfirmStop(true)
              setConfirmStop(false)
              const response = await fetch('/api/private/search', {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json' },
              }).catch(() => null)
              if (!response?.ok) return setFeedback({ kind: 'error', text: '停用失败，请稍后重试' })
              setFeedback({ kind: 'ok', text: '已停用，保存的密钥已删除' })
              await refetch()
            }}
          >
            {confirmStop ? '再点一次确认停用' : '停用联网搜索'}
          </button>
        )}
      </div>
    </form>
  )
}
