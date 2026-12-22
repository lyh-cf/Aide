import { AuthScreen } from './AuthScreen.js'
import { SettingsView } from './SettingsView.js'
import { TopicList } from './TopicList.js'
import { useDraft } from './ChatComposer.js'
import { DelegationList, useDelegations } from './Agreement.js'
import { ArtifactDrawer } from './ArtifactDrawer.js'
import { Chat } from './Chat.js'
import { ActivityPulse, ChatToolbar } from './ChatToolbar.js'
import { delegationActivity } from './agreementStatus.js'
import { flash } from './locate.js'
import { useChatTopics } from './useTimeline.js'
import React, { useEffect, useLayoutEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChatTopic, MAIN_TOPIC_ID, Session, ModelInfo, type ModelFailure } from '@aide/contracts'
import { LibraryWorkspace } from './LibraryView.js'
import { useBrowserOverview } from './BrowserProfiles.js'
import { Notifications } from './Notifications.js'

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
  if (hash === '#library' || hash === '#memory') return { view: '资料与记忆', topic: MAIN_TOPIC_ID }
  const topicMatch = /^#topic-(\d+)$/.exec(hash)
  if (topicMatch) {
    const parsed = Number(topicMatch[1])
    if (Number.isInteger(parsed) && parsed > 0) {
      return { view: '主对话', topic: parsed }
    }
  }
  return { view: '主对话', topic: MAIN_TOPIC_ID }
}

