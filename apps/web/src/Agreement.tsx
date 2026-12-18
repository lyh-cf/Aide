import './delegation-ux.css'
import { Access } from './Resources.js'
import { defaultSchedule, ScheduleFields, SchedulePanel } from './Schedule.js'
import { ObservationPanel } from './Observations.js'
import { JobPanel } from './JobPanel.js'
import { TrackingPanel } from './TrackingPanel.js'
import React, { useState } from 'react'
import { Delegation, Delegations, DeletionImpact, describeCadence } from '@aide/contracts'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { formatTime } from './time.js'
import { flash } from './locate.js'

const base = '/api/private/delegations'
type AgreementTerms = (typeof Delegation._output)['terms']
const maxClause = 16000
const maxSource = 512
const maxBudget = 1000000

function termsIssue(terms: AgreementTerms, confirm: boolean) {
  for (const [key, label] of [
    ['goal', '研究目标'],
    ['deliverable', '交付物'],
    ['acceptance', '验收条件'],
    ['stop', '终止条件'],
  ] as const) {
    const value = terms[key].trim()
    if (!value) return `请填写${label}`
    if (value.length > maxClause) return `${label}不能超过 ${maxClause} 个字符`
  }
  if (terms.source.trim().length > maxSource)
    return `项目与版本不能超过 ${maxSource} 个字符`
  if (
    !Number.isInteger(terms.budget) ||
    terms.budget < 0 ||
    terms.budget > maxBudget
  )
    return `费用上限需为 0–${maxBudget} 的整数美元`
  if (confirm && !terms.source.trim()) return '请填写项目与版本'
  return ''
}

const progressStreams = new WeakMap<
  ReturnType<typeof useQueryClient>,
  { events: EventSource; refs: number }
>()

export function useDelegations(enabled = true) {
  const client = useQueryClient()
  React.useEffect(() => {
    if (!enabled) return
    let entry = progressStreams.get(client)
    if (!entry) {
      const events = new EventSource('/api/private/progress')
      let last = -1
      events.onopen = () => {
        last = -1
      }
      events.onmessage = (event) => {
        const version = Number(event.data)
        if (!Number.isSafeInteger(version) || version <= last) return
        last = version
        for (const key of [
          'delegations',
          'resources',
          'research',
          'observations',
          'jobs',
          'tracking',
        ]) {
          const filter = { queryKey: [key] }
          void client
            .cancelQueries(filter)
            .then(() => client.invalidateQueries(filter))
        }
      }
      entry = { events, refs: 0 }
      progressStreams.set(client, entry)
    }
    entry.refs += 1
    return () => {
      const current = progressStreams.get(client)
      if (!current) return
      current.refs -= 1
      if (current.refs <= 0) {
        current.events.close()
        progressStreams.delete(client)
      }
    }
  }, [client, enabled])
  return useQuery({
    queryKey: ['delegations'],
    enabled,
    gcTime: 0,
    queryFn: async () => Delegations.parse(await (await fetch(base)).json()),
  })
}

// onLocate：在「我的委托」里传入，卡片头部显示「查看原消息」；对话页里卡片就在原消息下方，不传
export function Agreement({ item, onLocate }: { item: typeof Delegation._output; onLocate?: () => void }) {
  return item.state === 'Draft' ? (
    <DraftAgreement item={item} onLocate={onLocate} />
  ) : (
    <WorkAgreement item={item} onLocate={onLocate} />
  )
}

function OriginButton({ onLocate }: { onLocate: () => void }) {
  return (
    <button type="button" className="quiet btn-sm origin-button" onClick={onLocate}>
      查看原消息
    </button>
  )
}

