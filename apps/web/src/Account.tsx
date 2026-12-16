import { DelegationList } from './Agreement.js'
import { Chat } from './Chat.js'
import React, { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Session, Profile, ModelInfo } from '@aide/contracts'
import { Materials } from './Materials.js'
import { Memories } from './Memories.js'
import { Notifications } from './Notifications.js'
import { Diagnostics } from './Diagnostics.js'

export function Account() {
  const [view, setView] = useState(
    location.hash === '#chat'
      ? '助手'
      : location.hash === '#delegations'
        ? '我的委托'
        : '设置',
  )
  const [origin, setOrigin] = useState('')
  const [note, setNote] = useState('')
  const client = useQueryClient()
  useEffect(() => {
    const handler = (event: Event) => {
      const next = (event as CustomEvent<string>).detail
      if (next) setView(next)
    }
    window.addEventListener('aide:view', handler)
    return () => window.removeEventListener('aide:view', handler)
  }, [])
  const session = useQuery({
    queryKey: ['session'],
    queryFn: async () =>
      Session.parse(await (await fetch('/api/session')).json()),
  })
  useEffect(() => {
    const handler = (event: Event) => {
      const message =
        (event as CustomEvent<string>).detail || '登录已过期，请重新登录'
      setNote(message)
      void client.invalidateQueries({ queryKey: ['session'] })
    }
    window.addEventListener('aide:unauthorized', handler)
    return () => window.removeEventListener('aide:unauthorized', handler)
  }, [client])
  const data = session.data
  if (!data) return null
  const profile = data.profile
  async function post(path: string, body: object, message: string) {
    setNote('')
    const response = await fetch('/api/' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => null)
    if (response?.ok) {
      await session.refetch()
      setNote(message)
    } else if (path === 'private/logout' && response?.status === 401) {
      await session.refetch()
      setNote('')
    } else if (response?.status === 401 && profile) {
      setNote('登录已过期，请重新登录')
      await session.refetch()
    } else
      setNote(
        response?.status === 401
          ? '密码不正确'
          : '操作失败，请检查输入或刷新页面',
      )
  }
  return (
    <section>
      {profile && (
        <nav>
          {['助手', '我的委托', '设置'].map((item) => (
            <button
              className={view === item ? '' : 'quiet'}
              key={item}
              onClick={() => {
                setOrigin('')
                setView(item)
                location.hash =
                  item === '助手'
                    ? 'chat'
                    : item === '我的委托'
                      ? 'delegations'
                      : 'settings'
                setNote('')
              }}
            >
              {item}
            </button>
          ))}
        </nav>
      )}
      {profile && view === '助手' ? (
        <Chat origin={origin} />
      ) : profile && view === '我的委托' ? (
        <DelegationList
          locate={(id) => {
            setOrigin(id)
            setView('助手')
            location.hash = 'chat'
          }}
        />
      ) : profile ? (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void post(
              'private/profile',
              Object.fromEntries(new FormData(e.currentTarget)),
              '资料已保存',
            )
          }}
        >
          <h2>
            {profile.avatar} {profile.name}
          </h2>
          <label>
            助手名称
            <input
              required
              maxLength={40}
              name="name"
              defaultValue={profile.name}
            />
          </label>
          <label>
            头像
            <select name="avatar" defaultValue={profile.avatar}>
              {Profile.shape.avatar.options.map((icon) => (
                <option key={icon}>{icon}</option>
              ))}
            </select>
          </label>
          <label>
            如何称呼我
            <input
              name="nickname"
              maxLength={40}
              defaultValue={profile.nickname}
            />
          </label>
          <button>保存资料</button>
          <button
            type="button"
            className="quiet"
            onClick={() => post('private/logout', {}, '')}
          >
            退出登录
          </button>
        </form>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            const values = Object.fromEntries(new FormData(e.currentTarget))
            if (
              !data.initialized &&
              !String(values.password ?? '').trim()
            ) {
              setNote('密码不能只有空白字符')
              return
            }
            void post(
              data.initialized ? 'login' : 'setup',
              values,
              '',
            )
          }}
        >
          <h2>{data.initialized ? '欢迎回来' : '建立私人空间'}</h2>
          {!data.initialized && (
            <span>
              这台服务只保留一个账户。设置密码后即可开始，无需上传资料。
            </span>
          )}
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
          <button>{data.initialized ? '登录' : '创建账户'}</button>
        </form>
      )}
      {profile && <Notifications />}
      {profile && view === '设置' && <><ModelSettings /><Materials /><Memories /><Diagnostics /></>}
      {note && <div role="alert">{note}</div>}
    </section>
  )
}

function ModelSettings() {
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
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
  if (!data) return <div>正在读取模型配置…</div>
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault()
        const form = e.currentTarget
        const body = JSON.stringify(Object.fromEntries(new FormData(form)))
        const input = form.elements.namedItem('key') as HTMLInputElement
        input.value = ''
        setNote('')
        setBusy(true)
        const response = await fetch('/api/private/model', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
        }).catch(() => null)
        if (response?.ok) {
          await config.refetch()
          setNote('配置已保存')
        } else if (response?.status === 401)
          window.dispatchEvent(
            new CustomEvent('aide:unauthorized', {
              detail: '登录已过期，请重新登录',
            }),
          )
        else
          setNote(
            response?.status === 403
              ? '认证失败，请更换密钥'
              : response?.status === 504
                ? '连接超时，请稍后重试'
                : '验证失败，请检查模型和服务地址',
          )
        setBusy(false)
      }}
    >
      <h2>模型服务</h2>
      <strong>{data.model ? '已验证 · ' + data.model : '尚未连接'}</strong>
      <span>服务地址　{data.base}</span>
      <span>
        验证时只发送模型名、密钥和固定测试语句 Reply
        OK，可能产生费用。成功后密钥保存在本机。对话内容将发往该服务，个人资料需另行授权。验证不会授权其他外部服务。
      </span>
      <label>
        模型名称
        <input
          name="model"
          required
          defaultValue={data.model ?? ''}
          placeholder="输入服务商提供的模型 ID"
        />
      </label>
      <label>
        API 密钥
        <input name="key" type="password" required autoComplete="off" />
      </label>
      <button disabled={busy}>{busy ? '正在验证…' : '验证并保存'}</button>
      {note && <div role="alert">{note}</div>}
    </form>
  )
}
