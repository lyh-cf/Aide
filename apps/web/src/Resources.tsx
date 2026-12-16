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

const api = '/api/private/resources'
const scopes = {
  once: '仅本次执行',
  delegation: '此委托',
  research: '源码研究用途',
}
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
  const [kind, setKind] = useState('file')
  const { data, refetch } = useQuery({
    queryKey: ['resources', delegation],
    gcTime: 0,
    queryFn: async () =>
      Resources.parse(await (await fetch(api + '/' + delegation)).json()),
  })
  const [note, setNote] = useState('')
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
      <form
        className="compact-form resource-grant-form"
        onSubmit={async (e) => {
          e.preventDefault()
          const form = e.currentTarget
          const fields = new FormData(form)
          const file = fields.get('file') as File
          if (kind === 'file' && (!file.size || file.size > 524288)) {
            setNote('请选择 512 KiB 以内的非空文本文件')
            return
          }
          const result = await post('', {
            delegation,
            scope: fields.get('scope'),
            model: fields.has('model'),
            recipient,
            ...(kind === 'file'
              ? { file: { name: file.name, text: await file.text() } }
              : { directory: fields.get('directory') }),
          })
          if (!result?.ok) {
            setNote('无法授权，请检查文件和模型配置')
            return
          }
          form.reset()
          setNote('')
          await refetch()
        }}
      >
        <div className="form-grid-2">
          <label>
            资料来源
            <select value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="file">上传文件</option>
              <option value="directory">主机目录</option>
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
              512 KiB）。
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
          <button type="submit" className="btn-sm">
            授予只读访问
          </button>
        </div>
        <small className="card-desc">
          仅限当前已验证模型接收文件名、相对路径与相关原文片段；撤销后立即停止后续访问。
        </small>
        {note && <span className="inline-feedback error">{note}</span>}
      </form>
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
  return (
    <section className="research-progress-panel">
      <div className="research-heading-bar">
        <span className="status-badge badge-muted">{heading}</span>
        {!data.submitted && ids.length > 0 && (
          <button
            type="button"
            onClick={async () => {
              const res = await fetch(path, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ids }),
              })
              setNotice(res.ok ? '已提交研究' : '请检查授权与模型配置')
              await refetch()
            }}
          >
            资料已备齐，开始研究
          </button>
        )}
      </div>

      {notice && <div className="inline-feedback ok">{notice}</div>}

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
            验收时间 {new Date(data.acceptance.checkedAt).toLocaleString()}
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
            delegation={delegation}
            onChecked={() => void refetch()}
          />
        )}
        {data.versions.length > 1 && (
          <div className="controls" aria-label="报告版本">
            {[...data.versions].reverse().map((item, index) => (
              <button
                key={item.id}
                type="button"
                className={reportVersion === item.id ? 'btn-sm' : 'quiet btn-sm'}
                onClick={() => setReportVersion(item.id)}
              >
                报告 v{index + 1}
              </button>
            ))}
            <button
              type="button"
              className={!reportVersion ? 'btn-sm' : 'quiet btn-sm'}
              onClick={() => setReportVersion(undefined)}
            >
              最新
            </button>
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
          <div>创建于 {new Date(data.created).toLocaleString()}</div>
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
            <div>下次重试 {new Date(data.retryAt).toLocaleString()}</div>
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
