import React, { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  ChannelsOverview,
  ChannelTestResult,
  DEFAULT_FEISHU_API_BASE,
  DEFAULT_TELEGRAM_API_BASE,
  normalizeChannelApiBase,
  type FeishuChannelStatus,
  type TelegramChannelStatus,
} from '@aide/contracts'
import { formatDayTime } from './time.js'

function parseIdList(raw: string): string[] {
  return raw
    .split(/[\s,，;；]+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

function notifyUnauthorized() {
  window.dispatchEvent(
    new CustomEvent('aide:unauthorized', {
      detail: '登录已过期，请重新登录',
    }),
  )
}

function feishuBadgeLabel(status: FeishuChannelStatus): {
  text: string
  className: string
} {
  if (!status.enabled) {
    return { text: '未启用', className: 'status-badge badge-muted' }
  }
  if (status.state === 'online') {
    return { text: '长连接在线', className: 'status-badge badge-ok' }
  }
  if (status.state === 'error') {
    return { text: '连接异常', className: 'status-badge badge-warn' }
  }
  return { text: '正在建立长连接…', className: 'status-badge badge-muted' }
}

function telegramBadgeLabel(status: TelegramChannelStatus): {
  text: string
  className: string
} {
  if (!status.enabled) {
    return { text: '未启用', className: 'status-badge badge-muted' }
  }
  if (status.state === 'online') {
    const botTag = status.botUsername
      ? ` (${status.botUsername.startsWith('@') ? status.botUsername : `@${status.botUsername}`})`
      : ''
    return { text: `轮询在线${botTag}`, className: 'status-badge badge-ok' }
  }
  if (status.state === 'error') {
    return { text: '连接异常', className: 'status-badge badge-warn' }
  }
  return { text: '正在连接轮询…', className: 'status-badge badge-muted' }
}

export function ChannelsSettings() {
  const channelsQuery = useQuery({
    queryKey: ['channels'],
    gcTime: 0,
    queryFn: async () => {
      const response = await fetch('/api/private/channels')
      if (response.status === 401) {
        notifyUnauthorized()
        throw Error('会话已失效')
      }
      if (!response.ok) throw Error('无法读取消息通道状态')
      return ChannelsOverview.parse(await response.json())
    },
  })

  const data = channelsQuery.data

  const [feishuBase, setFeishuBase] = useState(DEFAULT_FEISHU_API_BASE)
  const [feishuAppId, setFeishuAppId] = useState('')
  const [feishuSecret, setFeishuSecret] = useState('')
  const [feishuOpenIds, setFeishuOpenIds] = useState('')
  const [feishuBusy, setFeishuBusy] = useState(false)
  const [feishuNote, setFeishuNote] = useState<{
    kind: 'ok' | 'error'
    text: string
  } | null>(null)

  const [telegramBase, setTelegramBase] = useState(DEFAULT_TELEGRAM_API_BASE)
  const [telegramToken, setTelegramToken] = useState('')
  const [telegramChatIds, setTelegramChatIds] = useState('')
  const [telegramBusy, setTelegramBusy] = useState(false)
  const [telegramNote, setTelegramNote] = useState<{
    kind: 'ok' | 'error'
    text: string
  } | null>(null)
  const [pairingBusy, setPairingBusy] = useState(false)

  const feishuIdsJoined = data?.feishu.allowedOpenIds.join(', ') ?? ''
  useEffect(() => {
    if (!data) return
    setFeishuBase(data.feishu.apiBase || DEFAULT_FEISHU_API_BASE)
    setFeishuAppId(data.feishu.appId || '')
    setFeishuOpenIds(feishuIdsJoined)
  }, [data?.feishu.apiBase, data?.feishu.appId, feishuIdsJoined])

  const telegramIdsJoined = data?.telegram.allowedChatIds.join(', ') ?? ''
  useEffect(() => {
    if (!data) return
    setTelegramBase(data.telegram.apiBase || DEFAULT_TELEGRAM_API_BASE)
    setTelegramChatIds(telegramIdsJoined)
  }, [data?.telegram.apiBase, telegramIdsJoined])

  if (!data) {
    return (
      <section id="settings-channels" className="settings-card">
        <h2>双向消息通道（飞书 / Telegram）</h2>
        <span className="card-desc">正在读取通道状态…</span>
      </section>
    )
  }

  const normalizedFeishuBase = normalizeChannelApiBase(feishuBase)
  const canReuseFeishuSecret =
    data.feishu.configured &&
    feishuAppId.trim() === data.feishu.appId &&
    normalizedFeishuBase === data.feishu.apiBase

  const normalizedTelegramBase = normalizeChannelApiBase(telegramBase)
  const canReuseTelegramToken =
    data.telegram.configured && normalizedTelegramBase === data.telegram.apiBase

  const fsBadge = feishuBadgeLabel(data.feishu)
  const tgBadge = telegramBadgeLabel(data.telegram)

  async function handleFeishuTest() {
    if (feishuBusy) return
    if (!normalizedFeishuBase) {
      setFeishuNote({
        kind: 'error',
        text: '飞书服务地址无效，请填写 https:// 服务地址或本机 127.0.0.1 / localhost 测试地址',
      })
      return
    }
    if (!feishuAppId.trim() || (!feishuSecret.trim() && !canReuseFeishuSecret)) {
      setFeishuNote({
        kind: 'error',
        text: '请先填写飞书 App ID 与 App Secret',
      })
      return
    }
    setFeishuBusy(true)
    setFeishuNote(null)
    try {
      const response = await fetch('/api/private/channels/feishu/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          apiBase: feishuBase.trim(),
          appId: feishuAppId.trim(),
          ...(feishuSecret.trim() ? { appSecret: feishuSecret.trim() } : {}),
        }),
      }).catch(() => null)
      if (response?.status === 401) {
        notifyUnauthorized()
        return
      }
      if (!response) {
        setFeishuNote({ kind: 'error', text: '无法连接本地服务，请稍后重试' })
        return
      }
      const parsed = ChannelTestResult.safeParse(await response.json().catch(() => null))
      setFeishuNote({
        kind: response.ok && parsed.success && parsed.data.ok ? 'ok' : 'error',
        text: parsed.success ? parsed.data.message : '飞书连接测试失败',
      })
    } finally {
      setFeishuBusy(false)
    }
  }

  async function handleFeishuSave(nextEnabled: boolean) {
    if (feishuBusy) return
    if (!normalizedFeishuBase) {
      setFeishuNote({
        kind: 'error',
        text: '飞书服务地址无效，请填写 https:// 服务地址或本机 127.0.0.1 / localhost 测试地址',
      })
      return
    }
    if (nextEnabled && (!feishuAppId.trim() || (!feishuSecret.trim() && !canReuseFeishuSecret))) {
      setFeishuNote({
        kind: 'error',
        text: '启用飞书长连接时请填写 App ID 与 App Secret',
      })
      return
    }
    setFeishuBusy(true)
    setFeishuNote(null)
    try {
      const response = await fetch('/api/private/channels/feishu', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: nextEnabled,
          apiBase: feishuBase.trim(),
          appId: feishuAppId.trim(),
          ...(feishuSecret.trim() ? { appSecret: feishuSecret.trim() } : {}),
          allowedOpenIds: parseIdList(feishuOpenIds),
        }),
      }).catch(() => null)
      if (response?.status === 401) {
        notifyUnauthorized()
        return
      }
      if (response?.ok) {
        setFeishuSecret('')
        await channelsQuery.refetch()
        setFeishuNote({
          kind: 'ok',
          text: nextEnabled ? '飞书长连接已启用并保存' : '飞书通道已停用',
        })
      } else {
        const err = (await response?.json().catch(() => null)) as { message?: string } | null
        setFeishuNote({
          kind: 'error',
          text: err?.message || '保存飞书配置失败，请检查凭证或网络',
        })
      }
    } finally {
      setFeishuBusy(false)
    }
  }

  async function handleFeishuClear() {
    if (feishuBusy) return
    setFeishuBusy(true)
    setFeishuNote(null)
    try {
      const response = await fetch('/api/private/channels/feishu', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
      }).catch(() => null)
      if (response?.status === 401) {
        notifyUnauthorized()
        return
      }
      if (response?.ok) {
        setFeishuSecret('')
        setFeishuAppId('')
        setFeishuOpenIds('')
        await channelsQuery.refetch()
        setFeishuNote({ kind: 'ok', text: '已清除飞书凭证与配对记录' })
      }
    } finally {
      setFeishuBusy(false)
    }
  }

  async function handleTelegramTest() {
    if (telegramBusy) return
    if (!normalizedTelegramBase) {
      setTelegramNote({
        kind: 'error',
        text: 'Telegram 服务地址无效，请填写 https:// 服务地址或本机 127.0.0.1 / localhost 测试地址',
      })
      return
    }
    if (!telegramToken.trim() && !canReuseTelegramToken) {
      setTelegramNote({
        kind: 'error',
        text: '请先填写 Telegram Bot Token',
      })
      return
    }
    setTelegramBusy(true)
    setTelegramNote(null)
    try {
      const response = await fetch('/api/private/channels/telegram/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          apiBase: telegramBase.trim(),
          ...(telegramToken.trim() ? { botToken: telegramToken.trim() } : {}),
        }),
      }).catch(() => null)
      if (response?.status === 401) {
        notifyUnauthorized()
        return
      }
      if (!response) {
        setTelegramNote({ kind: 'error', text: '无法连接本地服务，请稍后重试' })
        return
      }
      const parsed = ChannelTestResult.safeParse(await response.json().catch(() => null))
      setTelegramNote({
        kind: response.ok && parsed.success && parsed.data.ok ? 'ok' : 'error',
        text: parsed.success ? parsed.data.message : 'Telegram 连接测试失败',
      })
    } finally {
      setTelegramBusy(false)
    }
  }

  async function handleTelegramSave(nextEnabled: boolean) {
    if (telegramBusy) return
    if (!normalizedTelegramBase) {
      setTelegramNote({
        kind: 'error',
        text: 'Telegram 服务地址无效，请填写 https:// 服务地址或本机 127.0.0.1 / localhost 测试地址',
      })
      return
    }
    if (nextEnabled && !telegramToken.trim() && !canReuseTelegramToken) {
      setTelegramNote({
        kind: 'error',
        text: '启用 Telegram 长轮询时请填写 Bot Token',
      })
      return
    }
    setTelegramBusy(true)
    setTelegramNote(null)
    try {
      const response = await fetch('/api/private/channels/telegram', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: nextEnabled,
          apiBase: telegramBase.trim(),
          ...(telegramToken.trim() ? { botToken: telegramToken.trim() } : {}),
          allowedChatIds: parseIdList(telegramChatIds),
        }),
      }).catch(() => null)
      if (response?.status === 401) {
        notifyUnauthorized()
        return
      }
      if (response?.ok) {
        setTelegramToken('')
        await channelsQuery.refetch()
        setTelegramNote({
          kind: 'ok',
          text: nextEnabled ? 'Telegram 长轮询已启用并保存' : 'Telegram 通道已停用',
        })
      } else {
        const err = (await response?.json().catch(() => null)) as { message?: string } | null
        setTelegramNote({
          kind: 'error',
          text: err?.message || '保存 Telegram 配置失败，请检查 Token 或网络',
        })
      }
    } finally {
      setTelegramBusy(false)
    }
  }

  async function handleTelegramClear() {
    if (telegramBusy) return
    setTelegramBusy(true)
    setTelegramNote(null)
    try {
      const response = await fetch('/api/private/channels/telegram', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
      }).catch(() => null)
      if (response?.status === 401) {
        notifyUnauthorized()
        return
      }
      if (response?.ok) {
        setTelegramToken('')
        setTelegramChatIds('')
        await channelsQuery.refetch()
        setTelegramNote({ kind: 'ok', text: '已清除 Telegram 令牌与配对记录' })
      }
    } finally {
      setTelegramBusy(false)
    }
  }

  async function handleRotatePairingCode() {
    if (pairingBusy) return
    setPairingBusy(true)
    try {
      const response = await fetch('/api/private/channels/pairing-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      }).catch(() => null)
      if (response?.status === 401) {
        notifyUnauthorized()
        return
      }
      if (response?.ok) {
        await channelsQuery.refetch()
      }
    } finally {
      setPairingBusy(false)
    }
  }

  const showPairingBanner =
    data.feishu.allowedOpenIds.length === 0 || data.telegram.allowedChatIds.length === 0

  return (
    <section id="settings-channels" className="settings-card">
      <div className="card-header-row">
        <div>
          <h2>双向消息通道（飞书 / Telegram）</h2>
          <span className="card-desc">
            免公网 IP 与内网穿透：手机端私聊消息、图片、文档及后台巡检报告与桌面「主对话」双向实时同步。凭证仅存于本机{' '}
            <code>channels.secret</code>，自动排除在备份包之外。
          </span>
        </div>
        {data.queuedCount > 0 && (
          <strong className="status-badge badge-ok">
            队列处理中 · {data.queuedCount}
          </strong>
        )}
      </div>

      {showPairingBanner && (
        <div className="card-header-row channel-pairing-banner" role="region" aria-label="主人安全配对码">
          <div>
            <strong>
              主人安全配对码：<code aria-label="通道配对码">{data.pairingCode}</code>
            </strong>
            <small className="muted-hint" style={{ display: 'block' }}>
              当授权名单为空时，请在飞书或 Telegram 私聊发送 <code>/pair {data.pairingCode}</code>{' '}
              完成唯一主人绑定；未携带配对码的陌生私聊将被直接拦截。
            </small>
          </div>
          <button
            type="button"
            className="quiet"
            disabled={pairingBusy}
            onClick={() => void handleRotatePairingCode()}
          >
            {pairingBusy ? '刷新中…' : '刷新配对码'}
          </button>
        </div>
      )}

      <div className="channels-grid">
        <form
          className="channel-panel"
          aria-label="飞书机器人配置"
          onSubmit={(e) => {
            e.preventDefault()
            void handleFeishuSave(true)
          }}
        >
          <div className="card-header-row">
            <div>
              <h3>飞书机器人（官方长连接）</h3>
              <small className="muted-hint">
                使用飞书开放平台自建应用 WebSocket 官方长连接，支持文字、富文本、图片、文件与产物回传。
              </small>
            </div>
            <strong aria-label="飞书通道状态" className={fsBadge.className}>
              {fsBadge.text}
            </strong>
          </div>

          {data.feishu.lastError && (
            <div role="status" className="inline-feedback error">
              {data.feishu.lastError}
            </div>
          )}

          <div className="channel-paired-row">
            {data.feishu.allowedOpenIds.length > 0 ? (
              <small className="muted-hint">
                已配对 Open ID：{data.feishu.allowedOpenIds.join('、')}
                {data.feishu.lastConnectedAt
                  ? ` · 最近在线 ${formatDayTime(data.feishu.lastConnectedAt)}`
                  : ''}
              </small>
            ) : data.feishu.autoPairPending ? (
              <small className="muted-hint">
                等待配对验证：向飞书机器人私聊发送 <code>/pair {data.pairingCode}</code>{' '}
                即可绑定为唯一主人并拒绝其他账号。
              </small>
            ) : (
              <small className="muted-hint">
                留空授权 Open ID 保存后，需在飞书私聊发送 <code>/pair {data.pairingCode}</code> 完成主人配对。
              </small>
            )}
          </div>

          <label>
            飞书服务地址
            <input
              name="feishuApiBase"
              disabled={feishuBusy}
              value={feishuBase}
              onChange={(e) => {
                setFeishuBase(e.target.value)
                setFeishuNote(null)
              }}
              placeholder={DEFAULT_FEISHU_API_BASE}
            />
          </label>

          <div className="form-grid-2">
            <label>
              飞书 App ID
              <input
                name="feishuAppId"
                disabled={feishuBusy}
                value={feishuAppId}
                onChange={(e) => {
                  setFeishuAppId(e.target.value)
                  setFeishuNote(null)
                }}
                placeholder="cli_a1b2c3d4e5f6"
              />
            </label>

            <label>
              飞书 App Secret
              <input
                name="feishuAppSecret"
                type="password"
                autoComplete="off"
                disabled={feishuBusy}
                value={feishuSecret}
                onChange={(e) => {
                  setFeishuSecret(e.target.value)
                  setFeishuNote(null)
                }}
                placeholder={
                  canReuseFeishuSecret ? '已保存密钥（留空可复用）' : '输入飞书 App Secret'
                }
              />
            </label>
          </div>

          <label>
            授权用户 Open ID（可选）
            <input
              name="feishuAllowedOpenIds"
              disabled={feishuBusy}
              value={feishuOpenIds}
              onChange={(e) => {
                setFeishuOpenIds(e.target.value)
                setFeishuNote(null)
              }}
              placeholder="留空则凭 6 位配对码私聊绑定，或填 ou_xxx（多个用逗号分隔）"
            />
          </label>

          {feishuNote && (
            <div
              role={feishuNote.kind === 'error' ? 'alert' : 'status'}
              className={'inline-feedback ' + feishuNote.kind}
            >
              {feishuNote.text}
            </div>
          )}

          <div className="form-actions">
            <button type="submit" disabled={feishuBusy}>
              {feishuBusy
                ? '正在处理…'
                : data.feishu.enabled
                  ? '保存飞书配置'
                  : '启用并保存飞书'}
            </button>
            <button
              type="button"
              className="quiet"
              disabled={feishuBusy}
              onClick={() => void handleFeishuTest()}
            >
              测试飞书连接
            </button>
            {data.feishu.enabled && (
              <button
                type="button"
                className="quiet"
                disabled={feishuBusy}
                onClick={() => void handleFeishuSave(false)}
              >
                停用飞书通道
              </button>
            )}
            {data.feishu.configured && (
              <button
                type="button"
                className="ghost danger-quiet"
                disabled={feishuBusy}
                onClick={() => void handleFeishuClear()}
              >
                清除飞书配置
              </button>
            )}
          </div>
        </form>

        <form
          className="channel-panel"
          aria-label="Telegram Bot 配置"
          onSubmit={(e) => {
            e.preventDefault()
            void handleTelegramSave(true)
          }}
        >
          <div className="card-header-row">
            <div>
              <h3>Telegram Bot（长轮询）</h3>
              <small className="muted-hint">
                使用 BotFather 令牌通过 getUpdates 长轮询拉取消息（自动走系统代理），支持照片、文档、音视频与产物投递。
              </small>
            </div>
            <strong aria-label="Telegram 通道状态" className={tgBadge.className}>
              {tgBadge.text}
            </strong>
          </div>

          {data.telegram.lastError && (
            <div role="status" className="inline-feedback error">
              {data.telegram.lastError}
            </div>
          )}

          <div className="channel-paired-row">
            {data.telegram.allowedChatIds.length > 0 ? (
              <small className="muted-hint">
                已配对 Chat ID：{data.telegram.allowedChatIds.join('、')}
                {data.telegram.lastConnectedAt
                  ? ` · 最近在线 ${formatDayTime(data.telegram.lastConnectedAt)}`
                  : ''}
              </small>
            ) : data.telegram.autoPairPending ? (
              <small className="muted-hint">
                等待配对验证：向 Bot 私聊发送 <code>/pair {data.pairingCode}</code>{' '}
                即可绑定为唯一主人并忽略未授权会话。
              </small>
            ) : (
              <small className="muted-hint">
                留空授权 Chat ID 保存后，需在私聊发送 <code>/pair {data.pairingCode}</code> 完成主人配对。
              </small>
            )}
          </div>

          <label>
            Telegram 服务地址
            <input
              name="telegramApiBase"
              disabled={telegramBusy}
              value={telegramBase}
              onChange={(e) => {
                setTelegramBase(e.target.value)
                setTelegramNote(null)
              }}
              placeholder={DEFAULT_TELEGRAM_API_BASE}
            />
          </label>

          <label>
            Telegram Bot Token
            <input
              name="telegramBotToken"
              type="password"
              autoComplete="off"
              disabled={telegramBusy}
              value={telegramToken}
              onChange={(e) => {
                setTelegramToken(e.target.value)
                setTelegramNote(null)
              }}
              placeholder={
                canReuseTelegramToken
                  ? '已保存令牌（留空可复用）'
                  : '123456789:ABCdefGHIjklMNOpqrSTUvwxYZ'
              }
            />
          </label>

          <label>
            授权 Chat ID（可选）
            <input
              name="telegramAllowedChatIds"
              disabled={telegramBusy}
              value={telegramChatIds}
              onChange={(e) => {
                setTelegramChatIds(e.target.value)
                setTelegramNote(null)
              }}
              placeholder="留空则凭 6 位配对码私聊绑定，或填数字 Chat ID（多个用逗号分隔）"
            />
          </label>

          {telegramNote && (
            <div
              role={telegramNote.kind === 'error' ? 'alert' : 'status'}
              className={'inline-feedback ' + telegramNote.kind}
            >
              {telegramNote.text}
            </div>
          )}

          <div className="form-actions">
            <button type="submit" disabled={telegramBusy}>
              {telegramBusy
                ? '正在处理…'
                : data.telegram.enabled
                  ? '保存 Telegram 配置'
                  : '启用并保存 Telegram'}
            </button>
            <button
              type="button"
              className="quiet"
              disabled={telegramBusy}
              onClick={() => void handleTelegramTest()}
            >
              测试 Telegram 连接
            </button>
            {data.telegram.enabled && (
              <button
                type="button"
                className="quiet"
                disabled={telegramBusy}
                onClick={() => void handleTelegramSave(false)}
              >
                停用 Telegram 通道
              </button>
            )}
            {data.telegram.configured && (
              <button
                type="button"
                className="ghost danger-quiet"
                disabled={telegramBusy}
                onClick={() => void handleTelegramClear()}
              >
                清除 Telegram 配置
              </button>
            )}
          </div>
        </form>
      </div>
    </section>
  )
}
