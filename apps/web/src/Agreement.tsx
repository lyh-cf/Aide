import './delegation-ux.css'
import { ARTIFACT_KIND_LABELS, openArtifactDrawer, useArtifacts } from './ArtifactDrawer.js'
import { formatFileSize } from './AttachedImage.js'
import { SchedulePanel } from './Schedule.js'
import React, { useState } from 'react'
import { Delegation, Delegations, DeletionImpact, describeCadence } from '@aide/contracts'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { formatTime } from './time.js'
import { flash } from './locate.js'

const base = '/api/private/delegations'
const maxClause = 16000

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
          'artifacts',
          'browser-sites',
          'channels',
          'notifications',
          'chat',
          'chat-topics',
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

function OriginButton({ onLocate }: { onLocate: () => void }) {
  return (
    <button type="button" className="quiet btn-sm origin-button" onClick={onLocate}>
      查看原消息
    </button>
  )
}

export function Agreement({ item, onLocate }: { item: typeof Delegation._output; onLocate?: () => void }) {
  const client = useQueryClient()
  const [error, setError] = useState('')
  const [impact, setImpact] = useState<typeof DeletionImpact._output>()
  const dialog = React.useRef<HTMLDialogElement>(null)
  const [editing, setEditing] = useState(false)
  const [revTerms, setRevTerms] = useState(item.terms)
  const [busy, setBusy] = useState(false)
  const [taskOpen, setTaskOpen] = useState(false)
  const [saved, setSaved] = useState('')
  const longTask =
    item.terms.deliverable.length > 140 || item.terms.deliverable.split('\n').length > 3

  React.useEffect(() => setRevTerms(item.terms), [item.terms])

  const background = item.schedule.purpose === 'agent'
  const { data: allArtifacts = [] } = useArtifacts(background)
  const producedArtifacts = React.useMemo(() => {
    if (!background) return []
    const matched = allArtifacts
      .filter((art) => art.delegationId === item.id)
      .map((art) => ({
        id: art.id,
        kind: art.kind,
        title: art.title,
        version: art.currentVersion,
      }))
    if (matched.length > 0) return matched
    if (item.latestArtifact) {
      return [
        {
          id: item.latestArtifact.id,
          kind: item.latestArtifact.kind,
          title: item.latestArtifact.title,
          version: item.latestArtifact.version,
        },
      ]
    }
    return []
  }, [allArtifacts, background, item.id, item.latestArtifact])

  const checkHealth = React.useMemo(() => {
    if (!background || !item.lastCheckAt || !item.lastCheckOutcome) return null
    const when = formatTime(item.lastCheckAt, item.schedule.timezone)
    if (item.lastCheckOutcome === 'no_change') {
      const silentSuffix =
        item.silentChecksCount > 0
          ? `（已静默检查 ${item.silentChecksCount} 次）`
          : ''
      return {
        tone: 'badge-muted',
        text: `最近巡检 ${when} · 检查正常，暂无新变化${silentSuffix}`,
      }
    }
    if (item.lastCheckOutcome === 'delivered') {
      return {
        tone: 'badge-ok',
        text: `最近交付 ${when}`,
      }
    }
    if (item.lastCheckOutcome === 'cap_paused') {
      return {
        tone: 'badge-warn',
        text: `最近巡检 ${when} · 今日后台调用已达安全上限，已自动暂停`,
      }
    }
    return {
      tone: 'badge-warn',
      text: `最近巡检 ${when} · 执行失败，请检查模型或网络后重试`,
    }
  }, [
    background,
    item.lastCheckAt,
    item.lastCheckOutcome,
    item.schedule.timezone,
    item.silentChecksCount,
  ])

  const liveRun =
    !!item.runState &&
    ['queued', 'running', 'waiting_for_input', 'retry_scheduled'].includes(
      item.runState,
    )
  const hasFuture =
    liveRun ||
    (item.schedule.status === 'active' && item.schedule.nextRun !== null)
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
    await Promise.all([
      client.invalidateQueries({ queryKey: ['delegations'] }),
      client.invalidateQueries({ queryKey: ['artifacts'] }),
      client.invalidateQueries({ queryKey: ['notifications'] }),
      client.invalidateQueries({ queryKey: ['chat'] }),
    ])
  }

  async function runNow() {
    if (busy || liveRun) return
    setBusy(true)
    setError('')
    setSaved('')
    try {
      const response = await fetch(base + '/' + item.id + '/run-now', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }).catch(() => null)
      if (!response?.ok) {
        setError(
          response?.status === 422
            ? '请先在设置中配置并验证模型'
            : response?.status === 409
              ? '当前正在执行中，请稍候'
              : '立即执行失败，请刷新后重试',
        )
      } else {
        setSaved('已触发立即执行')
      }
      await refresh()
    } finally {
      setBusy(false)
    }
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
      if (!response?.ok) return setError('删除失败，请先停止当前执行后重试')
      dialog.current?.close()
      setImpact(undefined)
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  async function reviseTask(e: React.FormEvent) {
    e.preventDefault()
    if (busy) return
    const fields = {
      goal: revTerms.goal.trim(),
      deliverable: revTerms.deliverable.trim(),
      acceptance: revTerms.acceptance.trim(),
    }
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

  return (
    <section className="agreement" id={'delegation-' + item.id} tabIndex={-1}>
      <div className="agreement-header">
        <div className="agreement-status-line">
          <small>当前状态</small>
          <strong className={'status-badge ' + statusTone}>{status}</strong>
          {onLocate && <OriginButton onLocate={onLocate} />}
        </div>
        <div className="agreement-meta-chips">
          <span className="status-badge badge-muted">
            {background ? '后台委托' : item.schedule.purpose === 'research' ? '源码研究' : '来源观察'}
          </span>{' '}
          · 约定 v{item.revision}
        </div>
      </div>

      <h3>{item.terms.goal}</h3>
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
      {background && checkHealth && (
        <div className="delegation-health-row" aria-label="巡检健康状态">
          <span className={'status-badge ' + checkHealth.tone}>
            {checkHealth.text}
          </span>
        </div>
      )}
      {background && (item.latestTurn || producedArtifacts.length > 0) && (
        <div className="controls delegation-deliverables-row">
          {item.latestTurn && (
            <button
              type="button"
              className="quiet btn-sm"
              onClick={() =>
                window.dispatchEvent(
                  new CustomEvent('aide:view', {
                    detail: { view: '主对话', origin: item.latestTurn },
                  }),
                )
              }
            >
              查看最近一次结果
            </button>
          )}
          {producedArtifacts.map((art) => (
            <button
              key={art.id}
              type="button"
              className="quiet btn-sm delegation-artifact-chip"
              aria-label={`打开产物 ${art.title}`}
              onClick={() => openArtifactDrawer(art.id)}
            >
              <span className="status-badge badge-ok">
                {ARTIFACT_KIND_LABELS[art.kind]}
              </span>
              <span>{art.title}</span>
              <small>v{art.version}</small>
            </button>
          ))}
        </div>
      )}
      {item.usage && (
        <small className="muted-hint" aria-label="执行用量">
          已执行 {item.usage.runs} 次
        </small>
      )}

      <div className="controls agreement-controls">
        {background &&
          (item.state === 'Active' || item.state === 'Paused') &&
          !ended(item) && (
            <button
              type="button"
              className="btn-sm"
              disabled={busy || liveRun}
              onClick={() => void runNow()}
            >
              {liveRun ? '执行中…' : '立即执行'}
            </button>
          )}
        {background &&
          (item.state === 'Active' || item.state === 'Paused') &&
          !editing && (
            <button
              type="button"
              className="quiet btn-sm"
              onClick={() => {
                setSaved('')
                setEditing(true)
              }}
            >
              修改
            </button>
          )}
        {item.state === 'Active' && (liveRun || (background && hasFuture)) && !item.control && (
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
              <small>每次要做的事</small>
              <div>{item.terms.deliverable}</div>
            </div>
            <div>
              <small>完成标准</small>
              <div>{item.terms.acceptance}</div>
            </div>
            <div>
              <small>停止方式</small>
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
                  v{version.revision} · {formatTime(version.created)}
                </strong>
                <div>{version.terms.goal}</div>
                <small>{version.terms.acceptance}</small>
              </li>
            ))}
          </ul>
        </details>
      </div>

      {editing && background && (
        <form className="revision-form compact-form" onSubmit={reviseTask}>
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
          <small className="muted-hint">
            保存后立即生效，从下次执行开始按新的要求。执行时间在下方“设置持续运行计划”里改。
          </small>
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

      {background && (
        <p className="muted-hint">
          执行时可读取「资料与记忆」中允许外部模型处理的资料，并可联网搜索和读取公开网页。
        </p>
      )}
      <SchedulePanel delegation={item.id} schedule={item.schedule} />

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

function ended(item: typeof Delegation._output) {
  return item.state === 'Active' && item.schedule.purpose === 'agent' && item.schedule.status === 'expired'
}

function indexLine(item: typeof Delegation._output) {
  const cadence = describeCadence(item.schedule)
  return workLabel(item) + (cadence ? ' · ' + cadence : '')
}

function workLabel(item: typeof Delegation._output) {
  if (item.control) return '处理操作中'
  if (item.state === 'Cancelled') return '已取消'
  if (item.state === 'Completed') return '已完成'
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
  const [filter, setFilter] = useState<'all' | 'active' | 'inactive'>(
    'all',
  )

  const items = data ?? []
  const filtered = items.filter((item) => {
    if (filter === 'active') return live(item)
    if (filter === 'inactive') return inactive(item)
    return true
  })

  const query = items.length > 1 ? search.trim().toLowerCase() : ''
  const matches = filtered.filter(({ terms }) =>
    [terms.goal, terms.deliverable, terms.source].some((value) =>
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

  const filterOptions: ReadonlyArray<
    readonly ['all' | 'active' | 'inactive', string]
  > = [
    ['all', `全部 (${items.length})`],
    ['active', `执行与待处理 (${items.filter(live).length})`],
    ['inactive', `已暂停、取消或完成 (${items.filter(inactive).length})`],
  ]

  return (
    <section className={'delegations-page' + (showIndex ? ' with-index' : '')}>
      <div className="delegation-browser">
        {items.length > 0 && (
          <div className="delegations-toolbar">
            <div className="filter-pills" role="group" aria-label="委托筛选">
              {filterOptions.map(([key, label]) => (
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
              placeholder="搜索委托名称或内容"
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
              <strong>还没有委托。在主对话里说说想交给我的事。</strong>
              <span>
                比如每天定时推送、到点提醒，或者需要查很多资料的调研，关掉网页也会继续做。
              </span>
            </div>
            {onStartInChat && (
              <div className="form-actions">
                <button type="button" onClick={onStartInChat}>
                  去主对话交代任务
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

        <ArtifactsLibrarySection locate={locate} />
      </div>
    </section>
  )
}

function ArtifactsLibrarySection({ locate }: { locate: (id: string) => void }) {
  const { data: artifacts = [], isError, refetch } = useArtifacts()

  return (
    <section className="artifacts-library-section" aria-label="产物库">
      <div className="card-header-row">
        <div>
          <h2>产物库</h2>
          <span className="card-desc">
            集中保存对话、后台委托与容器沙盒生成的正式文档、图表与数据成果。
          </span>
        </div>
        {artifacts.length > 0 && (
          <span className="status-badge badge-muted">{artifacts.length} 份产物</span>
        )}
      </div>

      {isError && (
        <div role="alert" className="inline-feedback error">
          产物库读取失败{' '}
          <button type="button" className="quiet btn-sm" onClick={() => void refetch()}>
            重试
          </button>
        </div>
      )}

      {!isError && artifacts.length === 0 && (
        <p className="muted-hint">
          暂无正式产物。在对话或后台委托中生成的深度报告、出行攻略、沙盒图表与数据表格会自动沉淀到这里。
        </p>
      )}

      {artifacts.length > 0 && (
        <div className="artifacts-library-grid">
          {artifacts.map((art) => (
            <article key={art.id} className="artifact-library-card">
              <div className="artifact-library-meta">
                <div className="artifact-library-badges">
                  <span className="status-badge badge-ok">
                    {ARTIFACT_KIND_LABELS[art.kind]}
                  </span>
                  <span className="status-badge badge-muted">
                    v{art.currentVersion}
                    {art.currentVersion > 1 ? ' · 最新' : ''}
                  </span>
                  <small className="muted-hint">
                    {formatFileSize(art.size)} · {formatTime(art.updatedAt)}
                  </small>
                </div>
                <h3>{art.title}</h3>
                {art.summary && <p className="artifact-library-summary">{art.summary}</p>}
              </div>
              <div className="controls">
                <button
                  type="button"
                  className="btn-sm"
                  aria-label={`预览 ${art.title}`}
                  onClick={() => openArtifactDrawer(art.id)}
                >
                  预览
                </button>
                <a
                  className="quiet btn-sm download-link-btn"
                  href={`/api/private/artifacts/${art.id}/download`}
                  download
                >
                  下载
                </a>
                {art.turnId && (
                  <button
                    type="button"
                    className="quiet btn-sm"
                    onClick={() => locate(art.turnId!)}
                  >
                    定位对话
                  </button>
                )}
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  )
}
