import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { ArtifactRef, Delegation, Delegations, DeletionImpact, SchedulePlan, ScheduleState, TaskTermsInput, Terms } from '@aide/contracts'
import { nextRunFor } from '../scheduler/index.js'

export type DraftKind = 'research'

// 研究执行记录的中间状态只在本模块读取，不进入 Web 或模型的委托列表。
const PendingRevision = z.object({
  id: z.uuid(),
  baseRevision: z.number().int(),
  terms: Terms,
  created: z.number().int(),
  requiresConfirmation: z.boolean(),
  confirmed: z.boolean(),
  changes: z.array(z.string()),
})
const DelegationRecords = Delegation.extend({
  state: Delegation.shape.state.or(z.literal('Draft')),
  schedule: ScheduleState.nullable(),
  pending: PendingRevision.nullable(),
}).array()

const fieldLabels: Record<keyof typeof Terms._output, string> = {
  goal: '研究目标',
  source: '项目与版本',
  budget: '费用上限',
  deliverable: '交付物',
  acceptance: '验收条件',
  stop: '终止条件',
}
function changes(
  before: typeof Terms._output,
  after: typeof Terms._output,
) {
  return (Object.keys(fieldLabels) as (keyof typeof Terms._output)[])
    .filter((key) => before[key] !== after[key])
    .map(
      (key) =>
        `${fieldLabels[key]}：${String(before[key])} → ${String(after[key])}`,
    )
}