function WorkAgreement({ item, onLocate }: { item: typeof Delegation._output; onLocate?: () => void }) {
  const client = useQueryClient()
  const [error, setError] = useState('')
  const [impact, setImpact] = useState<typeof DeletionImpact._output>()
  const dialog = React.useRef<HTMLDialogElement>(null)
  const [editing, setEditing] = useState(false)
  const [revTerms, setRevTerms] = useState(item.terms)
  const [busy, setBusy] = useState(false)
  const [taskOpen, setTaskOpen] = useState(false)
  const [saved, setSaved] = useState('')
  // 执行指令超过约 3 行时默认折叠，避免卡片被长指令撑满
  const longTask =
    item.terms.deliverable.length > 140 || item.terms.deliverable.split('\n').length > 3

  React.useEffect(() => setRevTerms(item.terms), [item.terms])

  const background = item.schedule?.purpose === 'agent'
  const live =
    !!item.runState &&
    ['queued', 'running', 'waiting_for_input', 'retry_scheduled'].includes(
      item.runState,
    )
  const hasFuture =
    live ||
    (item.schedule?.status === 'active' && item.schedule.nextRun !== null)
  const status =
    item.control === 'pause'
      ? '正在暂停'
      : item.control === 'cancel'
        ? '正在取消'
        : item.control === 'resume'
          ? '正在恢复'
          : item.control === 'stop_future'
            ? '正在停止未来'
            : item.state === 'Paused'
              ? '已暂停'
              : item.state === 'Completed'
                ? '已完成'
                : item.state === 'Cancelled'
                ? '已取消'
                : ended(item)
                ? '已结束'
                : item.futureStopped
                  ? '约定已生效 · 仅未来已停止'
                  : '约定已生效'

  const statusTone =
    item.state === 'Cancelled' || item.state === 'Completed' || ended(item)
      ? 'badge-muted'
      : item.state === 'Paused' || item.control
        ? 'badge-warn'
        : 'badge-ok'

  async function refresh() {
    await client.invalidateQueries({ queryKey: ['delegations'] })
    await client.invalidateQueries({ queryKey: ['research'] })
    await client.invalidateQueries({ queryKey: ['resources'] })
  }

  async function act(action: 'pause' | 'resume' | 'cancel' | 'stop_future') {
    if (busy) return
    setBusy(true)
    try {
      const response = await fetch(base + '/' + item.id + '/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      }).catch(() => null)
      setError(response?.ok ? '' : '控制失败，请刷新后重试')
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  async function openDelete() {
    setError('')
    const response = await fetch(base + '/' + item.id + '/delete-impact').catch(
      () => null,
    )
    if (!response?.ok) return setError('无法读取删除影响')
    setImpact(DeletionImpact.parse(await response.json()))
    dialog.current?.showModal()
  }

  async function confirmDelete() {
    if (busy) return
    setBusy(true)
    try {
      const response = await fetch(base + '/' + item.id + '/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: true }),
      }).catch(() => null)
      if (!response?.ok) return setError('删除失败，请先停止当前 Run 后重试')
      dialog.current?.close()
      setImpact(undefined)
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  async function proposeRevision(e: React.FormEvent) {
    e.preventDefault()
    if (busy) return
    if (background) return reviseTask()
    const issue = termsIssue(revTerms, true)
    if (issue) return setError(issue)
    setBusy(true)
    try {
      const response = await fetch(base + '/' + item.id + '/revisions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(revTerms),
      }).catch(() => null)
      setError(response?.ok ? '' : '保存修订失败，请检查当前状态')
      if (response?.ok) setEditing(false)
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  /** 后台委托只改名称、每次要做的事与完成标准，保存后立即生效。 */
  async function reviseTask() {
    const fields = { goal: revTerms.goal.trim(), deliverable: revTerms.deliverable.trim(), acceptance: revTerms.acceptance.trim() }
    if (!fields.goal) return setError('请填写名称')
    if (!fields.deliverable) return setError('请填写每次要做的事')
    if (!fields.acceptance) return setError('请填写完成标准')
    setBusy(true)
    try {
      const response = await fetch(base + '/' + item.id + '/task-terms', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(fields),
      }).catch(() => null)
      setError(response?.ok ? '' : '保存失败，请刷新后重试')
      if (response?.ok) {
        setEditing(false)
        setSaved('已保存，下次执行按新的要求')
      }
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  async function confirmRevision(revisionId: string) {
    if (busy) return
    setBusy(true)
    try {
      const response = await fetch(
        base + '/' + item.id + '/revisions/' + revisionId + '/confirm',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ confirm: true }),
        },
      ).catch(() => null)
      setError(response?.ok ? '' : '确认修订失败')
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  async function discardRevision(revisionId: string) {
    if (busy) return
    setBusy(true)
    try {
      const response = await fetch(
        base + '/' + item.id + '/revisions/' + revisionId + '/discard',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        },
      ).catch(() => null)
      setError(response?.ok ? '' : '放弃修订失败')
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="agreement" id={'delegation-' + item.id} tabIndex={-1}>
      <div className="agreement-header">
        <div className="agreement-status-line">
          <small>当前状态</small>
          <strong className={'status-badge ' + statusTone}>{status}</strong>
          {onLocate && <OriginButton onLocate={onLocate} />}
        </div>
        <div className="agreement-meta-chips">
          {background ? (
            <>
              <span className="status-badge badge-muted">后台委托</span> · 约定 v{item.revision}
            </>
          ) : (
            <>
              {item.terms.source} · 约定 v{item.revision} · 上限 ${item.terms.budget}
            </>
          )}
        </div>
      </div>

      <h3>{item.terms.goal}</h3>
      {background && item.schedule && (
        <div className="muted-hint">
          <strong aria-label="执行规律">{describeCadence(item.schedule)}</strong>
          <p
            aria-label="每次要做的事"
            className={'delegation-task' + (longTask && !taskOpen ? ' clamped' : '')}
          >
            {item.terms.deliverable}
          </p>
          {longTask && (
            <button
              type="button"
              className="btn-sm quiet"
              aria-expanded={taskOpen}
              onClick={() => setTaskOpen(!taskOpen)}
            >
              {taskOpen ? '收起' : '展开全部'}
            </button>
          )}
        </div>
      )}
      {background && item.latestTurn && (
        <div className="controls">
          <button
            type="button"
            className="quiet btn-sm"
            onClick={() =>
              window.dispatchEvent(
                new CustomEvent('aide:view', {
                  detail: { view: '助手', origin: item.latestTurn },
                }),
              )
            }
          >
            查看最近一次结果
          </button>
        </div>
      )}
      {item.usage && (
        <small className="muted-hint" aria-label="执行用量">
          已执行 {item.usage.runs} 次 · 模型调用 {item.usage.calls} 次 · 输入{' '}
          {item.usage.inputTokens.toLocaleString()} tokens（缓存命中{' '}
          {item.usage.cacheTokens.toLocaleString()}）· 输出{' '}
          {item.usage.outputTokens.toLocaleString()} tokens
        </small>
      )}

      <div className="controls agreement-controls">
        {(item.state === 'Active' || item.state === 'Paused') &&
          !item.pending &&
          !editing && (
            <button
              type="button"
              className="quiet btn-sm"
              onClick={() => {
                setSaved('')
                setEditing(true)
              }}
            >
              {background ? '修改' : '提出修订'}
            </button>
          )}
        {item.state === 'Active' && (live || (item.schedule?.purpose === 'agent' && hasFuture)) && !item.control && (
          <button
            type="button"
            className="quiet btn-sm"
            disabled={busy}
            onClick={() => void act('pause')}
          >
            暂停
          </button>
        )}
        {item.state === 'Paused' && !item.control && (
          <button
            type="button"
            className="btn-sm"
            disabled={busy}
            onClick={() => void act('resume')}
          >
            恢复
          </button>
        )}
        {item.state !== 'Cancelled' && item.control !== 'cancel' && (
          <button
            type="button"
            className="quiet btn-sm"
            disabled={busy}
            onClick={() => void act('cancel')}
          >
            取消委托
          </button>
        )}
        {!item.futureStopped && !item.control && hasFuture && (
          <button
            type="button"
            className="quiet btn-sm"
            disabled={busy}
            onClick={() => void act('stop_future')}
          >
            只停未来
          </button>
        )}
        <button
          type="button"
          className="quiet btn-sm danger-quiet"
          disabled={busy}
          onClick={() => void openDelete()}
        >
          删除委托
        </button>
      </div>

      {saved && !error && (
        <span role="status" className="inline-feedback ok">
          {saved}
        </span>
      )}
      {error && (
        <span role="alert" className="inline-feedback error">
          {error}
        </span>
      )}

      <div className="agreement-disclosures">
        <details className="nested-disclosure">
          <summary>查看约定</summary>
          <div className="terms-grid">
            <div>
              <small>交付物</small>
              <div>{item.terms.deliverable}</div>
            </div>
            <div>
              <small>验收条件</small>
              <div>{item.terms.acceptance}</div>
            </div>
            <div>
              <small>终止条件</small>
              <div>{item.terms.stop}</div>
            </div>
          </div>
        </details>
        <details className="nested-disclosure">
          <summary>历史版本（{item.revisions.length}）</summary>
          <ul className="revisions">
            {item.revisions.map((version) => (
              <li key={version.revision}>
                <strong>
                  v{version.revision} ·{' '}
                  {formatTime(version.created)}
                </strong>
                <div>{version.terms.goal}</div>
                <small>
                  {version.terms.source} · 上限 ${version.terms.budget} ·{' '}
                  {version.terms.acceptance}
                </small>
              </li>
            ))}
          </ul>
        </details>
      </div>

      {editing && background && (
        <form className="revision-form compact-form" onSubmit={proposeRevision}>
          <h3>修改这项委托</h3>
          <label>
            名称
            <input
              maxLength={maxClause}
              value={revTerms.goal}
              onChange={(e) => setRevTerms({ ...revTerms, goal: e.target.value })}
            />
          </label>
          <label>
            每次要做的事
            <textarea
              rows={8}
              maxLength={maxClause}
              className="bordered-textarea"
              value={revTerms.deliverable}
              onChange={(e) => setRevTerms({ ...revTerms, deliverable: e.target.value })}
            />
          </label>
          <label>
            完成标准
            <textarea
              rows={3}
              maxLength={maxClause}
              className="bordered-textarea"
              value={revTerms.acceptance}
              onChange={(e) => setRevTerms({ ...revTerms, acceptance: e.target.value })}
            />
          </label>
          <small className="muted-hint">保存后立即生效，从下次执行开始按新的要求。执行时间在下方“设置持续运行计划”里改。</small>
          <div className="controls">
            <button type="submit" disabled={busy}>
              保存
            </button>
            <button
              type="button"
              className="quiet"
              onClick={() => {
                setEditing(false)
                setRevTerms(item.terms)
              }}
            >
              取消
            </button>
          </div>
        </form>
      )}

      {editing && !background && (
        <form className="revision-form compact-form" onSubmit={proposeRevision}>
          <h3>提出新版本</h3>
          <label>
            研究目标
            <textarea
              maxLength={maxClause}
              className="bordered-textarea"
              value={revTerms.goal}
              onChange={(e) =>
                setRevTerms({ ...revTerms, goal: e.target.value })
              }
            />
          </label>
          <div className="form-grid-2">
            <label>
              项目与版本
              <input
                maxLength={maxSource}
                value={revTerms.source}
                onChange={(e) =>
                  setRevTerms({ ...revTerms, source: e.target.value })
                }
              />
            </label>
            <label>
              费用上限（美元）
              <input
                type="number"
                min="0"
                max={maxBudget}
                step="1"
                value={revTerms.budget}
                onChange={(e) =>
                  setRevTerms({ ...revTerms, budget: Number(e.target.value) })
                }
              />
            </label>
          </div>
          <label>
            交付物
            <input
              maxLength={maxClause}
              value={revTerms.deliverable}
              onChange={(e) =>
                setRevTerms({ ...revTerms, deliverable: e.target.value })
              }
            />
          </label>
          <div className="form-grid-2">
            <label>
              验收条件
              <textarea
                maxLength={maxClause}
                className="bordered-textarea"
                value={revTerms.acceptance}
                onChange={(e) =>
                  setRevTerms({ ...revTerms, acceptance: e.target.value })
                }
              />
            </label>
            <label>
              终止条件
              <textarea
                maxLength={maxClause}
                className="bordered-textarea"
                value={revTerms.stop}
                onChange={(e) =>
                  setRevTerms({ ...revTerms, stop: e.target.value })
                }
              />
            </label>
          </div>
          <div className="controls">
            <button type="submit" disabled={busy}>
              保存修订
            </button>
            <button
              type="button"
              className="quiet"
              onClick={() => {
                setEditing(false)
                setRevTerms(item.terms)
              }}
            >
              取消
            </button>
          </div>
        </form>
      )}

      {item.pending && (
        <section className="revision-pending" aria-label="待应用修订">
          <h4>
            {item.pending.confirmed
              ? '已确认，等待安全边界应用'
              : item.pending.requiresConfirmation
                ? '待确认：扩大费用或权限'
                : '待应用修订'}
          </h4>
          <small>
            提交时间 {formatTime(item.pending.created)} · 基于 v
            {item.pending.baseRevision}
          </small>
          <ul>
            {item.pending.changes.map((change) => (
              <li key={change}>{change}</li>
            ))}
          </ul>
          <details>
            <summary>查看修订原文</summary>
            <div>{item.pending.terms.goal}</div>
            <div>
              {item.pending.terms.source} · 上限 ${item.pending.terms.budget}
            </div>
            <div>{item.pending.terms.deliverable}</div>
            <div>{item.pending.terms.acceptance}</div>
            <div>{item.pending.terms.stop}</div>
          </details>
          {!item.pending.confirmed && (
            <div className="controls">
              <button
                type="button"
                disabled={busy}
                onClick={() => void confirmRevision(item.pending!.id)}
              >
                {item.pending.requiresConfirmation
                  ? '确认扩大并应用'
                  : '应用修订'}
              </button>
              <button
                type="button"
                className="quiet"
                disabled={busy}
                onClick={() => void discardRevision(item.pending!.id)}
              >
                放弃修订
              </button>
            </div>
          )}
        </section>
      )}

      {background ? (
        <p className="muted-hint">
          执行时可读取「设置 → 个人资料」中允许外部模型处理的资料，并可联网搜索和读取公开网页。
        </p>
      ) : (
        <Access delegation={item.id} />
      )}
      {item.schedule && (
        <SchedulePanel delegation={item.id} schedule={item.schedule} />
      )}
      {!background && item.state !== 'Cancelled' && item.state !== 'Completed' && (
        <>
          <ObservationPanel delegation={item.id} />
          <JobPanel delegation={item.id} />
          <TrackingPanel delegation={item.id} />
        </>
      )}

      <dialog ref={dialog} aria-label="删除委托确认" className="confirm-dialog">
        {impact && (
          <>
            <h3>删除“{item.terms.goal}”</h3>
            <p>请确认本次删除范围及保留内容：</p>
            <ul>
              {impact.effects.map((effect) => (
                <li key={effect}>{effect}</li>
              ))}
            </ul>
            {!impact.canDelete && (
              <div role="alert" className="inline-feedback error">
                {impact.reason}
              </div>
            )}
            <div className="controls">
              <button
                type="button"
                disabled={!impact.canDelete}
                onClick={() => void confirmDelete()}
              >
                确认删除
              </button>
              <button
                type="button"
                className="quiet"
                onClick={() => dialog.current?.close()}
              >
                保留
              </button>
            </div>
          </>
        )}
      </dialog>
    </section>
  )
}

function DraftAgreement({ item, onLocate }: { item: typeof Delegation._output; onLocate?: () => void }) {
  const [terms, setTerms] = useState(item.terms)
  const [plan, setPlan] = useState(() => defaultSchedule())
  const client = useQueryClient()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const issue = termsIssue(terms, true)
  const draftIssue = termsIssue(terms, false)

  if (item.state === 'Active')
    return (
      <section className="agreement" id={'delegation-' + item.id} tabIndex={-1}>
        <small>当前状态</small> <strong>约定已生效</strong>
        <h3>{item.terms.goal}</h3>
        <div>
          {item.terms.source} · 约定 v{item.revision} · 上限 $
          {item.terms.budget}
        </div>
        <Access delegation={item.id} />
        <details>
          <summary>查看约定</summary>
          <div>{item.terms.deliverable}</div>
          <div>{item.terms.acceptance}</div>
          <div>{item.terms.stop}</div>
        </details>
      </section>
    )

  return (
    <form
      id={'delegation-' + item.id}
      className="agreement draft-card"
      tabIndex={-1}
      onChange={() => setError('')}
      onSubmit={async (e) => {
        e.preventDefault()
        if (busy) return
        if (issue) return setError(issue)
        setBusy(true)
        try {
          const response = await fetch(base + '/' + item.id + '/confirm', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ terms, plan }),
          }).catch(() => null)
          if (!response?.ok) setError('确认失败，请检查约定并刷新状态')
          else setError('')
          await client.invalidateQueries({ queryKey: ['delegations'] })
        } finally {
          setBusy(false)
        }
      }}
    >
      <div className="card-header-row">
        <h2>委托草稿</h2>
        {onLocate && <OriginButton onLocate={onLocate} />}
        {error ? (
          <span
            role="alert"
            className={
              error === '草稿已保存'
                ? 'inline-feedback ok'
                : 'inline-feedback error'
            }
          >
            {error}
          </span>
        ) : issue ? (
          <small role="status" className="status-badge badge-warn">
            {issue}
          </small>
        ) : null}
      </div>

      <label>
        研究目标
        <textarea
          maxLength={maxClause}
          rows={3}
          className="bordered-textarea"
          value={terms.goal}
          onChange={(e) => setTerms({ ...terms, goal: e.target.value })}
        />
      </label>

      <div className="form-grid-2">
        <label>
          项目与版本
          <input
            maxLength={maxSource}
            value={terms.source}
            placeholder="例如：aide@v1.0"
            onChange={(e) => setTerms({ ...terms, source: e.target.value })}
          />
        </label>
        <label>
          费用上限（美元）
          <input
            type="number"
            min="0"
            max={maxBudget}
            step="1"
            value={terms.budget}
            onChange={(e) =>
              setTerms({ ...terms, budget: Number(e.target.value) })
            }
          />
          <span className="budget-quick-chips">
            {[1, 2, 5, 10].map((usd) => (
              <button
                key={usd}
                type="button"
                className={
                  terms.budget === usd
                    ? 'preset-chip active'
                    : 'quiet preset-chip'
                }
                onClick={() => setTerms({ ...terms, budget: usd })}
              >
                ${usd}
              </button>
            ))}
          </span>
        </label>
      </div>

      <span className="card-desc">
        仅可只读检查指定的上传资料或服务主机目录。读取及模型处理需另行授权。不保证明早完成；0
        表示不允许付费调用，价格无法核实时不启动模型。
      </span>

      <label>
        交付物
        <input
          maxLength={maxClause}
          value={terms.deliverable}
          onChange={(e) => setTerms({ ...terms, deliverable: e.target.value })}
        />
      </label>

      <div className="form-grid-2">
        <label>
          验收条件
          <textarea
            maxLength={maxClause}
            rows={2}
            className="bordered-textarea"
            value={terms.acceptance}
            onChange={(e) => setTerms({ ...terms, acceptance: e.target.value })}
          />
        </label>
        <label>
          终止条件
          <textarea
            maxLength={maxClause}
            rows={2}
            className="bordered-textarea"
            value={terms.stop}
            onChange={(e) => setTerms({ ...terms, stop: e.target.value })}
          />
        </label>
      </div>

      <details className="nested-disclosure">
        <summary>持续运行计划</summary>
        <ScheduleFields value={plan} onChange={setPlan} />
      </details>

      <div className="form-actions">
        <button type="submit" disabled={!!issue || busy}>
          确认委托
        </button>
        <button
          type="button"
          className="quiet"
          disabled={busy}
          onClick={async () => {
            if (busy) return
            if (draftIssue) return setError(draftIssue)
            setBusy(true)
            try {
              const response = await fetch(base + '/' + item.id + '/save', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(terms),
              }).catch(() => null)
              setError(response?.ok ? '草稿已保存' : '保存失败，请检查约定')
              await client.invalidateQueries({ queryKey: ['delegations'] })
            } finally {
              setBusy(false)
            }
          }}
        >
          保存草稿
        </button>
        <button
          type="button"
          className="quiet"
          disabled={busy}
          onClick={async () => {
            if (busy) return
            setBusy(true)
            try {
              const res = await command(item.id, 'discard')
              if (!res?.ok) setError('放弃失败，请刷新后重试')
              await client.invalidateQueries({ queryKey: ['delegations'] })
            } finally {
              setBusy(false)
            }
          }}
        >
          放弃草稿
        </button>
      </div>
    </form>
  )
}

/** 后台委托到了结束时间，计划已到期、不再执行。 */
function ended(item: typeof Delegation._output) {
  return item.state === 'Active' && item.schedule?.purpose === 'agent' && item.schedule.status === 'expired'
}

/** 目录里委托名称下的一行：状态，研究委托接项目与版本；后台委托的来源是固定文字，不显示。 */
function indexLine(item: typeof Delegation._output) {
  const source = item.schedule?.purpose === 'agent' ? '' : item.terms.source
  return workLabel(item) + (source ? ' · ' + source : '')
}

function workLabel(item: typeof Delegation._output) {
  if (item.control) return '处理操作中'
  if (item.state === 'Draft') return '草稿'
  if (item.state === 'Cancelled') return '已取消'
  if (item.state === 'Completed') return '已完成'
  if (item.pending) return '待确认修订'
  if (item.state === 'Paused') return '已暂停'
  if (ended(item)) return '已结束'
  switch (item.runState) {
    case 'waiting_for_input':
      return '等你补充'
    case 'queued':
      return '排队中'
    case 'running':
      return '执行中'
    case 'retry_scheduled':
      return '等待重试'
    case 'cancelled':
      return '本次已取消'
    case 'succeeded':
      return '本次已完成'
    case 'failed':
      return '本次未成功'
    default:
      return '已生效'
  }
}

const live = (item: typeof Delegation._output) => item.state === 'Active' && !ended(item)
const inactive = (item: typeof Delegation._output) =>
  item.state === 'Paused' || item.state === 'Cancelled' || item.state === 'Completed' || ended(item)

export function DelegationList({
  locate,
  onStartInChat,
}: {
  locate: (id: string) => void
  onStartInChat?: () => void
}) {
  const { data, isError, refetch } = useDelegations()
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<'all' | 'active' | 'draft' | 'inactive'>(
    'all',
  )

  const items = data ?? []
  const filtered = items.filter((item) => {
    if (filter === 'active') return live(item)
    if (filter === 'draft') return item.state === 'Draft'
    if (filter === 'inactive') return inactive(item)
    return true
  })

  const query = items.length > 1 ? search.trim().toLowerCase() : ''
  const matches = filtered.filter(({ terms }) =>
    [terms.goal, terms.source].some((value) =>
      value.toLowerCase().includes(query),
    ),
  )
  const matchingIds = new Set(matches.map((item) => item.id))
  const showIndex = items.length > 1

  if (!data)
    return isError ? (
      <div role="alert">
        委托读取失败 <button onClick={() => void refetch()}>重新读取</button>
      </div>
    ) : (
      <p role="status">正在读取委托…</p>
    )

  return (
    <section className={'delegations-page' + (showIndex ? ' with-index' : '')}>
      <div className="delegation-browser">
        {items.length > 0 && (
          <div className="delegations-toolbar">
            <div className="filter-pills" role="group" aria-label="委托筛选">
              {(
                [
                  ['all', `全部 (${items.length})`],
                  [
                    'active',
                    `执行与待处理 (${items.filter(live).length})`,
                  ],
                  [
                    'draft',
                    `草稿 (${items.filter((d) => d.state === 'Draft').length})`,
                  ],
                  [
                    'inactive',
                    `已暂停、取消或完成 (${items.filter(inactive).length})`,
                  ],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={
                    filter === key ? 'preset-chip active' : 'quiet preset-chip'
                  }
                  aria-pressed={key === filter}
                  onClick={() => setFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        )}

        {showIndex && (
          <nav className="delegation-index" aria-label="委托目录">
            <input
              type="search"
              aria-label="搜索委托"
              placeholder="搜索目标、项目或版本"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {filtered.length > 0 && !matches.length && (
              <small role="status">没有匹配的委托</small>
            )}
            <div className="delegation-links">
              {matches.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="quiet"
                  aria-label={
                    '打开委托 ' + item.terms.goal + ' ' + indexLine(item)
                  }
                  onClick={() => {
                    const el = document.getElementById('delegation-' + item.id)
                    el?.focus({ preventScroll: true })
                    el?.scrollIntoView({ block: 'start' })
                    if (el) flash(el)
                  }}
                >
                  <span>{item.terms.goal}</span>
                  <small>{indexLine(item)}</small>
                </button>
              ))}
            </div>
          </nav>
        )}
      </div>
      <div className="delegation-details">
        {items.length === 0 && (
          <div className="empty-welcome">
            <div>
              <strong>还没有委托。在助手里说说想交给我的事。</strong>
              <span>
                比如每天定时推送、到点提醒，或者需要查很多资料的调研，关掉网页也会继续做。
              </span>
            </div>
            {onStartInChat && (
              <div className="form-actions">
                <button type="button" onClick={onStartInChat}>
                  去助手交代任务
                </button>
              </div>
            )}
          </div>
        )}

        {items.length > 0 && filtered.length === 0 && (
          <div className="empty-welcome">
            <span>当前筛选条件下没有委托。</span>
          </div>
        )}

        {items.map((item) => (
          <div
            key={item.id}
            hidden={!matchingIds.has(item.id)}
            className="delegation-item-wrap"
          >
            <Agreement item={item} onLocate={() => locate(item.origin)} />
          </div>
        ))}
      </div>
    </section>
  )
}

export function command(id: string, action: 'discard' | 'reference') {
  return fetch(base + '/' + id + '/' + action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  }).catch(() => null)
}
