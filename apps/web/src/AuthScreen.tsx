import { useRef, useState } from 'react'
import { Credentials } from '@aide/contracts'

export function AuthScreen({
  initialized,
  statusBadge,
  notice,
  onSuccess,
}: {
  initialized: boolean
  statusBadge: React.ReactNode
  notice: string
  onSuccess: () => Promise<void>
}) {
  const [authNote, setAuthNote] = useState(notice)
  const [authBusy, setAuthBusy] = useState(false)
  const password = useRef<HTMLInputElement>(null)

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (authBusy) return
    const value = password.current!.value
    if (!value.trim() || !Credentials.safeParse({ password: value }).success) {
      setAuthNote(!value.trim() ? '密码不能只有空白字符' : '密码长度应为 12 到 256 个字符')
      password.current?.focus()
      return
    }
    setAuthBusy(true)
    setAuthNote('')
    try {
      const response = await fetch(initialized ? '/api/login' : '/api/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: value }),
      }).catch(() => null)
      if (response?.ok) return await onSuccess()
      setAuthNote(
        response?.status === 401
          ? '密码不正确'
          : response?.status === 409
            ? '账户已初始化，请使用已有密码登录'
            : '操作失败，请检查输入或刷新页面',
      )
    } finally {
      setAuthBusy(false)
      requestAnimationFrame(() => password.current?.select())
    }
  }
  return (
    <main className="auth-shell">
      <div className="auth-brand">
        <h1>Aide</h1>
        <div className="auth-tagline">单用户自托管 · 通用私人助手</div>
        {statusBadge}
      </div>
      <form className="auth-card" noValidate onSubmit={submit} aria-busy={authBusy}>
        <h2>{initialized ? '欢迎回来' : '建立私人空间'}</h2>
        <span className="card-desc">
          {initialized
            ? '输入本机私人空间密码继续访问你的主对话、独立话题、委托与记忆。'
            : '这台服务只保留一个账户。设置密码后即可开始，无需上传资料。'}
        </span>
        <label>
          密码
          <input
            type="password"
            ref={password}
            autoFocus
            disabled={authBusy}
            aria-invalid={!!authNote}
            aria-describedby={authNote ? 'password-error' : undefined}
            onChange={() => setAuthNote('')}
            name="password"
            required
            minLength={12}
            maxLength={256}
            autoComplete={initialized ? 'current-password' : 'new-password'}
            placeholder="至少 12 个字符"
          />
        </label>
        {authNote && (
          <div id="password-error" role="alert" className="inline-feedback error">
            {authNote}
          </div>
        )}
        <button disabled={authBusy}>{authBusy ? '正在验证…' : initialized ? '登录' : '创建账户'}</button>
      </form>
    </main>
  )
}
