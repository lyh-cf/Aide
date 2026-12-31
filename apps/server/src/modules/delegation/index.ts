import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import {
  ArtifactRef,
  type DelegationCheckOutcome,
  Delegations,
  DeletionImpact,
  SchedulePlan,
  ScheduleState,
  ScheduledDelegation,
  TaskTermsInput,
  Terms,
} from '@aide/contracts'
import { openMemory, type MemoryService } from '../memory/index.js'
import { nextRunFor } from '../scheduler/index.js'

type CreationOptions = { tainted?: boolean; initialObservation?: string | null }
type RevisionOptions = { tainted?: boolean; at?: number }

export function openDelegations(db: Database.Database, memory: Pick<MemoryService, 'remove'> = openMemory(db)) {
  const readRows = (id?: string) =>
    db
      .prepare(
        `SELECT d.id,d.origin,1 AS topic,COALESCE(o.memoryDisabled,0) AS memoryDisabled,d.state,d.revision,json(d.terms) AS terms,
          d.lastCheckAt,d.lastCheckOutcome,d.silentChecksCount,d.consecutiveReadFailures,
          (SELECT t.state FROM task_runs t WHERE t.delegation=d.id
           ORDER BY t.state IN ('queued','running','deferred','retry','paused') DESC, t.rowid DESC LIMIT 1) AS runState,
          CASE WHEN s.status='future_stopped' THEN 1 ELSE 0 END AS futureStopped,
          s.status AS scheduleStatus,s.plan AS schedulePlan,s.nextRun AS scheduleNextRun,
          s.lastRun AS scheduleLastRun,s.missed AS scheduleMissed
         FROM delegations d JOIN schedules s ON s.delegation=d.id LEFT JOIN turns o ON o.id=d.origin
         ${id === undefined ? '' : 'WHERE d.id=?'}
         ORDER BY runState IN ('running','queued') DESC, d.rowid DESC`,
      )
      .all(...(id === undefined ? [] : [id]))
      .map((raw) => {
        const row = raw as {
          id: string
          terms: string
          lastCheckAt: number | null
          lastCheckOutcome: DelegationCheckOutcome | null
          silentChecksCount: number | null
          consecutiveReadFailures: number
          futureStopped: number
          scheduleStatus: string | null
          schedulePlan: string
          scheduleNextRun: number | null
          scheduleLastRun: number | null
          scheduleMissed: number | null
        }
        const current = Terms.parse(JSON.parse(row.terms))
        const revisions = db
          .prepare('SELECT revision,terms,created FROM delegation_revisions WHERE delegation=? ORDER BY revision')
          .all(row.id) as { revision: number; terms: string; created: number }[]
        const schedule = ScheduleState.parse({
          ...JSON.parse(row.schedulePlan),
          status: row.scheduleStatus,
          nextRun: row.scheduleNextRun,
          lastRun: row.scheduleLastRun,
          missed: row.scheduleMissed,
        })
        const usage = db
          .prepare(
            'SELECT COUNT(*) AS runs,SUM(calls) AS calls,SUM(inputTokens) AS inputTokens,SUM(outputTokens) AS outputTokens,SUM(cacheTokens) AS cacheTokens FROM task_runs WHERE delegation=?',
          )
          .get(row.id) as {
          runs: number
          calls: number | null
          inputTokens: number | null
          outputTokens: number | null
          cacheTokens: number | null
        }
        const latestTurn = db
          .prepare(
            "SELECT turn FROM task_runs WHERE delegation=? AND state='succeeded' AND turn IS NOT NULL ORDER BY rowid DESC LIMIT 1",
          )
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
        }
      })
  const createScheduled = db.transaction(
    (
      origin: string,
      terms: typeof Terms._output,
      rawPlan: typeof SchedulePlan._input,
      at: number,
      options?: CreationOptions,
    ) => {
      const plan = SchedulePlan.parse({
        ...(rawPlan.kind === 'once' && rawPlan.immediate === undefined ? { immediate: true } : {}),
        ...rawPlan,
      })
      const nextRun = plan.kind === 'once' || plan.kind === 'after_completion' ? at : nextRunFor(plan, at, false)
      if (nextRun === null) return null
      const id = randomUUID()
      const body = JSON.stringify(terms)
      const inserted = db
        .prepare("INSERT OR IGNORE INTO delegations(id,origin,state,terms,revision) VALUES(?,?,'Active',?,1)")
        .run(id, origin, body)
      if (!inserted.changes) return null
      const initial = plan.kind === 'once' || plan.kind === 'at' ? null : options?.initialObservation || null
      const tainted = Boolean(initial || options?.tainted || db.prepare('SELECT tainted FROM turns WHERE id=?').pluck().get(origin))
      if (db.prepare(
        `INSERT INTO delegation_revisions(delegation,revision,terms,created,tainted,initialObservation,initialObservationTainted)
         VALUES(?,1,?,?,?,?,?)`,
      ).run(id, body, at, Number(tainted), initial, Number(Boolean(initial))).changes !== 1) throw Error('委托版本未提交')
      if (db.prepare(
        "INSERT INTO schedules(delegation,revision,status,plan,nextRun,lastRun,missed) VALUES(?,1,'active',?,?,NULL,0)",
      ).run(id, JSON.stringify(plan), nextRun).changes !== 1) throw Error('委托计划未提交')
      return { id, nextRun }
    },
  )
  const findTask = db.prepare<[string], { state: string; revision: number; terms: string }>(
    `SELECT d.state, d.revision, d.terms FROM delegations d
     JOIN schedules s ON s.delegation=d.id
     WHERE d.id=?`,
  )

  const reviseTask = db.transaction(
    (id: string, input: typeof TaskTermsInput._input, options?: RevisionOptions) => {
      // Internal callers can pass full terms. Only the same three fields as the Web editor may change.
      const changes = TaskTermsInput.safeParse({
        goal: input?.goal, deliverable: input?.deliverable, acceptance: input?.acceptance,
      })
      if (!changes.success) return 400
      const task = findTask.get(id)
      if (!task) return 404
      if (task.state !== 'Active' && task.state !== 'Paused') return 409
      const current = Terms.parse(JSON.parse(task.terms))
      const updated = JSON.stringify({ ...current, ...changes.data })
      if (updated === JSON.stringify(current)) return 204

      const priorTainted = Number(
        db
          .prepare('SELECT COALESCE(MAX(tainted), 0) FROM delegation_revisions WHERE delegation=?')
          .pluck()
          .get(id) ?? 0,
      )
      const nextTainted = Number(Boolean(priorTainted || options?.tainted))
      const revision = task.revision + 1
      if (db.prepare('INSERT INTO delegation_revisions(delegation,revision,terms,created,tainted) VALUES(?,?,?,?,?)').run(
        id,
        revision,
        updated,
        options?.at ?? Date.now(),
        nextTainted,
      ).changes !== 1) throw Error('委托版本未提交')
      if (db.prepare(`UPDATE delegations SET revision=?,terms=?,
        preCapCheckAt=NULL,preCapCheckOutcome=NULL,
        readFailedAlertEpoch=readFailedAlertEpoch+(consecutiveReadFailures>0),consecutiveReadFailures=0,
        lastCheckAt=CASE WHEN lastCheckOutcome='read_failed' THEN NULL ELSE lastCheckAt END,
        lastCheckOutcome=NULLIF(lastCheckOutcome,'read_failed') WHERE id=?`).run(revision, updated, id).changes !== 1) throw Error('委托修改未提交')
      if (db.prepare('UPDATE schedules SET revision=? WHERE delegation=?').run(revision, id).changes !== 1)
        throw Error('委托计划版本未提交')
      return 204
    },
  )

  function impact(id: string) {
    if (!db.prepare('SELECT 1 FROM delegations WHERE id=?').get(id)) return null
    const count = (sql: string) => Number(db.prepare(sql).pluck().get(id))
    const live = count("SELECT COUNT(*) FROM task_runs WHERE delegation=? AND state='running'")
    const runs = count('SELECT COUNT(*) FROM task_runs WHERE delegation=?')
    const attempts = count(
      'SELECT COUNT(*) FROM delegation_attempts WHERE run IN (SELECT id FROM task_runs WHERE delegation=?)',
    )
    const artifacts = count('SELECT COUNT(*) FROM artifacts WHERE delegationId=?')
    const memCount = count("SELECT COUNT(*) FROM memories WHERE scope='delegation' AND scopeRef=?")
    const notices =
      count('SELECT COUNT(*) FROM inbox_notifications WHERE delegation=?') +
      count("SELECT COUNT(*) FROM outbox WHERE delegation_id=? AND surface='web' AND state IN ('pending','retry','sending')")
    return DeletionImpact.parse({
      id,
      runs,
      attempts,
      artifacts,
      notices,
      canDelete: !live,
      reason: live ? '当前任务尚未停止，请先暂停或取消。' : null,
      effects: [
        `删除 ${runs} 条后台执行记录、${attempts} 次尝试和 ${notices} 条通知。`,
        ...(memCount ? [`删除关联委托专属记忆 ${memCount} 条。`] : []),
        `保留原对话、已交付的 ${artifacts} 份产物和资料库原件。`,
      ],
    })
  }

  function remove(id: string, confirm: boolean) {
    if (!confirm) return 400
    return db
      .transaction(() => {
        const result = impact(id)
        if (!result) return 404
        if (!result.canDelete) return 409
        db.prepare('UPDATE artifacts SET delegationId=NULL WHERE delegationId=?').run(id)
        db.prepare('UPDATE artifact_versions SET delegationId=NULL WHERE delegationId=?').run(id)
        memory.remove({ scope: 'delegation', scopeRef: id }, true)
        db.prepare('UPDATE outbox SET claim_token=NULL WHERE delegation_id=? AND claim_token IS NOT NULL').run(id)
        db.prepare('DELETE FROM delegations WHERE id=?').run(id)
        return 204
      })
      .immediate()
  }

  return {
    listScheduled: () => Delegations.parse(readRows()),
    get(id: string) {
      const row = readRows(id)[0]
      return row ? ScheduledDelegation.parse(row) : null
    },
    reviseTask: (id: string, input: typeof TaskTermsInput._input, options?: RevisionOptions) =>
      reviseTask.immediate(id, input, options),
    impact,
    remove,
    createScheduled: (
      origin: string,
      terms: typeof Terms._output,
      plan: typeof SchedulePlan._input,
      at = Date.now(),
      options?: CreationOptions,
    ) => createScheduled.immediate(origin, terms, plan, at, options),
  }
}
export type DelegationService = ReturnType<typeof openDelegations>

