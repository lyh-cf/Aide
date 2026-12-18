import { ReportReader } from './ReportReader.js'
import React, { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  Matches,
  Resources,
  Resource,
  ModelInfo,
  ResearchStatus,
} from '@aide/contracts'
import { formatTime } from './time.js'

const api = '/api/private/resources'
const scopes = {
  once: '仅本次执行',
  delegation: '此委托',
  research: '源码研究用途',
}
const utf8Encoder = new TextEncoder()
const allowedFolderExt =
  /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|json|md|txt|py|rs|go|java|kt|c|cpp|h|rb|toml|yaml|yml|lock)$/i

function post(path: string, body: object) {
  return fetch(api + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => null)
}

export function Access({ delegation }: { delegation: string }) {
  const { data: recipient } = useQuery({
    queryKey: ['model'],
    gcTime: 0,
    queryFn: async () =>
      ModelInfo.parse(await (await fetch('/api/private/model')).json()),
  })
  const [kind, setKind] = useState<'file' | 'folder' | 'directory'>('file')
  const [folderFiles, setFolderFiles] = useState<
    { name: string; text: string }[]
  >([])
  const [folderLabel, setFolderLabel] = useState('')
  const { data, refetch } = useQuery({
    queryKey: ['resources', delegation],
    gcTime: 0,
    queryFn: async () =>
      Resources.parse(await (await fetch(api + '/' + delegation)).json()),
  })
  const { data: researchState } = useQuery({
    queryKey: ['research', delegation],
    gcTime: 0,
    queryFn: async () => {
      const res = await fetch('/api/private/research/' + delegation)
      return res.ok ? ResearchStatus.parse(await res.json()) : null
    },
  })
  const [note, setNote] = useState('')
  const [grantBusy, setGrantBusy] = useState(false)

  const collapseGrantForm =
    Boolean(researchState?.submitted) && !researchState?.decision

  const grantForm = (
    <form
      className="compact-form resource-grant-form"
      onSubmit={async (e) => {
        e.preventDefault()
        if (grantBusy) return
        const form = e.currentTarget
        const fields = new FormData(form)
        let payload: Record<string, unknown>
        if (kind === 'file') {
          const file = fields.get('file') as File
          if (!file?.size || file.size > 524288) {
            setNote('请选择 512 KiB 以内的非空文本文件')
            return
          }
          payload = { file: { name: file.name, text: await file.text() } }
        } else if (kind === 'folder') {
          if (!folderFiles.length) {
            setNote('请先选择包含代码或文档的项目文件夹（或多份源码文件）')
            return
          }
          payload = {
            label: folderLabel || undefined,
            files: folderFiles,
          }
        } else {
          payload = { directory: fields.get('directory') }
        }
        setGrantBusy(true)
        const result = await post('', {
          delegation,
          scope: fields.get('scope'),
          model: fields.has('model'),
          recipient,
          ...payload,
        })
        setGrantBusy(false)
        if (!result?.ok) {
          setNote(
            kind === 'directory'
              ? '无法授权主机目录：请确认启动时已设置 AIDE_SOURCE_ROOT，或改用「上传项目文件夹」直接在浏览器导入'
              : '无法授权，请检查文件大小与模型配置',
          )
          return
        }
        form.reset()
        setFolderFiles([])
        setFolderLabel('')
        setNote('')
        await refetch()
      }}
    >
      <div className="form-grid-2">
        <label>
          资料来源
          <select
            value={kind}
            onChange={(e) => {
              setKind(e.target.value as 'file' | 'folder' | 'directory')
              setNote('')
            }}
          >
            <option value="file">上传单个文件</option>
            <option value="folder">上传项目文件夹（无需主机配置）</option>
            <option value="directory">主机目录（AIDE_SOURCE_ROOT）</option>
          </select>
        </label>
        <label>
          授权范围
          <select name="scope">
            {Object.entries(scopes).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>

      {kind === 'file' ? (
        <label>
          上传文本文件
          <input type="file" name="file" required />
        </label>
      ) : kind === 'folder' ? (
        <div className="folder-picker-block">
          <div className="form-grid-2">
            <label>
              选择本地项目文件夹
              <input
                type="file"
                multiple
                {...({
                  webkitdirectory: '',
                } as React.InputHTMLAttributes<HTMLInputElement>)}
                onChange={async (e) => {
                  const rawList = Array.from(e.target.files ?? [])
                  if (!rawList.length) return
                  const collected: { name: string; text: string }[] = []
                  let bytes = 0
                  let rootDir = ''
                  // 同级有 src 时 dist 是构建产物；已发布的包往往只有 dist，此时它就是要读的代码
                  const relPaths = rawList.map((f) =>
                    ((f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name)
                      .replace(/\\/g, '/')
                      .split('/')
                      .filter(Boolean)
                      .slice(1),
                  )
                  const sourceParents = new Set(
                    relPaths.flatMap((parts) => {
                      const at = parts.indexOf('src')
                      return at >= 0 && at < parts.length - 1 ? [parts.slice(0, at).join('/')] : []
                    }),
                  )
                  const buildOutput = (parts: string[]) =>
                    parts.some((s, i) => s === 'dist' && i < parts.length - 1 && sourceParents.has(parts.slice(0, i).join('/')))
                  for (const f of rawList) {
                    const rel = (
                      (f as File & { webkitRelativePath?: string })
                        .webkitRelativePath || f.name
                    ).replace(/\\/g, '/')
                    const parts = rel.split('/').filter(Boolean)
                    if (!rootDir && parts.length > 1) rootDir = parts[0]!
                    const normalizedRel =
                      parts.length > 1 ? parts.slice(1).join('/') : rel
                    if (
                      !normalizedRel ||
                      normalizedRel
                        .split('/')
                        .some(
                          (s) =>
                            s.startsWith('.') ||
                            ['node_modules', 'vendor'].includes(s),
                        ) ||
                      buildOutput(normalizedRel.split('/')) ||
                      !allowedFolderExt.test(normalizedRel) ||
                      /^(?:credentials|secrets?)[.]/i.test(
                        parts.at(-1) ?? f.name,
                      ) ||
                      f.size === 0 ||
                      f.size > 524288
                    )
                      continue
                    if (bytes + f.size > 16777216 || collected.length >= 2000)
                      break
                    const text = await f.text()
                    if (text.includes('\0')) continue
                    bytes += utf8Encoder.encode(text).byteLength
                    collected.push({ name: normalizedRel, text })
                  }
                  setFolderFiles(collected)
                  setFolderLabel(
                    rootDir
                      ? `${rootDir}（${collected.length} 个源码文件）`
                      : `${collected.length} 个源码文件`,
                  )
                  setNote(
                    collected.length
                      ? ''
                      : '所选目录中未找到符合要求的源码或文档文件（已自动跳过 node_modules / 隐藏文件 / >512KiB 文件）',
                  )
                }}
              />
            </label>
            <label>
              或多选源码文件
              <input
                type="file"
                multiple
                onChange={async (e) => {
                  const rawList = Array.from(e.target.files ?? [])
                  if (!rawList.length) return
                  const collected: { name: string; text: string }[] = []
                  let bytes = 0
                  for (const f of rawList) {
                    const rel = (
                      (f as File & { webkitRelativePath?: string })
                        .webkitRelativePath || f.name
                    ).replace(/\\/g, '/')
                    if (
                      !rel ||
                      rel
                        .split('/')
                        .some(
                          (s) =>
                            !s ||
                            s.startsWith('.') ||
                            ['node_modules', 'dist', 'vendor'].includes(s),
                        ) ||
                      !allowedFolderExt.test(rel) ||
                      /^(?:credentials|secrets?)[.]/i.test(
                        rel.split('/').at(-1) ?? f.name,
                      ) ||
                      f.size === 0 ||
                      f.size > 524288
                    )
                      continue
                    if (bytes + f.size > 16777216 || collected.length >= 2000)
                      break
                    const text = await f.text()
                    if (text.includes('\0')) continue
                    bytes += utf8Encoder.encode(text).byteLength
                    collected.push({ name: rel, text })
                  }
                  setFolderFiles(collected)
                  setFolderLabel(`${collected.length} 个源码文件`)
                  setNote(
                    collected.length
                      ? ''
                      : '未找到符合要求的非空源码或文本文件',
                  )
                }}
              />
            </label>
          </div>
          {folderFiles.length > 0 && (
            <small className="inline-feedback ok">
              已准备只读快照：{folderLabel}（自动过滤 node_modules、隐藏文件、密钥文件名，以及同级有 src 时的 dist 构建产物）
            </small>
          )}
        </div>
      ) : (
        <>
          <label>
            主机子目录
            <input
              required
              name="directory"
              placeholder="例如 projects/alpha（相对于 AIDE_SOURCE_ROOT）"
            />
          </label>
          <small className="card-desc">
            保存授权时的代码与文档只读快照，自动排除隐藏文件、符号链接、依赖与构建目录（单文件上限
            512 KiB）。若未配置 AIDE_SOURCE_ROOT，可切换为「上传项目文件夹」。
          </small>
        </>
      )}

      <div className="grant-consent-row">
        <label className="consent">
          <input
            key={JSON.stringify(recipient)}
            disabled={!recipient?.model}
            name="model"
            type="checkbox"
          />
          <span>允许外部模型处理</span>
        </label>
        <button type="submit" className="btn-sm" disabled={grantBusy}>
          {grantBusy ? '正在建立快照…' : '授予只读访问'}
        </button>
      </div>
      <small className="card-desc">
        仅限当前已验证模型接收文件名、相对路径与相关原文片段；撤销后立即停止后续访问。
      </small>
      {note && <span className="inline-feedback error">{note}</span>}
    </form>
  )

  return (
    <section className="resource-access-block">
      <Research
        delegation={delegation}
        ids={data?.filter((g) => g.recipient).map((g) => g.id) ?? []}
      />
      <div className="resource-section-header">
        <h4>研究资料</h4>
        <small className="recipient-tag">
          {recipient?.model
            ? '接收方 · ' + recipient.base + ' · ' + recipient.model
            : '尚未验证模型，仅可本地搜索'}
        </small>
      </div>
      {data?.map((item) => (
        <Source
          key={item.id}
          item={item}
          delegation={delegation}
          refresh={() => void refetch()}
        />
      ))}
      {collapseGrantForm ? (
        <details className="nested-disclosure">
          <summary>+ 追加或更新授权资料（当前已绑定 {data?.length ?? 0} 项）</summary>
          {grantForm}
        </details>
      ) : (
        grantForm
      )}
    </section>
  )
}

function Source({
  item,
  delegation,
  refresh,
}: {
  item: typeof Resource._output
  delegation: string
  refresh: () => void
}) {
  const [hits, setHits] = useState<typeof Matches._output>()
  const [note, setNote] = useState('')
  return (
    <form
      className="compact-form granted-source-card"
      onSubmit={async (e) => {
        e.preventDefault()
        const response = await post('/' + item.id + '/search', {
          delegation,
          query: new FormData(e.currentTarget).get('query'),
        })
        setHits(response?.ok ? Matches.parse(await response.json()) : undefined)
        setNote(response?.ok ? '' : '资料已不可用')
      }}
    >
      <div className="card-header-row">
        <div>
          <strong>{item.label}</strong>
          <small className="meta-line">
            {' '}
            · {scopes[item.scope]} ·{' '}
            {item.recipient ? '允许模型处理' : '仅本地'} · {item.count} 个文件
          </small>
        </div>
        <button
          type="button"
          className="quiet btn-sm"
          onClick={async () => {
            const response = await post('/' + item.id + '/revoke', {})
            if (!response?.ok) setNote('撤销失败')
            refresh()
          }}
        >
          撤销授权
        </button>
      </div>
      <div className="inline-search-row">
        <label className="flex-1">
          查找资料
          <input name="query" required placeholder="输入关键词查找快照原文" />
        </label>
        <button type="submit" className="quiet btn-sm">
          查找原文
        </button>
      </div>
      {hits?.map((hit) => (
        <div key={hit.file + ':' + hit.line} className="source-hit-line">
          <code>
            {hit.file} L{hit.line}
          </code>
          　{hit.text}
        </div>
      ))}
      {hits?.length === 0 && <small className="muted-hint">未找到匹配原文</small>}
      {note && <small className="inline-feedback error">{note}</small>}
    </form>
  )
}

function Research({ delegation, ids }: { delegation: string; ids: string[] }) {
  const draft = React.useRef<HTMLDivElement>(null)
  const path = '/api/private/research/' + delegation
  const [notice, setNotice] = useState('')
  const [decisionNote, setDecisionNote] = useState('')
  const [reportVersion, setReportVersion] = useState<string>()
  const { data, refetch } = useQuery({
    queryKey: ['research', delegation],
    gcTime: 0,
    queryFn: async () => ResearchStatus.parse(await (await fetch(path)).json()),
  })
  if (!data) return null
  const acceptanceTitle = data.acceptance
    ? data.acceptance.status === 'complete'
      ? '验收完成'
      : data.acceptance.status === 'needs_decision'
        ? '仍需决定'
        : '部分结果'
    : ''
  const pending =
    data.control === 'pause'
      ? '正在暂停'
      : data.control === 'cancel'
        ? '正在取消'
        : data.control === 'resume'
          ? '正在恢复'
          : data.control === 'stop_future'
            ? '正在停止未来'
            : ''
  const heading =
    pending ||
    (data.decision ? '需要你的决定' : '') ||
    acceptanceTitle ||
    data.gap ||
    (data.draft
      ? '草稿待验收'
      : data.state === 'running'
        ? '正在研究'
        : data.state === 'paused'
          ? '已暂停'
          : data.state === 'cancelled'
            ? '已取消'
            : '等待研究资料')
  const checkStatus = {
    passed: '通过',
    failed: '未通过',
    manual: '需人工核对',
  }
  const headingTone =
    data.acceptance?.status === 'complete'
      ? 'badge-ok'
      : data.decision || data.state === 'paused'
        ? 'badge-warn'
        : 'badge-muted'

  return (
    <section className="research-progress-panel">
      <div className="research-heading-bar">
        <div className="controls">
          <span className={'status-badge ' + headingTone}>{heading}</span>
          {data.state === 'running' && (
            <small className="live-step-meta">
              已执行 {data.calls} 轮推理 · 已核实 {data.evidence.length} 段源码
            </small>
          )}
        </div>
        {!data.submitted && ids.length > 0 && (
          <button
            type="button"
            onClick={async () => {
              const res = await fetch(path, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ids }),
              })
              setNotice(res.ok ? 'submitted' : 'failed')
              await refetch()
            }}
          >
            资料已备齐，开始研究
          </button>
        )}
      </div>

      {notice === 'submitted' && (data.state === 'queued' || data.state === 'running') && (
        <div className="inline-feedback ok">已提交研究</div>
      )}
      {notice === 'failed' && <div className="inline-feedback error">请检查授权与模型配置</div>}

      {(data.versions.length > 0 || Boolean(data.acceptance)) && (
        <div className="trust-triad-grid" aria-label="交付三问摘要">
          <div className="triad-cell">
            <small>交付了什么</small>
            <strong>
              {data.versions.length > 0
                ? `源码研究报告（共 ${data.versions.length} 个版本）`
                : '部分草稿待核对'}
            </strong>
          </div>
          <div className="triad-cell">
            <small>我凭什么相信</small>
            <strong>
              {data.evidence.length > 0
                ? `已读 ${data.evidence.length} 个源码片段 · 快照 SHA-256 已锁定`
                : '尚无已读源码快照'}
            </strong>
          </div>
          <div className="triad-cell">
            <small>还有什么需要我决定</small>
            <strong>
              {data.decision
                ? '请在下方面板补充资料或确认处理方式'
                : data.acceptance?.status === 'complete'
                  ? '抽查引用语义，或选中段落返工/追踪'
                  : '核对缺口后决定是否继续'}
            </strong>
          </div>
        </div>
      )}

      {data.acceptance && (
        <section
          className={'acceptance acceptance-' + data.acceptance.status}
          aria-label="验收结果"
        >
          <h4>{acceptanceTitle}</h4>
          <ul>
            {data.acceptance.items.map((item) => (
              <li key={item.key} data-state={item.status}>
                <strong>
                  {item.label} · {checkStatus[item.status]}
                </strong>
                <div>{item.detail}</div>
              </li>
            ))}
          </ul>
          <p>{data.acceptance.next}</p>
          <small>
            验收时间 {formatTime(data.acceptance.checkedAt)}
          </small>
        </section>
      )}

      {data.decision && (
        <section className="decision" aria-label="待决定">
          <h4>需要你的决定</h4>
          <p>{data.decision.reason}</p>
          <p>
            <strong>所需：</strong>
            {data.decision.needed}
          </p>
          <div className="controls">
            {data.decision.reason.includes('单次费用上界') && (
              <button
                type="button"
                onClick={() =>
                  window.dispatchEvent(
                    new CustomEvent('aide:view', {
                      detail: { view: '设置', target: 'settings-model' },
                    }),
                  )
                }
              >
                前往配置单次费用上界
              </button>
            )}
            {data.decision.options.map((option) => (
              <button
                key={option.value}
                type="button"
                className={option.value === 'cancel' ? 'quiet' : ''}
                onClick={async () => {
                  const res = await fetch(path + '/decision', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      decision: data.decision!.id,
                      choice: option.value,
                    }),
                  }).catch(() => null)
                  setDecisionNote(
                    res?.ok
                      ? option.value === 'cancel'
                        ? '已请求取消研究'
                        : '已重新排队，等待继续研究'
                      : '无法继续：请先补充并授权资料，或确认任务仍可恢复',
                  )
                  await refetch()
                }}
              >
                {option.label}
              </button>
            ))}
          </div>
          {decisionNote && (
            <div role="alert" className="inline-feedback warn">
              {decisionNote}
            </div>
          )}
        </section>
      )}

      {data.notices.map((item, index) => (
        <div className="notice" role="status" key={index}>
          {item.text}
        </div>
      ))}

      <div className="research-actions-row">
        {data.versions.length > 0 && (
          <ReportReader
            path={path + '/report'}
            version={reportVersion}
            versions={data.versions}
            delegation={delegation}
            onVersionChange={setReportVersion}
            onChecked={() => void refetch()}
          />
        )}
        {data.versions.length > 1 && (
          // 没选过版本时读最新一版，最新一版按选中显示
          <div className="reader-version-pills" role="group" aria-label="报告版本">
            {[...data.versions].reverse().map((item, index, all) => {
              const latest = index === all.length - 1
              const selected = reportVersion ? reportVersion === item.id : latest
              return (
                <button
                  key={item.id}
                  type="button"
                  className="quiet btn-sm"
                  aria-pressed={selected}
                  onClick={() => setReportVersion(latest ? undefined : item.id)}
                >
                  报告 v{index + 1}
                  {latest && ' · 最新'}
                </button>
              )
            })}
          </div>
        )}
        {data.draft && (
          <button
            type="button"
            className="quiet btn-sm"
            onClick={() => draft.current?.focus()}
          >
            查看草稿
          </button>
        )}
      </div>

      <details className="nested-disclosure">
        <summary>执行记录</summary>
        <div className="exec-log-grid">
          <div>创建于 {formatTime(data.created)}</div>
          <div>执行尝试 · {data.attempt ?? '尚未开始'}</div>
          <div>
            模型请求 {data.calls} 次 · 估算上界{' '}
            {(data.reserved / 1000000).toFixed(2)} 美元（非实际账单）
            {data.actual !== null &&
              ` · 实际 ${(data.actual / 1000000).toFixed(2)} 美元`}
          </div>
          <div>
            实际费用：
            {data.actual === null
              ? '未知（未取得供应商账单）'
              : `${(data.actual / 1000000).toFixed(2)} 美元`}
          </div>
          {data.retries > 0 && <div>技术重试 {data.retries} 次</div>}
          {data.retryAt && (
            <div>下次重试 {formatTime(data.retryAt)}</div>
          )}
          {data.lastError && <div>最近错误：{data.lastError}</div>}
        </div>
      </details>

      {data.evidence.length > 0 && (
        <div className="evidence-summary-box">
          <h4>已读取 {data.evidence.length} 个源码片段</h4>
          <div className="evidence-chip-list">
            {data.evidence.map((e, i) => (
              <span key={i} className="evidence-chip">
                {e.path} L{e.line}–{e.end}
              </span>
            ))}
          </div>
        </div>
      )}

      {data.draft && (
        <div
          tabIndex={-1}
          ref={draft}
          className="draft-preview-box"
          style={{ whiteSpace: 'pre-wrap' }}
        >
          {data.draft}
        </div>
      )}
    </section>
  )
}
