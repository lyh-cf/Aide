import React, { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Attachment, Materials as MaterialsSchema, Material } from '@aide/contracts'
import { formatTime } from './time.js'
import { materialTextError } from './materialText.js'

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}

function notifyExpiredSession() {
  window.dispatchEvent(
    new CustomEvent('aide:unauthorized', {
      detail: '登录已过期，请重新登录',
    }),
  )
}

export function Materials() {
  const client = useQueryClient()
  const materials = useQuery({
    queryKey: ['materials'],
    gcTime: 0,
    queryFn: async () =>
      MaterialsSchema.parse(
        await (await fetch('/api/private/materials')).json(),
      ),
  })
  const attachments = useQuery({
    queryKey: ['attachments'],
    gcTime: 0,
    queryFn: async () =>
      Attachment.array().parse(
        await (await fetch('/api/private/attachments')).json(),
      ),
  })

  const [name, setName] = useState('')
  const [source, setSource] = useState('')
  const [purpose, setPurpose] = useState('')
  const [text, setText] = useState('')
  const [allowModel, setAllowModel] = useState(true)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<{
    kind: 'ok' | 'error'
    text: string
  } | null>(null)

  async function refreshAll() {
    await Promise.all([
      client.invalidateQueries({ queryKey: ['materials'] }),
      client.invalidateQueries({ queryKey: ['attachments'] }),
    ])
  }

  return (
    <section className="settings-section">
      <form
        className="settings-card"
        onSubmit={async (e) => {
          e.preventDefault()
          if (busy) return
          if (!name.trim() || !text.trim()) {
            setFeedback({
              kind: 'error',
              text: '请填写资料名称与内容',
            })
            return
          }
          const error = materialTextError(text)
          if (error) return setFeedback({ kind: 'error', text: error })
          setBusy(true)
          setFeedback(null)
          try {
            const response = await fetch('/api/private/materials', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                name: name.trim(),
                text,
                source: source.trim(),
                purpose: purpose.trim(),
                allowModel,
              }),
            }).catch(() => null)
            if (response?.status === 401) {
              notifyExpiredSession()
              return
            }
            if (response?.ok) {
              setName('')
              setSource('')
              setPurpose('')
              setText('')
              setAllowModel(true)
              setFeedback({
                kind: 'ok',
                text: allowModel
                  ? '已保存个人资料新版本，助手可按需直接读取'
                  : '已保存个人资料新版本（仅本地，助手不可读取）',
              })
              await refreshAll()
            } else {
              setFeedback({
                kind: 'error',
                text: '保存失败，请检查内容大小（上限 512 KiB）或登录状态',
              })
            }
          } finally {
            setBusy(false)
          }
        }}
      >
        <div className="card-header-row">
          <div>
            <h2>个人资料版本</h2>
            <span className="card-desc">
              保存简历、项目背景、笔记或参考文档。默认立即可供助手在对话和后台委托中按需读取，每次更新生成只读版本。
            </span>
          </div>
          <label className="quiet file-import-btn">
            导入本地文本
            <input
              type="file"
              accept=".txt,.md,.markdown,.json"
              hidden
              onChange={async (e) => {
                const file = e.target.files?.[0]
                if (!file) return
                if (file.size > 524288) {
                  setFeedback({
                    kind: 'error',
                    text: '文件不能超过 512 KiB',
                  })
                  e.target.value = ''
                  return
                }
                const content = await file.text()
                setText(content)
                setSource(file.name)
                if (!name.trim()) {
                  setName(file.name.replace(/\.[^.]+$/, '') || file.name)
                }
                setFeedback({
                  kind: 'ok',
                  text: `已载入文件 ${file.name}，核对后点击「保存个人资料」生效`,
                })
                e.target.value = ''
              }}
            />
          </label>
        </div>

        <div className="form-grid-3">
          <label>
            资料名称
            <input
              name="name"
              required
              maxLength={120}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="如：个人简历、项目笔记"
            />
          </label>
          <label>
            来源
            <input
              name="source"
              maxLength={200}
              value={source}
              onChange={(e) => setSource(e.target.value)}
              placeholder="可选，如文件名或链接"
            />
          </label>
          <label>
            用途
            <input
              name="purpose"
              maxLength={200}
              value={purpose}
              onChange={(e) => setPurpose(e.target.value)}
              placeholder="可选，如：了解我的技术背景"
            />
          </label>
        </div>

        <label>
          内容
          <textarea
            name="text"
            required
            rows={4}
            className="bordered-textarea"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="粘贴资料正文…"
          />
        </label>

        <label className="checkbox-inline">
          <input
            name="allowModel"
            type="checkbox"
            checked={allowModel}
            onChange={(e) => setAllowModel(e.target.checked)}
          />
          <span>允许已授权模型处理</span>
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
            {busy ? '正在保存…' : '保存个人资料'}
          </button>
        </div>
      </form>

      {materials.data?.map((item) => (
        <MaterialCard
          key={item.id}
          item={item}
          onChanged={refreshAll}
        />
      ))}

      {(attachments.data?.length ?? 0) > 0 && (
        <section className="settings-card" aria-label="已上传媒体与文件">
          <div className="card-header-row">
            <div>
              <h2>已上传图片与媒体文件</h2>
              <span className="card-desc">
                对话中上传的图片与视频原件集中保存在本机媒体库中，可随时预览、下载或清理。
              </span>
            </div>
          </div>
          <div className="attachment-library">
            {attachments.data!.map((file) => (
              <div key={file.id} className="attachment-row">
                {file.type.startsWith('image/') && (
                  <img
                    className="library-media-thumb"
                    src={`/api/private/attachments/${file.id}/thumbnail`}
                    alt={file.name}
                    loading="lazy"
                  />
                )}
                <div className="attachment-name">
                  <strong>{file.name}</strong>
                  <small>
                    {file.type} · {formatBytes(file.bytes)} · {formatTime(file.created)}
                  </small>
                </div>
                <div className="attachment-actions">
                  <a
                    className="quiet btn-sm"
                    href={`/api/private/attachments/${file.id}`}
                    download={file.name}
                  >
                    下载
                  </a>
                  <button
                    type="button"
                    className="quiet danger-quiet btn-sm"
                    onClick={async () => {
                      const res = await fetch(`/api/private/attachments/${file.id}/delete`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: '{}',
                      }).catch(() => null)
                      if (res?.status === 401) return notifyExpiredSession()
                      await refreshAll()
                    }}
                  >
                    删除
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}
    </section>
  )
}

function MaterialCard({
  item,
  onChanged,
}: {
  item: typeof Material._output
  onChanged: () => Promise<void>
}) {
  const [versionError, setVersionError] = useState<string | null>(null)
  const [cardNote, setCardNote] = useState<{
    kind: 'ok' | 'error'
    text: string
  } | null>(null)

  async function post(path: string, body: object, okText: string) {
    const response = await fetch('/api/private/materials' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).catch(() => null)
    if (response?.status === 401) {
      notifyExpiredSession()
      return false
    }
    setCardNote(
      response?.ok
        ? { kind: 'ok', text: okText }
        : { kind: 'error', text: '操作失败，请检查输入或版本状态' },
    )
    await onChanged()
    return Boolean(response?.ok)
  }

  return (
    <section
      className="agreement material-card"
      aria-label={'资料 ' + item.name}
    >
      <div className="card-header-row">
        <div>
          <h3>{item.name}</h3>
          <div className="meta-line">
            当前版本 v{item.current?.version} ·{' '}
            {item.current?.allowModel ? '允许模型处理' : '仅本地'} ·{' '}
            {item.current?.revoked ? '已撤权' : '可用'}
          </div>
        </div>
        {item.current && !item.current.revoked && (
          <button
            type="button"
            className="quiet btn-sm"
            onClick={() => {
              const allow = !item.current!.allowModel
              const next = (item.current?.version ?? 0) + 1
              void post(
                '/' + item.id + '/model-access',
                { allowModel: allow },
                allow
                  ? `已生成 v${next}，助手可以读取这份资料`
                  : `已生成 v${next}，助手不再读取这份资料`,
              )
            }}
          >
            {item.current.allowModel ? '改为仅本地' : '允许模型处理'}
          </button>
        )}
      </div>

      <ul className="version-list">
        {item.versions.map((v) => (
          <li key={v.id} className="version-item">
            <div>
              <strong>v{v.version}</strong> · {formatTime(v.created)}
              {v.source ? ` · ${v.source}` : ''}
              {v.purpose ? ` · ${v.purpose}` : ''} ·{' '}
              {v.allowModel ? '允许模型处理' : '仅本地'} ·{' '}
              {v.revoked ? '已撤权' : '可用'} ·{' '}
              <code>{v.digest.slice(0, 12)}</code>
            </div>
            {!v.revoked && (
              <button
                type="button"
                className="quiet btn-sm"
                onClick={() =>
                  void post('/versions/' + v.id + '/revoke', {}, '已撤权该版本')
                }
              >
                撤权此版本
              </button>
            )}
          </li>
        ))}
      </ul>

      <details className="nested-disclosure">
        <summary>更新为新版本</summary>
        <form
          className="compact-form"
          onSubmit={async (e) => {
            e.preventDefault()
            const form = e.currentTarget
            const data = new FormData(form)
            const text = data.get('text')
            const error = materialTextError(text)
            if (error) {
              setCardNote(null)
              return setVersionError(error)
            }
            const sourceInput = String(data.get('source') ?? '').trim()
            const purposeInput = String(data.get('purpose') ?? '').trim()
            const ok = await post(
              '/' + item.id + '/versions',
              {
                name: item.name,
                text,
                source: sourceInput || item.current?.source || '',
                purpose: purposeInput || item.current?.purpose || '',
                allowModel: data.get('allowModel') === 'on',
              },
              '已创建新版本',
            )
            if (ok) form.reset()
          }}
        >
          <label>
            新内容
            <textarea
              name="text"
              required
              onChange={() => setVersionError(null)}
              rows={3}
              className="bordered-textarea"
            />
          </label>
          <div className="form-grid-2">
            <label>
              来源
              <input name="source" maxLength={200} placeholder="可选，留空沿用当前版本" />
            </label>
            <label>
              用途
              <input name="purpose" maxLength={200} placeholder="可选，留空沿用当前版本" />
            </label>
          </div>
          <label className="checkbox-inline">
            <input name="allowModel" type="checkbox" defaultChecked />
            <span>允许已授权模型处理</span>
          </label>
          <div className="form-actions">
            <button type="submit">创建新版本</button>
            {versionError && <span role="alert" className="inline-feedback error">{versionError}</span>}
          </div>
        </form>
      </details>

      {cardNote && (
        <div
          role={cardNote.kind === 'error' ? 'alert' : 'status'}
          className={'inline-feedback ' + cardNote.kind}
        >
          {cardNote.text}
        </div>
      )}
    </section>
  )
}