export function openDelegations(db: Database.Database) {
  const readRows = (scheduledOnly: boolean) =>
    db
      .prepare(
        `SELECT d.id,d.origin,d.state,d.revision,json(d.terms) AS terms,
          d.lastCheckAt,d.lastCheckOutcome,d.silentChecksCount,
          r.control AS control,
          COALESCE(r.state,(SELECT r2.state FROM runs r2 WHERE r2.delegation=d.id AND r2.revision=d.revision ORDER BY r2.rowid DESC LIMIT 1),
            (SELECT CASE t.state WHEN 'retry' THEN 'retry_scheduled' ELSE t.state END FROM task_runs t WHERE t.delegation=d.id ORDER BY t.rowid DESC LIMIT 1)) AS runState,
          CASE WHEN s.status='future_stopped' THEN 1 ELSE 0 END AS futureStopped,
          s.status AS scheduleStatus,s.plan AS schedulePlan,s.nextRun AS scheduleNextRun,
          s.lastRun AS scheduleLastRun,s.missed AS scheduleMissed
         FROM delegations d LEFT JOIN runs r ON r.delegation=d.id AND r.revision=d.revision
          AND r.state NOT IN ('succeeded','cancelled','failed')
         LEFT JOIN schedules s ON s.delegation=d.id
         WHERE ? = 0 OR (d.state <> 'Draft' AND s.plan IS NOT NULL)
         ORDER BY CASE WHEN r.control IN ('pause','cancel') THEN 0
          WHEN r.state='waiting_for_input' THEN 0
          WHEN r.state IN ('running','queued') THEN 1 ELSE 2 END, d.rowid DESC`,
      )
      .all(Number(scheduledOnly))
      .map((raw) => {
        const row = raw as {
          id: string
          terms: string
          lastCheckAt: number | null
          lastCheckOutcome: string | null
          silentChecksCount: number | null
          futureStopped: number
          scheduleStatus: string | null
          schedulePlan: string | null
          scheduleNextRun: number | null
          scheduleLastRun: number | null
          scheduleMissed: number | null
        }
        const current = Terms.parse(JSON.parse(row.terms))
        const revisions = db
          .prepare(
            'SELECT revision,terms,created FROM agreements WHERE delegation=? ORDER BY revision',
          )
          .all(row.id) as { revision: number; terms: string; created: number }[]
        const pendingRaw = scheduledOnly ? undefined : db
          .prepare(
            'SELECT * FROM revisions WHERE delegation=? AND appliedAt IS NULL AND abandonedAt IS NULL ORDER BY rowid DESC LIMIT 1',
          )
          .get(row.id) as
          | {
              id: string
              baseRevision: number
              terms: string
              created: number
              requiresConfirmation: number
              confirmedAt: number | null
            }
          | undefined
        const pending = pendingRaw
          ? {
              id: pendingRaw.id,
              baseRevision: pendingRaw.baseRevision,
              terms: Terms.parse(JSON.parse(pendingRaw.terms)),
              created: pendingRaw.created,
              requiresConfirmation: !!pendingRaw.requiresConfirmation,
              confirmed: pendingRaw.confirmedAt !== null,
              changes: changes(current, Terms.parse(JSON.parse(pendingRaw.terms))),
            }
          : null
        const schedule = row.schedulePlan
          ? ScheduleState.parse({
              ...JSON.parse(row.schedulePlan),
              status: row.scheduleStatus,
              nextRun: row.scheduleNextRun,
              lastRun: row.scheduleLastRun,
              missed: row.scheduleMissed ?? 0,
            })
          : null
        const usage = db
          .prepare(
            'SELECT COUNT(*) AS runs,SUM(calls) AS calls,SUM(inputTokens) AS inputTokens,SUM(outputTokens) AS outputTokens,SUM(cacheTokens) AS cacheTokens FROM task_runs WHERE delegation=?',
          )
          .get(row.id) as { runs: number; calls: number | null; inputTokens: number | null; outputTokens: number | null; cacheTokens: number | null }
        const latestTurn = db
          .prepare("SELECT turn FROM task_runs WHERE delegation=? AND state='succeeded' AND turn IS NOT NULL ORDER BY rowid DESC LIMIT 1")
          .pluck()
          .get(row.id) as string | undefined
        const latestArtifactRow = db
          .prepare(
            `SELECT a.id, a.kind, a.title, v.version, v.mimeType, v.size, v.summary, v.attachmentId
             FROM artifacts a
             JOIN artifact_versions v ON v.artifactId = a.id AND v.version = a.currentVersion
             WHERE a.delegationId = ?
             ORDER BY a.updatedAt DESC, a.rowid DESC
             LIMIT 1`,
          )
          .get(row.id) as
          | {
              id: string
              kind: 'markdown' | 'image' | 'data' | 'file'
              title: string
              version: number
              mimeType: string
              size: number
              summary: string
              attachmentId: string | null
            }
          | undefined
        return {
          latestTurn: latestTurn ?? null,
          ...row,
          silentChecksCount: row.silentChecksCount ?? 0,
          latestArtifact: latestArtifactRow ? ArtifactRef.parse(latestArtifactRow) : null,
          terms: current,
          futureStopped: !!row.futureStopped,
          schedule,
          usage: usage.runs
            ? {
                runs: usage.runs,
                calls: usage.calls ?? 0,
                inputTokens: usage.inputTokens ?? 0,
                outputTokens: usage.outputTokens ?? 0,
                cacheTokens: usage.cacheTokens ?? 0,
              }
            : null,
          revisions: revisions.map((item) => ({
            ...item,
            terms: JSON.parse(item.terms),
          })),
          pending,
        }
      })
  function draftTerms(_kind: DraftKind, goal: string, source: string) {
    return Terms.parse({
      goal,
      source,
      budget: 0,
      deliverable: 'Markdown 研究报告',
      acceptance: '逐条引用固定版本源码，区分 SDK 与应用实现，标注证据缺口。',
      stop: '完成验收、预算耗尽或授权撤销时停止。',
    })
  }
  const confirm = db.transaction((id: string, terms: typeof Terms._output, plan?: typeof SchedulePlan._input) => {
    if (!terms.source) return 400
    const body = JSON.stringify(terms)
    const changed = db
      .prepare(
        "UPDATE delegations SET state='Active',terms=?,revision=1 WHERE id=? AND state='Draft'",
      )
      .run(body, id)
    if (!changed.changes) {
      const existing = db
        .prepare(
          'SELECT terms FROM agreements WHERE delegation=? AND revision=1',
        )
        .pluck()
        .get(id)
      return existing === body ? 204 : 409
    }
    db.prepare('INSERT INTO agreements VALUES(?,1,?,?)').run(
      id,
      body,
      Date.now(),
    )
    const storedPlan = SchedulePlan.parse(
      plan ??
        ({
          purpose: 'research',
          kind: 'once',
          timezone: 'Asia/Shanghai',
          at: null,
          everyMs: null,
          timeOfDay: null,
          weekdays: null,
          expiresAt: null,
          firstBehavior: 'baseline',
        } as const),
    )
    const nextRun =
      plan && storedPlan.kind !== 'after_completion'
        ? nextRunFor(storedPlan, Date.now(), false)
        : null
    db.prepare(
      `INSERT INTO schedules(delegation,revision,status,plan,nextRun,lastRun,missed)
       VALUES(?,1,?,?,?,NULL,0)
       ON CONFLICT(delegation) DO UPDATE SET
         revision=excluded.revision,status=excluded.status,plan=excluded.plan,nextRun=excluded.nextRun,missed=0`,
    ).run(
      id,
      plan ? 'active' : 'awaiting_access',
      JSON.stringify(storedPlan),
      nextRun,
    )
    if (storedPlan.purpose === 'research')
      db.prepare(
        'INSERT INTO runs(id,delegation,revision,created) VALUES(?,?,1,?)',
      ).run(randomUUID(), id, Date.now())
    return 204
  })
  /** 对话中直接生效的定时委托：约定、计划一并提交，不创建研究 Run，用户可随时取消。 */
  const createScheduled = db.transaction(
    (origin: string, terms: typeof Terms._output, rawPlan: typeof SchedulePlan._input, at: number) => {
      const plan = SchedulePlan.parse({
        purpose: 'agent',
        firstBehavior: 'notify',
        ...rawPlan,
      })
      const nextRun = nextRunFor(plan, at, false)
      if (nextRun === null) return null
      const id = randomUUID()
      const body = JSON.stringify(terms)
      const inserted = db
        .prepare(
          "INSERT OR IGNORE INTO delegations(id,origin,state,terms,revision) VALUES(?,?,'Active',?,1)",
        )
        .run(id, origin, body)
      if (!inserted.changes) return null
      db.prepare('INSERT INTO agreements VALUES(?,1,?,?)').run(id, body, at)
      db.prepare(
        "INSERT INTO schedules(delegation,revision,status,plan,nextRun,lastRun,missed) VALUES(?,1,'active',?,?,NULL,0)",
      ).run(id, JSON.stringify(plan), nextRun)
      return { id, nextRun }
    },
  )
  const findTask = db.prepare<[string, 'agent' | 'research'], { state: string; revision: number; terms: string }>(
    `SELECT d.state, d.revision, d.terms FROM delegations d
     JOIN schedules s ON s.delegation=d.id
     WHERE d.id=? AND json_extract(s.plan, '$.purpose')=?`,
  )

  const reviseTask = db.transaction((id: string, input: typeof TaskTermsInput._input) => {
    const changes = TaskTermsInput.safeParse(input)
    if (!changes.success) return 400
    const task = findTask.get(id, 'agent')
    if (!task) return 404
    if (task.state !== 'Active' && task.state !== 'Paused') return 409
    const current = Terms.parse(JSON.parse(task.terms))
    const updated = JSON.stringify({ ...current, ...changes.data })
    if (updated === JSON.stringify(current)) return 204

    const revision = task.revision + 1
    db.prepare('INSERT INTO agreements(delegation,revision,terms,created) VALUES(?,?,?,?)')
      .run(id, revision, updated, Date.now())
    db.prepare('UPDATE delegations SET revision=?,terms=? WHERE id=?').run(revision, updated, id)
    db.prepare('UPDATE schedules SET revision=? WHERE delegation=?').run(revision, id)
    return 204
  })

  function proposeRevision(id: string, terms: typeof Terms._output) {
    return db.transaction(() => {
      const task = findTask.get(id, 'research')
      if (!task || !['Active', 'Paused'].includes(task.state)) return 409
      if (JSON.stringify(terms) === task.terms) return 204
      if (
        db
          .prepare(
            'SELECT 1 FROM revisions WHERE delegation=? AND appliedAt IS NULL AND abandonedAt IS NULL',
          )
          .get(id)
      )
        return 409
      const current = Terms.parse(JSON.parse(task.terms))
      const requiresConfirmation =
        terms.budget > current.budget || terms.source !== current.source
      db.prepare(
        'INSERT INTO revisions(id,delegation,baseRevision,terms,created,requiresConfirmation) VALUES(?,?,?,?,?,?)',
      ).run(randomUUID(), id, task.revision, JSON.stringify(terms), Date.now(), requiresConfirmation ? 1 : 0)
      return 202
    }).immediate()
  }
  function confirmRevision(id: string, revisionId: string) {
    return db.transaction(() => {
      const row = db
        .prepare(
          'SELECT confirmedAt,appliedAt,abandonedAt FROM revisions WHERE id=? AND delegation=?',
        )
        .get(revisionId, id) as
        | {
            confirmedAt: number | null
            appliedAt: number | null
            abandonedAt: number | null
          }
        | undefined
      if (!row) return 404
      if (row.abandonedAt !== null) return 409
      if (row.confirmedAt !== null) return 202
      db.prepare(
        'UPDATE revisions SET confirmedAt=? WHERE id=? AND delegation=? AND confirmedAt IS NULL AND abandonedAt IS NULL',
      ).run(Date.now(), revisionId, id)
      return 202
    }).immediate()
  }
  function discardRevision(id: string, revisionId: string) {
    return db.transaction(() => {
      const row = db
        .prepare(
          'SELECT appliedAt,abandonedAt FROM revisions WHERE id=? AND delegation=?',
        )
        .get(revisionId, id) as
        | {
            appliedAt: number | null
            abandonedAt: number | null
          }
        | undefined
      if (!row) return 404
      if (row.appliedAt !== null) return 409
      if (row.abandonedAt !== null) return 204
      db.prepare(
        'UPDATE revisions SET abandonedAt=? WHERE id=? AND delegation=? AND appliedAt IS NULL AND abandonedAt IS NULL',
      ).run(Date.now(), revisionId, id)
      return 204
    }).immediate()
  }
  function applyRevision(id: string) {
    return db.transaction(() => {
      const task = findTask.get(id, 'research')
      if (!task || task.state === 'Cancelled') return false
      const pending = db
        .prepare(
          'SELECT * FROM revisions WHERE delegation=? AND appliedAt IS NULL AND abandonedAt IS NULL AND confirmedAt IS NOT NULL ORDER BY rowid LIMIT 1',
        )
        .get(id) as
        | {
            id: string
            baseRevision: number
            terms: string
          }
        | undefined
      if (!pending) return false
      const newRevision = task.revision + 1
      const created = Date.now()
      db.prepare('INSERT INTO agreements VALUES(?,?,?,?)').run(
        id,
        newRevision,
        pending.terms,
        created,
      )
      db.prepare('UPDATE delegations SET revision=?,terms=? WHERE id=?').run(
        newRevision,
        pending.terms,
        id,
      )
      const latest = db
        .prepare('SELECT * FROM runs WHERE delegation=? ORDER BY rowid DESC LIMIT 1')
        .get(id) as
        | {
            id: string
            state: string
            selected: string | null
            reserved: number
          }
        | undefined
      const live =
        latest && !['succeeded','cancelled','failed'].includes(latest.state)
      if (live) {
        db.prepare(
          "UPDATE runs SET state='cancelled',control=NULL,gap=? WHERE id=? AND state NOT IN ('succeeded','cancelled','failed')",
        ).run('约定已更新，正在按新版本继续', latest!.id)
        db.prepare(
          "UPDATE decisions SET status='superseded',resolvedAt=? WHERE run=? AND status='pending'",
        ).run(created, latest!.id)
      }
      const nextRun = randomUUID()
      if (live) {
        db.prepare(
          "UPDATE grants SET run=? WHERE delegation=? AND scope='once' AND run=? AND revoked IS NULL",
        ).run(nextRun, id, latest!.id)
      }
      db.prepare(
        'INSERT INTO runs(id,delegation,revision,state,selected,reserved,created) VALUES(?,?,?,?,?,?,?)',
      ).run(
        nextRun,
        id,
        newRevision,
        task.state === 'Paused' ? 'paused' : 'queued',
        live ? latest!.selected : null,
        live ? latest!.reserved : 0,
        created,
      )
      db.prepare('UPDATE schedules SET revision=? WHERE delegation=?').run(
        newRevision,
        id,
      )
      db.prepare('UPDATE revisions SET appliedAt=? WHERE id=?').run(
        created,
        pending.id,
      )
      return true
    }).immediate()
  }
  function pendingRevisionIds() {
    return db
      .prepare(
        "SELECT DISTINCT delegation FROM revisions WHERE appliedAt IS NULL AND abandonedAt IS NULL AND confirmedAt IS NOT NULL",
      )
      .pluck()
      .all() as string[]
  }

  function impact(id: string) {
    if (!db.prepare('SELECT 1 FROM delegations WHERE id=?').get(id)) return null
    const live = db
      .prepare(
        `SELECT state FROM runs WHERE delegation=? AND state IN ('running','queued','waiting_for_input','retry_scheduled')
         UNION ALL SELECT state FROM task_runs WHERE delegation=? AND state='running' LIMIT 1`,
      )
      .pluck()
      .get(id, id) as string | undefined
    const taskRuns = Number(
      db.prepare('SELECT COUNT(*) FROM task_runs WHERE delegation=?').pluck().get(id),
    )
    const resources = Number(
      db.prepare('SELECT COUNT(*) FROM grants WHERE delegation=?').pluck().get(id),
    )
    const files = Number(
      db
        .prepare(
          'SELECT COUNT(*) FROM sources WHERE grantId IN (SELECT id FROM grants WHERE delegation=?)',
        )
        .pluck()
        .get(id),
    )
    const reports = db
      .prepare('SELECT draft FROM runs WHERE delegation=? AND report IS NOT NULL')
      .pluck()
      .all(id) as (string | null)[]
    const citations = reports.reduce(
      (sum, draft) =>
        sum +
          (draft?.match(
            /^[ \t]*(?:>[ \t]*)?(?:(?:[-+*]|\d+[.)])[ \t]+)?(?:\*\*|__)?\[(?:\*\*|__)?(?:SDK|应用)(?:\*\*|__)?\]/gm,
          )?.length ?? 0),
      0,
    )
    const evidence = Number(
      db
        .prepare(
          'SELECT COUNT(*) FROM run_events WHERE run IN (SELECT id FROM runs WHERE delegation=?)',
        )
        .pluck()
        .get(id),
    )
    const notices = Number(
      db
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM notifications WHERE delegation=?) +
             (SELECT COUNT(*) FROM notification_queue WHERE delegation=?) +
             (SELECT COUNT(*) FROM inbox_notifications WHERE delegation=?)`,
        )
        .pluck()
        .get(id, id, id),
    )
    const followups = Number(
      db
        .prepare('SELECT COUNT(*) FROM report_followups WHERE delegation=?')
        .pluck()
        .get(id),
    )
    const reworks = Number(
      db
        .prepare('SELECT COUNT(*) FROM rework_requests WHERE delegation=?')
        .pluck()
        .get(id),
    )
    const materialReferences = Number(
      db
        .prepare('SELECT COUNT(*) FROM material_references WHERE delegation=?')
        .pluck()
        .get(id),
    )
    const materialSnapshots = Number(
      db
        .prepare(
          'SELECT COUNT(*) FROM material_run_snapshots WHERE reference IN (SELECT id FROM material_references WHERE delegation=?)',
        )
        .pluck()
        .get(id),
    )
    const observationSources = Number(
      db.prepare('SELECT COUNT(*) FROM observation_sources WHERE delegation=?').pluck().get(id),
    )
    return DeletionImpact.parse({
      id,
      canDelete: !live,
      reason: live ? '当前 Run 尚未停止，请先暂停或取消并等待确认' : null,
      resources,
      files,
      reports: reports.length,
      citations,
      evidence,
      notices,
      effects: [
        '原件：不修改或删除主机、上传原件。',
        `成果：删除 ${reports.length} 份报告文件与版本记录、${followups} 条报告追问和 ${reworks} 条返工请求。`,
        `引用：删除 ${citations} 条引用定位与 ${evidence} 条执行证据，旧引用链接将失效。`,
        `索引：当前无独立检索索引；删除 ${resources} 项授权及 ${files} 个资料快照。`,
        `资料引用：删除 ${materialReferences} 条委托引用与 ${materialSnapshots} 条运行快照；上传原件和版本保留。`,
        `持续工作：删除 ${observationSources} 个观察来源及其检查、对象和变化记录。`,
        ...(taskRuns ? [`后台执行：删除 ${taskRuns} 条后台执行记录；已写进对话的执行结果保留。`] : []),
        '备份：不修改已导出的外部备份，其中副本按原备份保留策略处理。',
        '对话：保留原消息，仅删除委托及其资料和成果。',
      ],
    })
  }
  function remove(id: string, confirm: boolean) {
    if (!confirm) return 400
    const files = db.transaction(() => {
      if (!db.prepare('SELECT 1 FROM delegations WHERE id=?').get(id)) return 404
      if (!impact(id)!.canDelete) return 409
      const grants = db
        .prepare('SELECT id FROM grants WHERE delegation=?')
        .pluck()
        .all(id) as string[]
      const reports = db
        .prepare('SELECT report FROM runs WHERE delegation=? AND report IS NOT NULL')
        .pluck()
        .all(id) as string[]
      db.prepare(
        'DELETE FROM material_run_snapshots WHERE reference IN (SELECT id FROM material_references WHERE delegation=?)',
      ).run(id)
      db.prepare('DELETE FROM material_references WHERE delegation=?').run(id)
      db.prepare('DELETE FROM notifications WHERE delegation=?').run(id)
      db.prepare(
        `DELETE FROM tracking_continues
         WHERE delegation=? OR notification IN (SELECT id FROM inbox_notifications WHERE delegation=?)`,
      ).run(id, id)
      db.prepare('DELETE FROM report_tracks WHERE delegation=? OR reportDelegation=?').run(id, id)
      db.prepare('DELETE FROM job_feedback WHERE delegation=?').run(id)
      db.prepare('DELETE FROM job_matches WHERE delegation=?').run(id)
      db.prepare('DELETE FROM job_profiles WHERE delegation=?').run(id)
      db.prepare(
        'DELETE FROM observation_changes WHERE source IN (SELECT id FROM observation_sources WHERE delegation=?)',
      ).run(id)
      db.prepare(
        'DELETE FROM observation_objects WHERE source IN (SELECT id FROM observation_sources WHERE delegation=?)',
      ).run(id)
      db.prepare(
        'DELETE FROM observation_checks WHERE source IN (SELECT id FROM observation_sources WHERE delegation=?)',
      ).run(id)
      db.prepare('DELETE FROM observation_sources WHERE delegation=?').run(id)
      db.prepare('DELETE FROM notification_queue WHERE delegation=?').run(id)
      db.prepare('DELETE FROM inbox_notifications WHERE delegation=?').run(id)
      db.prepare('DELETE FROM decisions WHERE delegation=?').run(id)
      db.prepare('DELETE FROM report_followups WHERE delegation=?').run(id)
      db.prepare('DELETE FROM rework_requests WHERE delegation=?').run(id)
      db.prepare('DELETE FROM revisions WHERE delegation=?').run(id)
      db.prepare(
        'DELETE FROM run_events WHERE run IN (SELECT id FROM runs WHERE delegation=?)',
      ).run(id)
      db.prepare('DELETE FROM runs WHERE delegation=?').run(id)
      db.prepare('DELETE FROM task_runs WHERE delegation=?').run(id)
      db.prepare('DELETE FROM schedules WHERE delegation=?').run(id)
      db.prepare(
        'DELETE FROM sources WHERE grantId IN (SELECT id FROM grants WHERE delegation=?)',
      ).run(id)
      db.prepare('DELETE FROM grants WHERE delegation=?').run(id)
      db.prepare('UPDATE artifacts SET delegationId=NULL WHERE delegationId=?').run(id)
      db.prepare('UPDATE artifact_versions SET delegationId=NULL WHERE delegationId=?').run(id)
      db.prepare('DELETE FROM agreements WHERE delegation=?').run(id)
      db.prepare('DELETE FROM delegations WHERE id=?').run(id)
      return { grants, reports }
    }).immediate()
    if (typeof files === 'number') return files
    const root = dirname(db.name)
    for (const grant of files.grants)
      rmSync(join(root, 'sources', grant), { recursive: true, force: true })
    for (const report of files.reports)
      rmSync(join(root, 'reports', report + '.md'), { force: true })
    return 204
  }
  return {
    list: () => DelegationRecords.parse(readRows(false)),
    listScheduled: () => Delegations.parse(readRows(true)),
    reviseTask: (id: string, input: typeof TaskTermsInput._input) => reviseTask.immediate(id, input),
    proposeRevision,
    confirmRevision,
    discardRevision,
    applyRevision,
    pendingRevisionIds,
    impact,
    remove,
    save(id: string, terms: typeof Terms._output) {
      return (
        db
          .prepare(
            "UPDATE delegations SET terms=? WHERE id=? AND state='Draft'",
          )
          .run(JSON.stringify(terms), id).changes === 1
      )
    },
    confirm: (
      id: string,
      terms: typeof Terms._output,
      plan?: typeof SchedulePlan._input,
    ) => confirm.immediate(id, terms, plan),
    draft(origin: string, kind: DraftKind, goal: string, source = '') {
      const terms = draftTerms(kind, goal, source)
      return (
        db
          .prepare("INSERT OR IGNORE INTO delegations(id,origin,state,terms) VALUES(?,?,'Draft',?)")
          .run(randomUUID(), origin, JSON.stringify(terms)).changes === 1
      )
    },
    createScheduled: (
      origin: string,
      terms: typeof Terms._output,
      plan: typeof SchedulePlan._input,
      at = Date.now(),
    ) => createScheduled.immediate(origin, terms, plan, at),
  }
}
export type DelegationService = ReturnType<typeof openDelegations>
