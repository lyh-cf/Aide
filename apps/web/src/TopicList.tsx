import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ChatTopic, MAIN_TOPIC_ID } from '@aide/contracts'
export function TopicList({
  sideThreads,
  mobileThreadsOpen,
  activeTopic,
  selectTopic,
  refresh,
}: {
  sideThreads: (typeof ChatTopic._output)[]
  mobileThreadsOpen: boolean
  activeTopic?: number
  selectTopic: (topicId: number) => void
  refresh: () => Promise<unknown>
}) {
  const client = useQueryClient()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [renamingTopic, setRenamingTopic] = useState<number | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  function cancelRename() {
    setRenamingTopic(null)
    setRenameDraft('')
  }
  useEffect(() => {
    if (renamingTopic === null) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return
      if (event.target instanceof Element && event.target.closest('.app-sidebar')) cancelRename()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [renamingTopic])

  async function handleRenameTopic(topicId: number) {
    const trimmed = renameDraft.trim()
    if (!trimmed) return
    if (busy) return
    setBusy(true)
    setError('')
    const response = await fetch(`/api/private/chat/topics/${topicId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: trimmed }),
    }).catch(() => null)
    setBusy(false)
    if (!response?.ok) {
      setError(
        response?.status === 409
          ? '该话题下有关联的后台委托，请先在「委托与产物」中删除对应委托。'
          : '未能更新话题，请稍后重试',
      )
    }
    if (response?.status === 401) {
      window.dispatchEvent(new CustomEvent('aide:unauthorized', { detail: '登录已过期，请重新登录' }))
      return
    }
    if (response?.ok) {
      cancelRename()
      await refresh()
    }
  }

  async function handleDeleteTopic(topicId: number) {
    if (busy) return
    setBusy(true)
    setError('')
    const response = await fetch(`/api/private/chat/topics/${topicId}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
    }).catch(() => null)
    setBusy(false)
    if (!response?.ok) {
      setError(
        response?.status === 409
          ? '该话题下有关联的后台委托，请先在「委托与产物」中删除对应委托。'
          : '未能更新话题，请稍后重试',
      )
    }
    if (response?.status === 401) {
      window.dispatchEvent(new CustomEvent('aide:unauthorized', { detail: '登录已过期，请重新登录' }))
      return
    }
    if (response?.ok) {
      client.removeQueries({ queryKey: ['chat', topicId] })
      if (activeTopic === topicId) selectTopic(MAIN_TOPIC_ID)
      await refresh()
    }
  }

  return (
    <div
      className={'sidebar-threads-drawer' + (mobileThreadsOpen ? ' is-open' : '')}
      role="region"
      aria-label="独立话题列表"
    >
      <small className="sidebar-section-label">独立话题</small>
      {error && <small role="alert">{error}</small>}
      <ul className="sidebar-thread-list">
        {sideThreads.map((thread) => {
          const selected = activeTopic === thread.id
          return (
            <li key={thread.id} className="sidebar-thread-item">
              {renamingTopic === thread.id ? (
                <form
                  className="thread-rename-form"
                  aria-label="重命名话题"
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
                  />
                  <button type="submit" disabled={busy || !renameDraft.trim()} className="btn-sm">
                    保存
                  </button>
                  <button
                    type="button"
                    className="quiet btn-sm"
                    onClick={cancelRename}
                  >
                    取消
                  </button>
                </form>
              ) : (
                <div className={'sidebar-thread-row' + (selected ? ' active' : '')}>
                  <button
                    type="button"
                    className="ghost sidebar-thread-select"
                    aria-current={selected ? 'page' : undefined}
                    title={thread.title}
                    aria-label={'打开话题 ' + thread.title}
                    onClick={() => selectTopic(thread.id)}
                  >
                    <span className="thread-title-text">{thread.title}</span>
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
                      disabled={busy}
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
  )
}
