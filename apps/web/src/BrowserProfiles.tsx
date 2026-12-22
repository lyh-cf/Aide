import React, { useContext, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  BrowserHandoffResult,
  BrowserOverview,
  BrowserSite,
} from '@aide/contracts'
import { formatDayTime } from './time.js'
import { OpenBrowserSession, openBrowserPanel } from './BrowserCard.js'

function notifyUnauthorized() {
  window.dispatchEvent(
    new CustomEvent('aide:unauthorized', {
      detail: '登录已过期，请重新登录',
    }),
  )
}

export function browserSiteStatusBadge(site: BrowserSite): {
  label: '已保存登录态' | '需重新扫码或验证' | '未登录'
  className: string
} {
  if (site.status === 'logged_in') {
    return { label: '已保存登录态', className: 'status-badge badge-ok' }
  }
  if (site.status === 'verification_required' || site.pendingReminder) {
    return { label: '需重新扫码或验证', className: 'status-badge badge-warn' }
  }
  return { label: '未登录', className: 'status-badge badge-muted' }
}

export function useBrowserOverview(enabled = true, watch = false) {
  return useQuery({
    queryKey: ['browser-sites'],
    enabled,
    gcTime: 0,
    refetchInterval: watch ? 5000 : false,
    queryFn: async () => {
      const response = await fetch('/api/private/browser/sites')
      if (response.status === 401) {
        notifyUnauthorized()
        throw Error('会话已过期')
      }
      if (!response.ok) throw Error('读取浏览器登录态失败')
      return BrowserOverview.parse(await response.json())
    },
  })
}

export function BrowserHandoffBanner() {
  const client = useQueryClient()
  const overview = useBrowserOverview(true)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const opened = useContext(OpenBrowserSession)
  const panel = overview.data?.sessions.find((s) => s.sessionId === opened && s.controlState !== 'AGENT_CONTROL')
  const pendingSites = (overview.data?.sites ?? []).filter(
    (site) => site.siteKey !== panel?.siteKey && (site.pendingReminder || overview.data?.handoffSiteKey === site.siteKey),
  )
  if (!pendingSites.length) return null

  async function triggerHandoff(site: BrowserSite) {
    if (busyKey) return
    setBusyKey(site.siteKey)
    setNotice(null)
    try {
      const res = await fetch('/api/private/browser/handoff', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ siteKey: site.siteKey }),
      }).catch(() => null)
      if (res?.status === 401) {
        notifyUnauthorized()
        return
      }
      if (res?.ok) {
        const result = BrowserHandoffResult.parse(await res.json())
        if (result.mode === 'web_panel' && result.sessionId) openBrowserPanel(result.sessionId)
        setNotice(result.message)
        await client.invalidateQueries({ queryKey: ['browser-sites'] })
      } else {
        setNotice('未能打开受控浏览器分栏，请稍后重试')
      }
    } finally {
      setBusyKey(null)
    }
  }

  async function confirmVerified(site: BrowserSite) {
    if (busyKey) return
    setBusyKey(site.siteKey)
    setNotice(null)
    try {
      const res = await fetch('/api/private/browser/verify-site', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ siteKey: site.siteKey }),
      }).catch(() => null)
      if (res?.status === 401) {
        notifyUnauthorized()
        return
      }
      if (res?.ok) {
        const updated = BrowserSite.parse(await res.json())
        setNotice(
          updated.status === 'logged_in'
            ? `${updated.label} 登录态已确认就绪，现在可以继续采集任务。`
            : updated.pendingReminder
              ? `${updated.label} 仍需完成登录或验证。`
              : `${updated.label} 已通过验证，可以继续。`,
        )
        await client.invalidateQueries({ queryKey: ['browser-sites'] })
      }
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <section
      className="browser-handoff-banner"
      role="region"
      aria-label="受控浏览器登录接管提示"
    >
      {pendingSites.map((site) => (
        <div key={site.siteKey} className="browser-handoff-item">
          <div className="browser-handoff-text">
            <strong>{site.status === 'verification_required' ? '待完成人工验证' : '待回电脑重新登录'} {site.label}</strong>
            <span>
              {site.pendingReason ??
                `${site.label}（${site.domain}）需要重新扫码登录或人工完成验证。`}
            </span>
          </div>
          <div className="controls">
            <button
              type="button"
              className="btn-sm"
              disabled={busyKey === site.siteKey}
              onClick={() => void triggerHandoff(site)}
            >
              打开登录或验证页面
            </button>
            <button
              type="button"
              className="quiet btn-sm"
              disabled={busyKey === site.siteKey}
              onClick={() => void confirmVerified(site)}
            >
              {site.status === 'verification_required' ? '我已完成验证' : '我已完成登录'}
            </button>
            <button
              type="button"
              className="ghost btn-sm"
              onClick={() =>
                window.dispatchEvent(
                  new CustomEvent('aide:view', {
                    detail: { view: '资料与记忆', target: 'settings-browser' },
                  }),
                )
              }
            >
              管理登录态
            </button>
          </div>
        </div>
      ))}
      {notice && (
        <small role="status" className="muted-hint">
          {notice}
        </small>
      )}
    </section>
  )
}