export function Account({ statusBadge }: { statusBadge: React.ReactNode }) {
  const initialRoute = routeFromHash(location.hash)
  const [view, setView] = useState<ViewName>(initialRoute.view)
  const [activeTopic, setActiveTopic] = useState<number>(initialRoute.topic)
  const [origin, setOrigin] = useState<{ id: string; term?: string } | null>(null)
  const [target, setTarget] = useState<string>()
  const [activeArtifact, setActiveArtifact] = useState<{
    id: string
    version?: number
  } | null>(null)
  const [verifiedNotice, setVerifiedNotice] = useState<string | null>(null)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [mobileThreadsOpen, setMobileThreadsOpen] = useState(false)
  const [creatingTopic, setCreatingTopic] = useState(false)
  const [authNote, setAuthNote] = useState('')
  const [theme, setTheme] = useState<ThemeMode>(() => {
    try {
      const saved = localStorage.getItem('aide-theme')
      return saved === 'light' || saved === 'dark' ? saved : 'auto'
    } catch {
      return 'auto'
    }
  })
  const client = useQueryClient()

  function openOrigin(id: string, topic = MAIN_TOPIC_ID) {
    const hash = topic === MAIN_TOPIC_ID ? '#chat' : `#topic-${topic}`
    // Keep this explicit jump separate from Back/Forward, which have no pending target.
    if (location.hash !== hash) history.pushState(null, '', hash)
    setView('主对话')
    setActiveTopic(topic)
    setOrigin({ id })
  }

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
          detail.target === 'settings-library' ||
          detail.target === 'settings-memories' ||
          detail.target === 'settings-browser'
            ? '资料与记忆'
            : normalizeViewName(detail.view)
        if (detail.target) {
          switchView(nextView, detail.target)
          return
        }
        if (detail.origin) return openOrigin(detail.origin, detail.topic)
        setView(nextView)
        if (typeof detail.topic === 'number' && detail.topic > 0) {
          setActiveTopic(detail.topic)
        }
      }
    }
    const onHash = () => {
      const next = routeFromHash(location.hash)
      setOrigin(null)
      setView(next.view)
      if (next.view === '主对话') setActiveTopic(next.topic)
    }
    const onOpenArtifact = (event: Event) => {
      const detail = (event as CustomEvent<{ id?: string; version?: number } | null>).detail
      if (detail?.id) {
        setActiveArtifact({ id: detail.id, version: detail.version })
      }
    }
    const onRemoved = (event: Event) => {
      const id = (event as CustomEvent<string>).detail
      setActiveArtifact((current) => (current?.id === id ? null : current))
    }
    window.addEventListener('aide:artifact-removed', onRemoved)
    window.addEventListener('aide:view', onView)
    window.addEventListener('aide:open-artifact', onOpenArtifact)
    window.addEventListener('hashchange', onHash)
    return () => {
      window.removeEventListener('aide:artifact-removed', onRemoved)
      window.removeEventListener('aide:view', onView)
      window.removeEventListener('aide:open-artifact', onOpenArtifact)
      window.removeEventListener('hashchange', onHash)
    }
  }, [])

  const session = useQuery({
    queryKey: ['session'],
    queryFn: async () => Session.parse(await (await fetch('/api/session')).json()),
  })

  const signedIn = Boolean(session.data?.profile)
  const topicsQuery = useChatTopics(signedIn)
  const topics = topicsQuery.data ?? []
  const sideThreads = topics.filter((t) => t.kind === 'thread')
  const currentTopicEntry = topics.find((t) => t.id === activeTopic)
  const activeTopicTitle = activeTopic === MAIN_TOPIC_ID ? '主对话' : currentTopicEntry?.title || '新话题'

  const assistantName = session.data?.profile?.name?.trim() || 'Aide'
  useEffect(() => {
    const label = view === '主对话' && activeTopic !== MAIN_TOPIC_ID ? activeTopicTitle : view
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
      const message = (event as CustomEvent<string>).detail || '登录已过期，请重新登录'
      setAuthNote(message)
      void client.invalidateQueries({ queryKey: ['session'] })
    }
    window.addEventListener('aide:unauthorized', handler)
    return () => window.removeEventListener('aide:unauthorized', handler)
  }, [client])

  const draft = useDraft(signedIn)
  const delegationsSummary = useDelegations(signedIn)
  const browserSummary = useBrowserOverview(signedIn)
  useLayoutEffect(() => {
    if (!target) return
    const node = document.getElementById(target)
    if (!node) return
    node.scrollIntoView({ block: 'start' })
    if (node.hasAttribute('tabindex')) {
      node.focus({ preventScroll: true })
      flash(node)
    }
    setTarget(undefined)
  }, [target, view, activeTopic, delegationsSummary.data])

  const data = session.data
  if (!data) return null
  const profile = data.profile
  const browserPendingCount = browserSummary.data?.sites.filter((s) => s.pendingReminder).length ?? 0
  const activity = delegationActivity(delegationsSummary.data)
  const activeOrPendingCount = activity.running.length + activity.decisions.length

  function selectTopic(topicId: number) {
    setOrigin(null)
    setVerifiedNotice(null)
    setTarget(undefined)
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
    setTarget(targetId)
    if (!targetId) window.scrollTo({ top: 0, behavior: 'instant' })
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
        window.dispatchEvent(new CustomEvent('aide:unauthorized', { detail: '登录已过期，请重新登录' }))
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

  if (!profile)
    return (
      <AuthScreen
        initialized={data.initialized}
        notice={authNote}
        statusBadge={statusBadge}
        onSuccess={async () => {
          if (!data.initialized) switchView('设置')
          await session.refetch()
          setAuthNote('')
        }}
      />
    )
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

  const isChat = view === '主对话'
  const isMainChatActive = isChat && activeTopic === MAIN_TOPIC_ID
  const modelLabel = !modelSummary.data?.model
    ? '去配置模型'
    : modelSummary.data.failure
      ? `模型：${failureLabels[modelSummary.data.failure.kind]}`
      : `模型：${modelSummary.data.model}`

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
                话题<span> ({sideThreads.length})</span>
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
              aria-label="主对话"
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
                aria-label="新话题"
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
                <span>新话题</span>
              </button>
            </div>
          </div>

          {sideThreads.length > 0 && (
            <TopicList
              sideThreads={sideThreads}
              mobileThreadsOpen={mobileThreadsOpen}
              activeTopic={view === '主对话' ? activeTopic : undefined}
              selectTopic={selectTopic}
              refresh={topicsQuery.refetch}
            />
          )}

          <div className="sidebar-workspace-group">
            <button
              type="button"
              className={view === '委托与产物' ? 'nav-tab active' : 'nav-tab quiet'}
              aria-current={view === '委托与产物' ? 'page' : undefined}
              aria-label="委托与产物"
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
              className={view === '资料与记忆' ? 'nav-tab active' : 'nav-tab quiet'}
              aria-current={view === '资料与记忆' ? 'page' : undefined}
              aria-label="资料与记忆"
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
              aria-label="设置"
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
          <div className="topbar-context">
            <div className="topbar-context-title">
              <strong>{isChat ? activeTopicTitle : view}</strong>
            </div>
            {isChat && !isMainChatActive && (
              <span className="topic-context-pill">独立话题<span> · 独立上下文</span></span>
            )}
            {isChat && <ActivityPulse {...activity} />}
            {isMainChatActive && verifiedNotice && (
              <span className="status-badge badge-ok verified-toast-pill" role="status">
                <span>{verifiedNotice}</span>
                <button type="button" className="ghost btn-xs" aria-label="关闭模型验证提示"
                  onClick={() => setVerifiedNotice(null)}>×</button>
              </span>
            )}
          </div>
          <div className="topbar-actions">
            {isChat && (
              <ChatToolbar
                topics={topics}
                temporary={draft.temporary}
                setTemporary={draft.setTemporary}
                locate={(id, term) => setOrigin({ id, term })}
              />
            )}
            <button
              type="button"
              className={
                modelSummary.data?.model && !modelSummary.data.failure
                  ? 'quiet topbar-chip model-ready'
                  : 'quiet topbar-chip model-missing'
              }
              aria-label={modelLabel}
              title={modelSummary.data?.failure?.message ?? modelLabel}
              onClick={() => switchView('设置', 'settings-model')}
            >
              <span>{modelLabel}</span>
            </button>
            <button
              type="button"
              className="quiet topbar-chip appearance-chip"
              aria-label={themeText[theme]}
              title={themeText[theme]}
              onClick={() => setTheme(nextTheme[theme])}
            >
              <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
                <circle cx="12" cy="12" r="9" />
                <path d="M12 3a9 9 0 0 0 0 18Z" fill="currentColor" />
              </svg>
              <span>{themeText[theme]}</span>
            </button>
            <Notifications />
          </div>
        </header>

        <main className="workspace-main">
          {view === '主对话' ? (
            <Chat
              topic={activeTopic}
              activity={activity}
              onSelectTopic={(nextTopic) => {
                setActiveTopic(nextTopic)
                location.hash = nextTopic === MAIN_TOPIC_ID ? 'chat' : `topic-${nextTopic}`
              }}
              origin={origin}
              onOriginConsumed={() => setOrigin(null)}
              profile={profile}
              modelConnected={Boolean(modelSummary.data?.model)}
              modelName={modelSummary.data?.model ?? undefined}
              modelBase={modelSummary.data?.base}
              onOpenSettings={(target) => switchView('设置', target)}
              draft={draft}
            />
          ) : view === '委托与产物' ? (
            <DelegationList
              locate={openOrigin}
              onStartInChat={() => selectTopic(MAIN_TOPIC_ID)}
            />
          ) : view === '资料与记忆' ? (
            <LibraryWorkspace />
          ) : (
            <SettingsView
              profile={profile}
              onVerified={(model) => {
                selectTopic(MAIN_TOPIC_ID)
                setVerifiedNotice('已验证 · ' + model)
              }}
              onEnterChat={() => selectTopic(MAIN_TOPIC_ID)}
              onSaved={async () => {
                await session.refetch()
              }}
              onLogout={() => void handleLogout()}
            />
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