export function finalizeOneShotIfSettled(db: Database.Database, delegation: string) {
  // A manual attempt never consumes a pending automatic slot, even on the same revision.
  // Bare manual-only `once` plans (no `at` and no `immediate`) stay Active for on-demand runs.
  db.prepare(`UPDATE delegations SET state='Completed' WHERE id=? AND state='Active'
    AND EXISTS (SELECT 1 FROM schedules s WHERE s.delegation=delegations.id AND s.nextRun IS NULL
      AND (s.plan->>'kind'='at' OR (s.plan->>'kind'='once' AND (s.plan->>'immediate'=1 OR s.plan->>'at' IS NOT NULL))))
    AND NOT EXISTS (SELECT 1 FROM task_runs t WHERE t.delegation=delegations.id
      AND t.state IN ('queued','running','deferred','retry','paused'))`).run(delegation)
}

export function patrolStatements(db: Database.Database) {
  const firstAttempt = db.prepare<[string], { revision: number; schedule_version: number; schedule_plan: string | null }>(
    'SELECT revision,schedule_version,schedule_plan FROM delegation_attempts WHERE run=? AND attempt=1',
  )
  // Health, the failure streak and its alert must all belong to the same current, ordered slot.
  const recordHealth = db.prepare<
    { at: number; outcome: string; delegation: string; runId: string },
    { consecutiveReadFailures: number; readFailedAlertEpoch: number; terms: string; origin: string }
  >(
    `UPDATE delegations SET lastCheckAt=@at,lastCheckOutcome=@outcome,
       silentChecksCount=silentChecksCount+(@outcome='no_change'),
       readFailedAlertEpoch=readFailedAlertEpoch+(consecutiveReadFailures>0 AND @outcome IN ('no_change','delivered')),
       consecutiveReadFailures=CASE @outcome WHEN 'read_failed' THEN consecutiveReadFailures+1
         WHEN 'failed' THEN consecutiveReadFailures ELSE 0 END
     WHERE id=@delegation AND EXISTS (
       SELECT 1 FROM delegation_attempts a JOIN schedules s ON s.delegation=delegations.id
       WHERE a.run=@runId AND a.attempt=1 AND a.revision=delegations.revision AND a.schedule_version=s.schedule_version)
     AND NOT EXISTS (SELECT 1 FROM task_runs t WHERE t.delegation=delegations.id
       AND t.rowid>(SELECT rowid FROM task_runs WHERE id=@runId) AND t.state IN ('succeeded','failed'))
     RETURNING consecutiveReadFailures,readFailedAlertEpoch,terms,origin`,
  )
  return {
    firstAttempt: (runId: string) => firstAttempt.get(runId),
    recordHealth: (input: { at: number; outcome: string; delegation: string; runId: string }) => recordHealth.get(input),
  }
}