export function BrowserProfiles() {
  const client = useQueryClient()
  const overview = useBrowserOverview(true)
  const [refreshing, setRefreshing] = useState(false)
  const [busySite, setBusySite] = useState<string | null>(null)
  const [domainInput, setDomainInput] = useState('')
  const [labelInput, setLabelInput] = useState('')
  const [adding, setAdding] = useState(false)
  const [feedback, setFeedback] = useState<{
    kind: 'ok' | 'error'
    text: string
  } | null>(null)

  const sites = overview.data?.sites ?? []
  const pendingReminders = sites.filter((site) => site.pendingReminder)
  const handoffSiteKey = overview.data?.handoffSiteKey ?? null

  async function handleRefresh() {
    if (refreshing) return
    setRefreshing(true)
    setFeedback(null)
    try {
      const res = await fetch('/api/private/browser/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }).catch(() => null)
      if (res?.status === 401) {
        notifyUnauthorized()
        return
      }
      if (res?.ok) {
        const latest = BrowserOverview.parse(await res.json())
        client.setQueryData(['browser-sites'], latest)
        setFeedback({ kind: 'ok', text: '已刷新受控浏览器站点登录态' })
      } else {
        setFeedback({ kind: 'error', text: '刷新失败，请稍后重试' })
      }
    } finally {
      setRefreshing(false)
    }
  }

  async function handleOpenHandoff(site: BrowserSite) {
    if (busySite) return
    setBusySite(site.siteKey)
    setFeedback(null)
    try {
      const res = await fetch('/api/private/browser/handoff', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ siteKey: site.siteKey }),
      }).catch(() => null)
      if (res?.status === 401) {
        notifyUnauthorized()
        return
      }
      if (res?.ok) {
        const result = BrowserHandoffResult.parse(await res.json())
        if (result.mode === 'web_panel' && result.sessionId) openBrowserPanel(result.sessionId)
        setFeedback({ kind: 'ok', text: result.message })
        await overview.refetch()
      } else {
        setFeedback({ kind: 'error', text: '无法打开受控浏览器分栏，请稍后重试' })
      }
    } finally {
      setBusySite(null)
    }
  }

  async function handleVerifySite(site: BrowserSite) {
    if (busySite) return
    setBusySite(site.siteKey)
    setFeedback(null)
    try {
      const res = await fetch('/api/private/browser/verify-site', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ siteKey: site.siteKey }),
      }).catch(() => null)
      if (res?.status === 401) {
        notifyUnauthorized()
        return
      }
      if (res?.ok) {
        const updated = BrowserSite.parse(await res.json())
        setFeedback({
          kind: updated.pendingReminder ? 'error' : 'ok',
          text:
            updated.status === 'logged_in'
              ? `已保存 ${updated.label} 登录态，后续对话与后台委托可直接复用`
              : updated.pendingReminder
                ? `${updated.label} 仍需完成登录或验证`
                : `${updated.label} 已通过验证，当前未登录`,
        })
        await overview.refetch()
      } else {
        setFeedback({ kind: 'error', text: '确认登录态失败，请重试' })
      }
    } finally {
      setBusySite(null)
    }
  }

  async function handleClearCookies(site: BrowserSite) {
    if (busySite) return
    setBusySite(site.siteKey)
    setFeedback(null)
    try {
      const res = await fetch(
        `/api/private/browser/sites/${encodeURIComponent(site.siteKey)}/clear`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        },
      ).catch(() => null)
      if (res?.status === 401) {
        notifyUnauthorized()
        return
      }
      if (res?.ok) {
        setFeedback({
          kind: 'ok',
          text: `已清除 ${site.label}（${site.domain}）在受控浏览器中的 Cookie`,
        })
        await overview.refetch()
      } else {
        setFeedback({ kind: 'error', text: '清除站点 Cookie 失败，请重试' })
      }
    } finally {
      setBusySite(null)
    }
  }

  async function handleRemoveSite(site: BrowserSite) {
    if (busySite || site.preset) return
    setBusySite(site.siteKey)
    setFeedback(null)
    try {
      const res = await fetch(
        `/api/private/browser/sites/${encodeURIComponent(site.siteKey)}`,
        {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
        },
      ).catch(() => null)
      if (res?.status === 401) {
        notifyUnauthorized()
        return
      }
      if (res?.ok) {
        setFeedback({ kind: 'ok', text: `已移除自定义站点 ${site.label}` })
        await overview.refetch()
      }
    } finally {
      setBusySite(null)
    }
  }

  return (
    <section
      className="settings-card browser-profiles-card"
      aria-label="受控浏览器登录态"
    >
      <div className="card-header-row">
        <div>
          <h2>受控浏览器登录态</h2>
          <span className="card-desc">
            使用独立物理隔离的专属配置目录（browser-profile，与日常浏览器及备份文件彻底隔离）。扫码登录一次后，主对话与后台兴趣巡检均可按你的喜好采集整理，绝不自动执行下单付款、发帖评论或绕过验证码。
          </span>
        </div>
        <button
          type="button"
          className="quiet btn-sm"
          disabled={refreshing}
          onClick={() => void handleRefresh()}
        >
          {refreshing ? '刷新中…' : '刷新状态'}
        </button>
      </div>

      {pendingReminders.length > 0 && (
        <div
          className="inline-feedback warn browser-pending-alert"
          role="status"
          aria-label="待重新登录提醒"
        >
          <strong>待回电脑重新登录提醒：</strong>
          <ul>
            {pendingReminders.map((site) => (
              <li key={site.siteKey}>
                {site.pendingReason ?? `待回电脑重新登录 ${site.label}（${site.domain}）`}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="browser-sites-grid" role="list" aria-label="常用站点登录状态列表">
        {sites.map((site) => {
          const badge = browserSiteStatusBadge(site)
          const busy = busySite === site.siteKey
          const showVerifyBtn =
            handoffSiteKey === site.siteKey ||
            site.pendingReminder ||
            site.status === 'verification_required'
          return (
            <div
              key={site.siteKey}
              role="listitem"
              aria-label={`站点 ${site.label}`}
              className="browser-site-item"
            >
              <div className="browser-site-header">
                <div>
                  <strong>{site.label}</strong>
                  <small className="browser-site-domain">{site.domain}</small>
                </div>
                <span className={badge.className}>{badge.label}</span>
              </div>

              {site.pendingReason && (
                <small className="browser-site-reason">{site.pendingReason}</small>
              )}

              <small className="muted-hint">
                {site.status === 'logged_in'
                  ? `已保存 Cookie（${Math.max(site.cookieCount, 1)} 项）`
                  : '尚未在受控浏览器中保存有效登录凭证'}
                {site.lastCheckedAt ? ` · 更新于 ${formatDayTime(site.lastCheckedAt)}` : ''}
              </small>

              <div className="controls">
                <button
                  type="button"
                  className="quiet btn-sm"
                  disabled={busy}
                  onClick={() => void handleOpenHandoff(site)}
                >
                  打开浏览器登录
                </button>
                {showVerifyBtn && (
                  <button
                    type="button"
                    className="btn-sm"
                    disabled={busy}
                    onClick={() => void handleVerifySite(site)}
                  >
                    {site.status === 'verification_required' ? '我已完成验证' : '我已完成登录'}
                  </button>
                )}
                <button
                  type="button"
                  className="ghost danger-quiet btn-sm"
                  disabled={busy}
                  onClick={() => void handleClearCookies(site)}
                >
                  清除站点 Cookie
                </button>
                {!site.preset && (
                  <button
                    type="button"
                    className="ghost btn-sm"
                    disabled={busy}
                    onClick={() => void handleRemoveSite(site)}
                  >
                    移除站点
                  </button>
                )}
              </div>
            </div>
          )
        })}
      </div>

      <form
        className="browser-add-site-form"
        onSubmit={async (e) => {
          e.preventDefault()
          if (adding || !domainInput.trim()) return
          setAdding(true)
          setFeedback(null)
          try {
            const res = await fetch('/api/private/browser/sites', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                domainOrUrl: domainInput.trim(),
                ...(labelInput.trim() ? { label: labelInput.trim() } : {}),
              }),
            }).catch(() => null)
            if (res?.status === 401) {
              notifyUnauthorized()
              return
            }
            if (res?.ok) {
              const created = BrowserSite.parse(await res.json())
              setDomainInput('')
              setLabelInput('')
              setFeedback({
                kind: 'ok',
                text: `已添加站点 ${created.label}（${created.domain}）`,
              })
              await overview.refetch()
            } else {
              const err = await res?.json().catch(() => null)
              setFeedback({
                kind: 'error',
                text: err?.error ?? '站点地址格式无效，请输入有效域名或 https:// 地址',
              })
            }
          } finally {
            setAdding(false)
          }
        }}
      >
        <div className="form-grid-2">
          <label>
            添加自定义站点域名
            <input
              aria-label="添加自定义站点域名"
              value={domainInput}
              disabled={adding}
              maxLength={200}
              placeholder="如 weibo.com 或 https://douban.com"
              onChange={(e) => {
                setDomainInput(e.target.value)
                setFeedback(null)
              }}
            />
          </label>
          <label>
            显示名称（可选）
            <input
              aria-label="自定义站点名称"
              value={labelInput}
              disabled={adding}
              maxLength={60}
              placeholder="如 豆瓣"
              onChange={(e) => {
                setLabelInput(e.target.value)
                setFeedback(null)
              }}
            />
          </label>
        </div>
        <div className="form-actions">
          <button type="submit" className="quiet btn-sm" disabled={adding || !domainInput.trim()}>
            {adding ? '添加中…' : '添加站点'}
          </button>
        </div>
      </form>

      {feedback && (
        <div
          role={feedback.kind === 'error' ? 'alert' : 'status'}
          className={'inline-feedback ' + feedback.kind}
        >
          {feedback.text}
        </div>
      )}
    </section>
  )
}
