import React, { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Materials as MaterialsSchema,
  Material,
  Delegations,
  Delegation,
} from '@aide/contracts'
import { formatTime } from './time.js'
import { materialTextError } from './materialText.js'

type MaterialRefRow = {
  id: string
  delegation: string
  material: string
  mode: string
  fixedVersion: string | null
}

/** 资料引用下拉里的委托名称；研究委托接上项目与版本，后台委托的来源是固定文字，不显示。 */
function referenceLabel(d: typeof Delegation._output) {
  const goal = d.terms.goal.length > 40 ? d.terms.goal.slice(0, 40) + '…' : d.terms.goal
  return d.terms.source && d.schedule?.purpose !== 'agent' ? `${goal} · ${d.terms.source}` : goal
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
  const references = useQuery({
    queryKey: ['material-references'],
    gcTime: 0,
    queryFn: async () =>
      (await (
        await fetch('/api/private/materials/references')
      ).json()) as MaterialRefRow[],
  })
  const delegations = useQuery({
    queryKey: ['delegations'],
    gcTime: 0,
    queryFn: async () =>
      Delegations.parse(
        await (await fetch('/api/private/delegations')).json(),
      ),
  })

  const [name, setName] = useState('')
  const [source, setSource] = useState('')
  const [purpose, setPurpose] = useState('')
  const [text, setText] = useState('')
  const [allowModel, setAllowModel] = useState(false)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<{
    kind: 'ok' | 'error'
    text: string
  } | null>(null)

  async function refreshAll() {
    await client.invalidateQueries({ queryKey: ['materials'] })
    await client.invalidateQueries({ queryKey: ['material-references'] })
  }

  const availableDelegations =
    delegations.data?.filter((d) => d.state !== 'Cancelled') ?? []

  return (
    <section className="settings-section">
      <form
        className="settings-card"
        onSubmit={async (e) => {
          e.preventDefault()
          if (busy) return
          if (!name.trim() || !source.trim() || !purpose.trim() || !text.trim()) {
            setFeedback({
              kind: 'error',
              text: '请完整填写资料名称、来源、用途与内容',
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
            if (response?.ok) {
              setName('')
              setSource('')
              setPurpose('')
              setText('')
              setAllowModel(false)
              setFeedback({
                kind: 'ok',
                text: allowModel
                  ? '已保存个人资料新版本'
                  : '已保存个人资料新版本。没有勾选“允许已授权模型处理”，助手在对话和委托里读不到这份资料；需要时在下方资料卡片上点“允许模型处理”。',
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
              保存你希望助手了解的资料，例如简历、项目背景、笔记或偏好说明。每次更新生成只读版本；只有勾选允许模型处理的资料，助手才能读取，并且只按你填写的用途使用。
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
                  setName(file.name.replace(/\.[^.]+$/, ''))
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
              required
              maxLength={200}
              value={source}
              onChange={(e) => setSource(e.target.value)}
              placeholder="粘贴或上传文件名"
            />
          </label>
          <label>
            用途
            <input
              name="purpose"
              required
              maxLength={200}
              value={purpose}
              onChange={(e) => setPurpose(e.target.value)}
              placeholder="如：了解我的技术背景"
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
          delegations={availableDelegations}
          references={
            references.data?.filter((r) => r.material === item.id) ?? []
          }
          onChanged={refreshAll}
        />
      ))}
    </section>
  )
}

function MaterialCard({
  item,
  delegations,
  references,
  onChanged,
}: {
  item: typeof Material._output
  delegations: (typeof Delegation._output)[]
  references: MaterialRefRow[]
  onChanged: () => Promise<void>
}) {
  const [refMode, setRefMode] = useState<'dynamic' | 'fixed'>('dynamic')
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
                  ? `已生成 v${next}，助手可以按用途读取这份资料`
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
              <strong>v{v.version}</strong> ·{' '}
              {formatTime(v.created)} · {v.source} · {v.purpose}{' '}
              · {v.allowModel ? '允许模型处理' : '仅本地'} ·{' '}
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
            const ok = await post(
              '/' + item.id + '/versions',
              {
                name: item.name,
                text,
                source: data.get('source'),
                purpose: data.get('purpose'),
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
              <input name="source" required />
            </label>
            <label>
              用途
              <input name="purpose" required />
            </label>
          </div>
          <label className="checkbox-inline">
            <input name="allowModel" type="checkbox" />
            <span>允许已授权模型处理</span>
          </label>
          <div className="form-actions">
            <button type="submit">创建新版本</button>
            {versionError && <span role="alert" className="inline-feedback error">{versionError}</span>}
          </div>
        </form>
      </details>

      {delegations.length > 0 ? (
        <form
          className="compact-form ref-bind-form"
          onSubmit={(e) => {
            e.preventDefault()
            const data = new FormData(e.currentTarget)
            const mode = String(data.get('mode'))
            void post(
              '/references',
              {
                delegation: data.get('delegation'),
                material: item.id,
                mode,
                version: mode === 'fixed' ? data.get('version') : undefined,
              },
              '已建立资料引用',
            )
          }}
        >
          <div className={refMode === 'fixed' ? 'form-grid-3' : 'form-grid-2'}>
            <label>
              引用到委托
              <select name="delegation" required>
                {delegations.map((d) => (
                  <option key={d.id} value={d.id}>
                    {referenceLabel(d)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              引用方式
              <select
                name="mode"
                value={refMode}
                onChange={(e) =>
                  setRefMode(e.target.value as 'dynamic' | 'fixed')
                }
              >
                <option value="dynamic">跟随最新版本</option>
                <option value="fixed">锁定历史版本</option>
              </select>
            </label>
            {refMode === 'fixed' && (
              <label>
                固定版本
                <select name="version">
                  {item.versions.map((v) => (
                    <option key={v.id} value={v.id}>
                      v{v.version}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          <div className="form-actions">
            <button type="submit" className="quiet btn-sm">
              建立资料引用
            </button>
          </div>
        </form>
      ) : (
        <small className="muted-hint">
          暂无活跃委托可绑定此资料（在「助手」中建立委托后可在此关联）。
        </small>
      )}

      {references.length > 0 && (
        <div className="ref-pill-list">
          {references.map((r) => {
            const matched = delegations.find((d) => d.id === r.delegation)
            const title = matched
              ? matched.terms.source || matched.terms.goal.slice(0, 24)
              : r.delegation.slice(0, 8)
            return (
              <small key={r.id} className="turn-tag">
                {r.mode === 'dynamic' ? '动态引用' : '固定引用'} → {title}
              </small>
            )
          })}
        </div>
      )}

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
