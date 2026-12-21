import { ModelPicker } from './ModelPicker.js'
import './settings.css'
import { DelegationList, useDelegations } from './Agreement.js'
import { ArtifactDrawer } from './ArtifactDrawer.js'
import { Chat, useDraft } from './Chat.js'
import { useChatTopics } from './useTimeline.js'
import React, { useEffect, useRef, useState } from 'react'
import { formatDayTime } from './time.js'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  ChatTopic,
  EmbeddingInfo,
  MAIN_TOPIC_ID,
  Session,
  Profile,
  ModelInfo,
  SandboxStatus,
  SearchInfo,
  normalizeModelBase,
  type ModelFailure,
} from '@aide/contracts'
import { Materials } from './Materials.js'
import { Memories } from './Memories.js'
import { BrowserProfiles, useBrowserOverview } from './BrowserProfiles.js'
import { Notifications, NotificationSettingsCard } from './Notifications.js'
import { Diagnostics } from './Diagnostics.js'
import { ChannelsSettings } from './ChannelsSettings.js'

export type ViewName = '主对话' | '委托与产物' | '资料与记忆' | '设置'
type ThemeMode = 'auto' | 'light' | 'dark'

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

function normalizeViewName(raw: string): ViewName {
  if (raw === '设置') return '设置'
  if (raw === '委托与产物' || raw === '我的委托') return '委托与产物'
  if (raw === '资料与记忆') return '资料与记忆'
  return '主对话'
}

