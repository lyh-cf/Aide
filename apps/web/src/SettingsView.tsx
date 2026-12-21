import React, { useState, useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { EmbeddingInfo, Profile, SandboxStatus, SearchInfo } from '@aide/contracts'
import { formatDayTime } from './time.js'
import { ModelSettingsCard } from './ModelSettingsCard.js'
import { NotificationSettingsCard } from './Notifications.js'
import { Diagnostics } from './Diagnostics.js'
import { ChannelsSettings } from './ChannelsSettings.js'
import './settings.css'

export function SettingsView({
  profile,
  onSaved,
  onLogout,
  onVerified,
  onEnterChat,
}: {
  profile: typeof Profile._output
  onSaved: () => Promise<void>
  onLogout: () => void
  onVerified: (model: string) => void
  onEnterChat: () => void
}) {
  return (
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
                ['settings-embedding', '语义向量'],
                ['settings-sandbox', '容器沙盒'],
                ['settings-backup', '备份与恢复'],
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
                  if (id === 'settings-diagnostics') node?.querySelector('details')?.setAttribute('open', '')
                  node?.scrollIntoView({ block: 'start' })
                  node?.querySelector<HTMLElement>('input,summary')?.focus({ preventScroll: true })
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
          <ModelSettingsCard onInitialVerified={onVerified} onEnterChat={onEnterChat} />
          <ProfileSettings profile={profile} onSaved={onSaved} onLogout={onLogout} />
        </div>
        <ChannelsSettings />
        <SearchSettings />
        <EmbeddingSettings />
        <SandboxSettings />
        <NotificationSettingsCard />
        <BackupSettings />
        <div id="settings-diagnostics">
          <Diagnostics />
        </div>
      </div>
    </div>
  )
}

function BackupSettings() {
  return (
    <section id="settings-backup" className="settings-card" aria-label="备份与恢复">
      <h2>备份与恢复</h2>
      <p className="card-desc">
        在运行 Aide
        的电脑上，从项目目录执行命令。备份包含对话、记忆、资料和产物，请妥善保管。密钥和浏览器登录状态需重新配置。
      </p>
      <details>
        <summary>查看本机命令</summary>
        <p>使用与服务相同的 AIDE_HOME，指定新的备份目录。</p>
        <code>npm run backup -- ./aide-backup</code>
        <p>恢复到新目录，检查完成后再切换数据目录。</p>
        <code>npm run restore -- ./aide-backup ./aide-restored</code>
      </details>
    </section>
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
          aria-label="回答要求"
          aria-describedby="answer-guidance"
          rows={4}
          maxLength={3000}
          value={instructions}
          placeholder="例如：先给结论再展开；默认用中文；技术问题附可运行的示例（可选）"
          onChange={(e) => {
            setInstructions(e.target.value)
            setFeedback(null)
          }}
        />
        <small id="answer-guidance" className="muted-hint">对话和后台执行都会遵守。某次对话里的明确要求和委托约定优先于这里。</small>
      </label>

      {feedback && (
        <div role={feedback.kind === 'error' ? 'alert' : 'status'} className={'inline-feedback ' + feedback.kind}>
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

function SearchSettings() {
  const { data, refetch } = useQuery({
    queryKey: ['search'],
    queryFn: async () => SearchInfo.parse(await (await fetch('/api/private/search')).json()),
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
        <strong className={'status-badge ' + (failed ? 'badge-warn' : 'badge-ok')}>
          {failed ? '最近一次搜索失败' : data?.configured ? '已启用 · Tavily' : '默认就绪 · 免配置搜索'}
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
        <div role={feedback.kind === 'error' ? 'alert' : 'status'} className={'inline-feedback ' + feedback.kind}>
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
    queryFn: async () => EmbeddingInfo.parse(await (await fetch('/api/private/embedding')).json()),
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
        默认采用本机自然语言词向量与词汇混合检索，无需额外密钥且数据不离机；如需覆盖为 OpenAI 兼容的云端 /embeddings
        稠密向量，可在此按需启用，异常时自动回退本机语义向量。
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
              data?.configured && !data.reuseMainProvider ? '已保存凭证（留空可复用）' : '输入 Embedding 访问凭证'
            }
          />
        </label>
      )}
      {feedback && (
        <div role={feedback.kind === 'error' ? 'alert' : 'status'} className={'inline-feedback ' + feedback.kind}>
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
    queryFn: async () => SandboxStatus.parse(await (await fetch('/api/private/sandbox/status')).json()),
  })
  const client = useQueryClient()

  async function recheck() {
    if (refreshing) return
    setRefreshing(true)
    try {
      const response = await fetch('/api/private/sandbox/status?refresh=1').catch(() => null)
      if (response?.status === 401) {
        window.dispatchEvent(new CustomEvent('aide:unauthorized', { detail: '登录已过期，请重新登录' }))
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
        {data ? data.message : '检测本机 Docker 或 OrbStack 容器运行时，用于隔离执行 Python 与 Shell 数据处理脚本。'}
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
