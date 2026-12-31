import type Database from 'better-sqlite3'
import { MAIN_TOPIC_ID, SchedulePlan, Terms, shortDateTime } from '@aide/contracts'
import { redactSecrets } from '../../inference-guard.js'
import { startTaskInTx } from '../session-log/index.js'
import type { ChatRuntime } from './runtime.js'

export function claimAttempt(db: Database.Database, runId: string, now: number, execOptions: {
  scheduled?: { delegation: string; at: number }
  recoveryAt?: number
}) {
  return db.transaction(() => {
    const claimed = db
      .prepare(
        `UPDATE task_runs SET state='running',attempts=attempts+1,retryAt=NULL,lastError=NULL
         WHERE id=@id AND attempts < 3 AND state IN ('queued','retry') AND (retryAt IS NULL OR retryAt<=@now)
           AND (@delegation IS NULL OR
             (delegation=@delegation AND scheduledAt=@scheduledAt AND state='queued' AND manual=0))
           AND NOT EXISTS (
             SELECT 1 FROM task_runs other
             LEFT JOIN delegation_attempts a ON a.run=other.id AND a.attempt=1
             LEFT JOIN schedules s ON s.delegation=other.delegation
             WHERE other.delegation=task_runs.delegation AND other.state IN ('running','deferred')
               AND (task_runs.manual=1 OR task_runs.attempts>0
                 OR (other.manual=1 AND a.schedule_version=COALESCE(s.schedule_version,1)))
           )`,
      )
      .run({
        id: runId, now: execOptions.recoveryAt ?? now,
        delegation: execOptions.scheduled?.delegation ?? null, scheduledAt: execOptions.scheduled?.at ?? null,
      })
    if (!claimed.changes) return
    const run = db.prepare('SELECT * FROM task_runs WHERE id=?').get(runId) as {
      delegation: string
      attempts: number
      scheduledAt: number
      manual: number
    }
    const session = startTaskInTx(db, runId, run.delegation, run.attempts, now)
    return { run, session }
  }).immediate()
}

export function notifyExpiredDelegation(runtime: ChatRuntime, delegation: string) {
  const { db, options } = runtime
  const originRow = db.prepare<[string], { memoryDisabled: number }>(
    'SELECT t.memoryDisabled FROM turns t JOIN delegations d ON d.origin=t.id WHERE d.id=?',
  ).get(delegation)
  const row = db
    .prepare(
      `SELECT d.terms,d.origin,s.plan,
              (SELECT t.turn FROM task_runs t WHERE t.delegation=d.id AND t.turn IS NOT NULL ORDER BY t.rowid DESC LIMIT 1) AS lastTurn
       FROM delegations d JOIN schedules s ON s.delegation=d.id WHERE d.id=?`,
    )
    .get(delegation) as { terms: string; origin: string; plan: string; lastTurn: string | null } | undefined
  if (!row) return
  const plan = SchedulePlan.parse(JSON.parse(row.plan))
  if (!plan.expiresAt) return
  options.notify?.({
    delegation,
    topic: MAIN_TOPIC_ID,
    memoryDisabled: Boolean(originRow?.memoryDisabled),
    kind: 'task',
    title: redactSecrets(`${Terms.parse(JSON.parse(row.terms)).goal} 已结束`, runtime.forbiddenSecrets()),
    body: `已到结束时间 ${shortDateTime(plan.expiresAt, plan.timezone)}，之后不再执行。还需要的话，在对话里说一声，或在「委托与产物」里改计划。`,
    dedupeKey: `expired:${delegation}:${plan.expiresAt}`,
    action: row.lastTurn ?? row.origin,
  })
}

export function pauseDelegationForDailyCap(
  runtime: ChatRuntime,
  delegation: string,
  refAt: number,
  activeAttempts: Map<string, { delegation: string; controller: AbortController }>,
) {
  const { db, options, chatClock } = runtime
  return db
    .transaction(() => {
      const originRow = db.prepare<[string], { memoryDisabled: number }>(
        'SELECT t.memoryDisabled FROM turns t JOIN delegations d ON d.origin=t.id WHERE d.id=?',
      ).get(delegation)
      const row = db
        .prepare(
          `SELECT d.state, d.terms, d.origin, d.capResetAt,
                (SELECT t.turn FROM task_runs t WHERE t.delegation = d.id AND t.turn IS NOT NULL ORDER BY t.rowid DESC LIMIT 1) AS lastTurn
         FROM delegations d
         WHERE d.id = ?`,
        )
        .get(delegation) as
        | { state: string; terms: string; origin: string; capResetAt: number | null; lastTurn: string | null }
        | undefined
      if (!row || row.state !== 'Active') return false
      const goal = Terms.parse(JSON.parse(row.terms)).goal
      const checkedAt = Math.max(chatClock(), refAt)
      db.prepare(
        `UPDATE delegations SET state='Paused',preCapCheckAt=lastCheckAt,preCapCheckOutcome=lastCheckOutcome,
           lastCheckAt=?,lastCheckOutcome='cap_paused' WHERE id=? AND state='Active'`,
      ).run(checkedAt, delegation)
      db.prepare("UPDATE schedules SET status='paused' WHERE delegation=? AND status='active'").run(delegation)
      const parked = db.prepare(`UPDATE task_runs SET state='paused',retryAt=NULL
        WHERE delegation=? AND manual=0 AND state IN ('queued','running','retry') RETURNING id`)
        .pluck().all(delegation) as string[]
      for (const id of parked) {
        const attempt = activeAttempts.get(id)
        if (attempt) queueMicrotask(() => {
          if (db.open && activeAttempts.get(id) === attempt &&
            !db.prepare("SELECT 1 FROM task_runs WHERE id=? AND state='running'").get(id)) attempt.controller.abort()
        })
      }
      const notice = `周期委托「${goal}」今日后台调用已达安全上限，已自动暂停以防异常消耗`
      options.notify?.({
        delegation,
        topic: MAIN_TOPIC_ID,
        memoryDisabled: Boolean(originRow?.memoryDisabled),
        kind: 'task',
        title: notice,
        body: `${notice}。可在「委托与产物」中一键恢复或按需立即执行。`,
        dedupeKey: `cap:${delegation}:${row.capResetAt ?? 0}`,
        action: row.lastTurn ?? row.origin,
      })
      return true
    })
    .immediate()
}
