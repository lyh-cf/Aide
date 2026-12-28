import type Database from 'better-sqlite3'
import { startTaskInTx } from '../session-log/index.js'

export function claimAttempt(db: Database.Database, runId: string, now: number, execOptions: {
  scheduled?: { delegation: string; at: number }
  recoveryAt?: number
}) {
  return db.transaction(() => {
    const claimed = db
      .prepare(
        `UPDATE task_runs SET state='running',attempts=attempts+1,retryAt=NULL,lastError=NULL
         WHERE id=@id AND state IN ('queued','retry') AND (retryAt IS NULL OR retryAt<=@now)
           AND (@delegation IS NULL OR
             (delegation=@delegation AND scheduledAt=@scheduledAt AND state='queued' AND manual=0))
           AND NOT EXISTS (
             SELECT 1 FROM task_runs other
             LEFT JOIN delegation_attempts a ON a.run=other.id AND a.attempt=1
             LEFT JOIN schedules s ON s.delegation=other.delegation
             WHERE other.delegation=task_runs.delegation AND other.state='running'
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