function routeFromHash(hash: string): { view: ViewName; topic: number } {
  if (hash === '#settings') return { view: '设置', topic: MAIN_TOPIC_ID }
  if (hash === '#delegations') return { view: '委托与产物', topic: MAIN_TOPIC_ID }
  if (hash === '#library' || hash === '#memory')
    return { view: '资料与记忆', topic: MAIN_TOPIC_ID }
  const topicMatch = /^#topic-(\d+)$/.exec(hash)
  if (topicMatch) {
    const parsed = Number(topicMatch[1])
    if (Number.isInteger(parsed) && parsed > 0) {
      return { view: '主对话', topic: parsed }
    }
  }
  return { view: '主对话', topic: MAIN_TOPIC_ID }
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
  const initialRoute = routeFromHash(location.hash)
  const [view, setView] = useState<ViewName>(initialRoute.view)
  const [activeTopic, setActiveTopic] = useState<number>(initialRoute.topic)
  const [origin, setOrigin] = useState<{ id: string } | null>(null)
  const [activeArtifact, setActiveArtifact] = useState<{
    id: string
    version?: number
  } | null>(null)
  const [verifiedNotice, setVerifiedNotice] = useState<string | null>(null)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [mobileThreadsOpen, setMobileThreadsOpen] = useState(false)
  const [creatingTopic, setCreatingTopic] = useState(false)
  const [renamingTopic, setRenamingTopic] = useState<number | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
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
  const searchInputRef = useRef<HTMLInputElement>(null)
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
        event as CustomEvent<
          | string
          | {
              view: string
              target?: string
              origin?: string
              topic?: number
            }
        >
      ).detail
      if (typeof detail === 'string' && detail) {
        const nextView = normalizeViewName(detail)
        setView(nextView)
        if (nextView === '主对话') setActiveTopic(MAIN_TOPIC_ID)
      } else if (detail && typeof detail === 'object' && detail.view) {
        const nextView =
          detail.target === 'settings-materials' ||
          detail.target === 'settings-memories' ||
          detail.target === 'settings-browser'
            ? '资料与记忆'
            : normalizeViewName(detail.view)
        setView(nextView)
        if (typeof detail.topic === 'number' && detail.topic > 0) {
          setActiveTopic(detail.topic)
        }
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
    const onHash = () => {
      const next = routeFromHash(location.hash)
      setView(next.view)
      if (next.view === '主对话') setActiveTopic(next.topic)
    }
    const onOpenArtifact = (event: Event) => {
      const detail = (
        event as CustomEvent<{ id?: string; version?: number } | null>
      ).detail
      if (detail?.id) {
        setActiveArtifact({ id: detail.id, version: detail.version })
      }
    }
    window.addEventListener('aide:view', onView)
    window.addEventListener('aide:open-artifact', onOpenArtifact)
    window.addEventListener('hashchange', onHash)
    return () => {
      window.removeEventListener('aide:view', onView)
      window.removeEventListener('aide:open-artifact', onOpenArtifact)
      window.removeEventListener('hashchange', onHash)
    }
  }, [])

  const session = useQuery({
    queryKey: ['session'],
    queryFn: async () =>
      Session.parse(await (await fetch('/api/session')).json()),
  })

  const signedIn = Boolean(session.data?.profile)
  const topicsQuery = useChatTopics(signedIn)
  const topics = topicsQuery.data ?? []
  const sideThreads = topics.filter((t) => t.kind === 'thread')
  const currentTopicEntry = topics.find((t) => t.id === activeTopic)
  const activeTopicTitle =
    activeTopic === MAIN_TOPIC_ID
      ? '主对话'
      : currentTopicEntry?.title || '新话题'

  const assistantName = session.data?.profile?.name?.trim() || 'Aide'
  useEffect(() => {
    const label =
      view === '主对话' && activeTopic !== MAIN_TOPIC_ID
        ? activeTopicTitle
        : view
    document.title = `${assistantName} · ${label}`
  }, [assistantName, view, activeTopic, activeTopicTitle])

  const modelSummary = useQuery({
    queryKey: ['model'],
    enabled: signedIn,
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

  const draft = useDraft(signedIn)
  const delegationsSummary = useDelegations(signedIn)
  const browserSummary = useBrowserOverview(signedIn)
  const data = session.data
  if (!data) return null
  const profile = data.profile
  const browserPendingCount =
    browserSummary.data?.sites.filter((s) => s.pendingReminder).length ?? 0
  const activeOrPendingCount =
    delegationsSummary.data?.filter(
      (d) =>
        d.state === 'Active' &&
        d.runState !== null &&
        ['queued', 'running', 'waiting_for_input', 'retry_scheduled'].includes(d.runState),
    ).length ?? 0

  function selectTopic(topicId: number) {
    setOrigin(null)
    setMobileThreadsOpen(false)
    setActiveTopic(topicId)
    setView('主对话')
    location.hash = topicId === MAIN_TOPIC_ID ? 'chat' : `topic-${topicId}`
  }

  function switchView(next: ViewName, targetId?: string) {
    setOrigin(null)
    setMobileThreadsOpen(false)
    if (next === '主对话') {
      setActiveTopic(MAIN_TOPIC_ID)
    } else {
      setVerifiedNotice(null)
    }
    setView(next)
    location.hash =
      next === '主对话'
        ? 'chat'
        : next === '委托与产物'
          ? 'delegations'
          : next === '资料与记忆'
            ? 'library'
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

  async function handleCreateTopic() {
    if (creatingTopic) return
    setCreatingTopic(true)
    try {
      const response = await fetch('/api/private/chat/topics', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }).catch(() => null)
      if (response?.status === 401) {
        window.dispatchEvent(
          new CustomEvent('aide:unauthorized', { detail: '登录已过期，请重新登录' }),
        )
        return
      }
      if (!response?.ok) return
      const created = ChatTopic.parse(await response.json())
      await topicsQuery.refetch()
      selectTopic(created.id)
    } finally {
      setCreatingTopic(false)
    }
  }

  async function handleRenameTopic(topicId: number) {
    const trimmed = renameDraft.trim()
    if (!trimmed) return
    const response = await fetch(`/api/private/chat/topics/${topicId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: trimmed }),
    }).catch(() => null)
    if (response?.status === 401) {
      window.dispatchEvent(
        new CustomEvent('aide:unauthorized', { detail: '登录已过期，请重新登录' }),
      )
      return
    }
    if (response?.ok) {
      setRenamingTopic(null)
      setRenameDraft('')
      await topicsQuery.refetch()
    }
  }

  async function handleDeleteTopic(topicId: number) {
    const response = await fetch(`/api/private/chat/topics/${topicId}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
    }).catch(() => null)
    if (response?.status === 401) {
      window.dispatchEvent(
        new CustomEvent('aide:unauthorized', { detail: '登录已过期，请重新登录' }),
      )
      return
    }
    if (response?.ok) {
      client.removeQueries({ queryKey: ['chat', topicId] })
      if (activeTopic === topicId) selectTopic(MAIN_TOPIC_ID)
      await topicsQuery.refetch()
    }
  }

  function handleGlobalSearch() {
    setMobileThreadsOpen(false)
    if (view !== '主对话') {
      setView('主对话')
      location.hash = activeTopic === MAIN_TOPIC_ID ? 'chat' : `topic-${activeTopic}`
    }
    setTimeout(() => {
      searchInputRef.current?.focus()
    }, 40)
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
    setVerifiedNotice(null)
    await session.refetch()
  }

  if (!profile) {
    return (
      <main className="auth-shell">
        <div className="auth-brand">
          <h1>Aide</h1>
          <div className="auth-tagline">单用户自托管 · 通用私人助手</div>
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
              ? '输入本机私人空间密码继续访问你的主对话、独立话题、委托与记忆。'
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

  const isMainChatActive = view === '主对话' && activeTopic === MAIN_TOPIC_ID

  return (
    <div
      className={
        'workspace-shell' +
        (sidebarCollapsed ? ' sidebar-collapsed' : '') +
        (activeArtifact ? ' artifact-drawer-open' : '')
      }
    >
      <aside className="app-sidebar" aria-label="全局导航侧栏">
        <div className="sidebar-brand-row">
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

          <div className="sidebar-header-tools">
            {sideThreads.length > 0 && (
              <button
                type="button"
                className="quiet btn-sm mobile-threads-toggle"
                aria-expanded={mobileThreadsOpen}
                aria-label="展开独立话题列表"
                onClick={() => setMobileThreadsOpen((open) => !open)}
              >
                话题 ({sideThreads.length})
              </button>
            )}
            <button
              type="button"
              className="ghost btn-sm sidebar-collapse-toggle"
              aria-label={sidebarCollapsed ? '展开侧边栏' : '折叠侧边栏'}
              title={sidebarCollapsed ? '展开侧边栏' : '折叠侧边栏'}
              onClick={() => setSidebarCollapsed((c) => !c)}
            >
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="3" y="4" width="18" height="16" rx="2.5" />
                <line x1="9" y1="4" x2="9" y2="20" />
              </svg>
            </button>
          </div>
        </div>

        <nav className="primary-nav" aria-label="主导航">
          <div className="sidebar-primary-group">
            <button
              type="button"
              className={isMainChatActive ? 'nav-tab active' : 'nav-tab quiet'}
              aria-current={isMainChatActive ? 'page' : undefined}
              title="主对话"
              onClick={() => selectTopic(MAIN_TOPIC_ID)}
            >
              <svg
                width="19"
                height="19"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinejoin="round"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <path d="M21 11a9 8 0 0 1-9 8q-2 0-4-.7L3 21l1.6-5.5A9 8 0 1 1 21 11ZM8 10h8M8 14h4" />
              </svg>
              <span>主对话</span>
            </button>

            <div className="sidebar-topic-actions">
              <button
                type="button"
                className="quiet new-topic-btn"
                disabled={creatingTopic}
                title="新建独立话题（隔离短期上下文）"
                onClick={() => void handleCreateTopic()}
              >
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M12 5v14M5 12h14" />
                </svg>
                <span>+ 新话题</span>
              </button>
              <button
                type="button"
                className="quiet global-search-trigger"
                aria-label="全局搜索历史"
                title="全局搜索对话历史"
                onClick={handleGlobalSearch}
              >
                <svg
                  width="15"
                  height="15"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.9"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="11" cy="11" r="7" />
                  <path d="m20 20-3.5-3.5" />
                </svg>
              </button>
            </div>
          </div>

          {sideThreads.length > 0 && (
            <div
              className={
                'sidebar-threads-drawer' + (mobileThreadsOpen ? ' is-open' : '')
              }
              role="region"
              aria-label="独立话题列表"
            >
              <small className="sidebar-section-label">独立话题</small>
              <ul className="sidebar-thread-list">
                {sideThreads.map((thread) => {
                  const selected =
                    view === '主对话' && activeTopic === thread.id
                  return (
                    <li key={thread.id} className="sidebar-thread-item">
                      {renamingTopic === thread.id ? (
                        <form
                          className="thread-rename-form"
                          onSubmit={(e) => {
                            e.preventDefault()
                            void handleRenameTopic(thread.id)
                          }}
                        >
                          <input
                            aria-label="重命名话题输入"
                            value={renameDraft}
                            maxLength={80}
                            autoFocus
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === 'Escape') {
                                setRenamingTopic(null)
                                setRenameDraft('')
                              }
                            }}
                          />
                          <button type="submit" className="btn-sm">
                            保存
                          </button>
                          <button
                            type="button"
                            className="quiet btn-sm"
                            onClick={() => {
                              setRenamingTopic(null)
                              setRenameDraft('')
                            }}
                          >
                            取消
                          </button>
                        </form>
                      ) : (
                        <div
                          className={
                            'sidebar-thread-row' + (selected ? ' active' : '')
                          }
                        >
                          <button
                            type="button"
                            className="ghost sidebar-thread-select"
                            aria-current={selected ? 'page' : undefined}
                            title={thread.title}
                            onClick={() => selectTopic(thread.id)}
                          >
                            <span className="thread-title-text">
                              {thread.title}
                            </span>
                          </button>
                          <div className="sidebar-thread-ops">
                            <button
                              type="button"
                              className="ghost thread-op-btn"
                              aria-label={`重命名话题 ${thread.title}`}
                              title="重命名话题"
                              onClick={() => {
                                setRenamingTopic(thread.id)
                                setRenameDraft(thread.title)
                              }}
                            >
                              ✎
                            </button>
                            <button
                              type="button"
                              className="ghost danger-quiet thread-op-btn"
                              aria-label={`删除话题 ${thread.title}`}
                              title="删除话题"
                              onClick={() => void handleDeleteTopic(thread.id)}
                            >
                              ×
                            </button>
                          </div>
                        </div>
                      )}
                    </li>
                  )
                })}
              </ul>
            </div>
          )}

          <div className="sidebar-workspace-group">
            <button
              type="button"
              className={
                view === '委托与产物' ? 'nav-tab active' : 'nav-tab quiet'
              }
              aria-current={view === '委托与产物' ? 'page' : undefined}
              title="委托与产物"
              onClick={() => switchView('委托与产物')}
            >
              <svg
                width="19"
                height="19"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinejoin="round"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <path d="M8 5H5v16h14V5h-3M8 3h8v4H8zM8 14l3 3 5-6" />
              </svg>
              <span>委托与产物</span>
              {activeOrPendingCount > 0 && (
                <span className="nav-count-badge" aria-hidden="true">
                  {activeOrPendingCount}
                </span>
              )}
            </button>

            <button
              type="button"
              className={
                view === '资料与记忆' ? 'nav-tab active' : 'nav-tab quiet'
              }
              aria-current={view === '资料与记忆' ? 'page' : undefined}
              title="资料与记忆"
              onClick={() => switchView('资料与记忆')}
            >
              <svg
                width="19"
                height="19"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinejoin="round"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H19v18H6.5A2.5 2.5 0 0 1 4 18.5v-13ZM4 18.5A2.5 2.5 0 0 1 6.5 16H19M8 7h7M8 11h5" />
              </svg>
              <span>资料与记忆</span>
              {browserPendingCount > 0 && (
                <span className="nav-count-badge" aria-hidden="true">
                  {browserPendingCount}
                </span>
              )}
            </button>
          </div>

          <div className="sidebar-bottom-group">
            <button
              type="button"
              className={view === '设置' ? 'nav-tab active' : 'nav-tab quiet'}
              aria-current={view === '设置' ? 'page' : undefined}
              title="设置"
              onClick={() => switchView('设置')}
            >
              <svg
                width="19"
                height="19"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinejoin="round"
                strokeLinecap="round"
                aria-hidden="true"
              >
                <path d="M3 7h4m4 0h10M3 17h10m4 0h4M7 7a2 2 0 1 0 4 0 2 2 0 1 0-4 0M13 17a2 2 0 1 0 4 0 2 2 0 1 0-4 0" />
              </svg>
              <span>设置</span>
            </button>
          </div>
        </nav>
      </aside>

      <div className="workspace-body">
        <header className="app-topbar">
          <div className="topbar-context-title">
            <strong>
              {view === '主对话' ? activeTopicTitle : view}
            </strong>
          </div>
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
          {view === '主对话' ? (
            <Chat
              topic={activeTopic}
              topicTitle={activeTopicTitle}
              topics={topics}
              onSelectTopic={(nextTopic) => {
                setActiveTopic(nextTopic)
                location.hash =
                  nextTopic === MAIN_TOPIC_ID ? 'chat' : `topic-${nextTopic}`
              }}
              searchInputRef={searchInputRef}
              verifiedNotice={verifiedNotice}
              onDismissVerified={() => setVerifiedNotice(null)}
              origin={origin}
              profile={profile}
              modelConnected={Boolean(modelSummary.data?.model)}
              modelName={modelSummary.data?.model ?? undefined}
              modelBase={modelSummary.data?.base}
              onOpenSettings={(target) => switchView('设置', target)}
              onOpenDelegations={() => switchView('委托与产物')}
              draft={draft}
            />
          ) : view === '委托与产物' ? (
            <DelegationList
              locate={(id) => {
                setOrigin({ id })
                setView('主对话')
                location.hash = 'chat'
              }}
              onStartInChat={() => selectTopic(MAIN_TOPIC_ID)}
            />
          ) : view === '资料与记忆' ? (
            <div className="library-layout">
              <div className="workspace-section-intro">
                <div>
                  <h2>资料与记忆</h2>
                  <span className="card-desc">
                    主对话与所有独立话题默认共享这里的资料库与长期个人记忆（开启顶栏无痕模式时除外）。
                  </span>
                </div>
                <div className="filter-pills">
                  <button
                    type="button"
                    className="quiet preset-chip"
                    onClick={() =>
                      document
                        .getElementById('settings-materials')
                        ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                    }
                  >
                    个人资料与文件
                  </button>
                  <button
                    type="button"
                    className="quiet preset-chip"
                    onClick={() =>
                      document
                        .getElementById('settings-memories')
                        ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                    }
                  >
                    个人记忆
                  </button>
                  <button
                    type="button"
                    className="quiet preset-chip"
                    onClick={() =>
                      document
                        .getElementById('settings-browser')
                        ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                    }
                  >
                    受控浏览器登录态
                  </button>
                </div>
              </div>
              <div id="settings-materials">
                <Materials />
              </div>
              <div id="settings-memories">
                <Memories />
              </div>
              <div id="settings-browser">
                <BrowserProfiles />
              </div>
            </div>
          ) : (
            <div className="settings-layout">
              <aside className="settings-sidebar" aria-label="设置目录">
                <div className="sidebar-card">
                  <strong className="sidebar-heading">设置</strong>
                  <div className="sidebar-links">
                    {(
                      [
                        ['settings-model', '连接模型'],
                        ['settings-profile', '助手身份'],
                        ['settings-channels', '双向消息通道'],
                        ['settings-search', '联网搜索'],
                        ['settings-sandbox', '容器沙盒'],
                        ['settings-notifications', '通知与免打扰'],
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
                  <ModelSettings
                    onInitialVerified={(verifiedModel) => {
                      setVerifiedNotice(`已验证 · ${verifiedModel}`)
                      selectTopic(MAIN_TOPIC_ID)
                    }}
                    onEnterChat={() => selectTopic(MAIN_TOPIC_ID)}
                  />
                  <ProfileSettings
                    profile={profile}
                    onSaved={async () => {
                      await session.refetch()
                    }}
                    onLogout={() => void handleLogout()}
                  />
                </div>
                <ChannelsSettings />
                <SearchSettings />
                <EmbeddingSettings />
                <SandboxSettings />
                <NotificationSettingsCard />
                <div id="settings-diagnostics">
                  <Diagnostics />
                </div>
              </div>
            </div>
          )}
        </main>
      </div>

      {activeArtifact && (
        <ArtifactDrawer
          artifactId={activeArtifact.id}
          initialVersion={activeArtifact.version}
          onClose={() => setActiveArtifact(null)}
        />
      )}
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

function ModelSettings({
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
            const verifiedModel = refreshed.data?.model ?? submittedModel
            if (refreshed.data) {
              setBase(refreshed.data.base)
              setModel(verifiedModel)
            }
            await client.invalidateQueries({ queryKey: ['resources'] })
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
        {data.model && onEnterChat && (
          <button type="button" className="quiet" onClick={onEnterChat}>
            进入主对话
          </button>
        )}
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
  const failed = data?.last?.ok === false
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
          setFeedback({ kind: 'ok', text: '已验证并保存 Tavily 增强密钥' })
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
            (failed ? 'badge-warn' : 'badge-ok')
          }
        >
          {failed
            ? '最近一次搜索失败'
            : data?.configured
              ? '已启用 · Tavily'
              : '默认就绪 · 免配置搜索'}
        </strong>
      </div>
      <div className="search-summary">
        <p className="card-desc">
          {data?.configured
            ? '当前优先通过 Tavily 搜索公开网页并附来源链接；若 Tavily 限流或异常，将自动回退至内置免配置公开网页搜索。'
            : '默认已启用内置免配置公开网页搜索，零额外密钥即可查询最新新闻、攻略与公开动态并附来源链接；也可在下方选填 Tavily 搜索密钥获得更高配额与加速体验。'}
        </p>
        {data?.last && (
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
          placeholder={data?.configured ? '已保存，填写新密钥可替换' : '可选填 tvly-…（不填默认使用免配置搜索）'}
        />
      </label>
      <span className="card-desc">
        只把助手生成的检索词发给搜索服务，不发你的对话原文。可选在{' '}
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
              if (!response?.ok) return setFeedback({ kind: 'error', text: '移除失败，请稍后重试' })
              setFeedback({ kind: 'ok', text: '已移除 Tavily 密钥，已切回默认免配置搜索' })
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

function EmbeddingSettings() {
  const { data, refetch } = useQuery({
    queryKey: ['embedding'],
    queryFn: async () =>
      EmbeddingInfo.parse(await (await fetch('/api/private/embedding')).json()),
  })
  const [reuseMain, setReuseMain] = useState(true)
  const [base, setBase] = useState('')
  const [model, setModel] = useState('')
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<{
    kind: 'ok' | 'error'
    text: string
  } | null>(null)

  useEffect(() => {
    if (!data) return
    setReuseMain(data.configured ? data.reuseMainProvider : true)
    if (data.embeddingBase) setBase(data.embeddingBase)
    if (data.embeddingModel) setModel(data.embeddingModel)
  }, [data?.configured, data?.reuseMainProvider, data?.embeddingBase, data?.embeddingModel])

  const badgeClass = 'status-badge badge-ok'
  const badgeText = !data?.configured
    ? '默认就绪 · 本机免配置语义向量'
    : `云端向量 · ${data.embeddingModel ?? '已启用'}`

  return (
    <form
      id="settings-embedding"
      className="settings-card"
      onSubmit={async (e) => {
        e.preventDefault()
        if (busy || !model.trim()) return
        setBusy(true)
        setFeedback(null)
        try {
          const response = await fetch('/api/private/embedding', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              reuseMainProvider: reuseMain,
              embeddingBase: reuseMain ? undefined : base.trim(),
              embeddingModel: model.trim(),
              embeddingKey: reuseMain ? undefined : key.trim(),
            }),
          }).catch(() => null)
          if (response?.status === 204) {
            setKey('')
            setFeedback({ kind: 'ok', text: '云端向量模型已验证并启用' })
            await refetch()
          } else {
            setFeedback({
              kind: 'error',
              text:
                response?.status === 400
                  ? '请先配置主模型服务，或取消勾选复用并填写独立向量服务地址与密钥'
                  : response?.status === 403
                    ? '向量服务密钥被拒绝，请核对后重试'
                    : response?.status === 422
                      ? '向量服务地址无效：请填写 https:// 地址或本机 127.0.0.1 / localhost'
                      : '无法验证云端向量模型，将继续使用本机语义向量',
            })
          }
        } finally {
          setBusy(false)
        }
      }}
    >
      <div className="card-header-row">
        <h2>记忆语义向量</h2>
        <strong className={badgeClass}>{badgeText}</strong>
      </div>
      <p className="card-desc">
        默认采用本机自然语言词向量与词汇混合检索，无需额外密钥且数据不离机；如需覆盖为 OpenAI 兼容的云端 /embeddings 稠密向量，可在此按需启用，异常时自动回退本机语义向量。
      </p>
      <label className="checkbox-row model-toggle">
        <input
          type="checkbox"
          checked={reuseMain}
          disabled={busy}
          onChange={(e) => {
            setReuseMain(e.target.checked)
            setFeedback(null)
          }}
        />
        <span>复用主模型服务的地址与密钥</span>
      </label>
      {!reuseMain && (
        <label>
          Embedding 接口地址
          <input
            value={base}
            disabled={busy}
            required={!reuseMain}
            onChange={(e) => {
              setBase(e.target.value)
              setFeedback(null)
            }}
            placeholder="https://api.openai.com/v1 或 http://127.0.0.1:11434/v1"
          />
        </label>
      )}
      <label>
        Embedding 模型标识
        <input
          value={model}
          disabled={busy}
          required
          onChange={(e) => {
            setModel(e.target.value)
            setFeedback(null)
          }}
          placeholder="如 text-embedding-3-small 或 nomic-embed-text"
        />
      </label>
      {!reuseMain && (
        <label>
          Embedding 访问凭证
          <input
            type="password"
            autoComplete="off"
            value={key}
            disabled={busy}
            onChange={(e) => {
              setKey(e.target.value)
              setFeedback(null)
            }}
            placeholder={
              data?.configured && !data.reuseMainProvider
                ? '已保存凭证（留空可复用）'
                : '输入 Embedding 访问凭证'
            }
          />
        </label>
      )}
      {feedback && (
        <div
          role={feedback.kind === 'error' ? 'alert' : 'status'}
          className={'inline-feedback ' + feedback.kind}
        >
          {feedback.text}
        </div>
      )}
      <div className="form-actions">
        <button type="submit" disabled={busy || !model.trim()}>
          {busy ? '正在验证…' : '验证并启用云端向量'}
        </button>
        {data?.configured && (
          <button
            type="button"
            className="quiet"
            disabled={busy}
            onClick={async () => {
              const response = await fetch('/api/private/embedding', {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json' },
              }).catch(() => null)
              if (response?.ok) {
                setModel('')
                setKey('')
                setFeedback({ kind: 'ok', text: '已切回本机免配置语义向量' })
                await refetch()
              }
            }}
          >
            切回本机语义向量
          </button>
        )}
      </div>
    </form>
  )
}

function SandboxSettings() {
  const [refreshing, setRefreshing] = useState(false)
  const { data, isError } = useQuery({
    queryKey: ['sandbox-status'],
    queryFn: async () =>
      SandboxStatus.parse(await (await fetch('/api/private/sandbox/status')).json()),
  })
  const client = useQueryClient()

  async function recheck() {
    if (refreshing) return
    setRefreshing(true)
    try {
      const response = await fetch('/api/private/sandbox/status?refresh=1').catch(() => null)
      if (response?.status === 401) {
        window.dispatchEvent(
          new CustomEvent('aide:unauthorized', { detail: '登录已过期，请重新登录' }),
        )
        return
      }
      if (response?.ok) {
        const latest = SandboxStatus.parse(await response.json())
        client.setQueryData(['sandbox-status'], latest)
      }
    } finally {
      setRefreshing(false)
    }
  }

  const badgeClass = !data
    ? 'status-badge badge-muted'
    : data.available
      ? 'status-badge badge-ok'
      : 'status-badge badge-muted'
  const badgeText = !data
    ? isError
      ? '检测失败'
      : '正在检测…'
    : data.available
      ? `已就绪 · ${data.runtime === 'orbstack' ? 'OrbStack' : 'Docker'}`
      : '未启动 · 优雅降级'

  return (
    <section id="settings-sandbox" className="settings-card" aria-label="容器沙盒状态">
      <div className="card-header-row">
        <h2>容器沙盒</h2>
        <strong className={badgeClass}>{badgeText}</strong>
      </div>
      <p className="card-desc">
        {data
          ? data.message
          : '检测本机 Docker 或 OrbStack 容器运行时，用于隔离执行 Python 与 Shell 数据处理脚本。'}
      </p>
      {data && (
        <p className="muted-hint">
          镜像：{data.image}（{data.imageReady ? '本机已缓存' : '按需拉取'}） · 活跃会话容器：
          {data.activeContainers} 个 · 安全隔离：只读挂载 /inputs、受控出网防内网探测、绝不回退宿主机裸跑脚本
        </p>
      )}
      <div className="form-actions">
        <button type="button" className="quiet" disabled={refreshing} onClick={() => void recheck()}>
          {refreshing ? '正在检测…' : '重新检测'}
        </button>
      </div>
    </section>
  )
}
