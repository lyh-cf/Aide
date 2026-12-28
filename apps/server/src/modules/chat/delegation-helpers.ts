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
         WHERE id=@id AND attempts < 3 AND state IN ('queued','retry') AND (retryAt IS NULL OR retryAt<=@now)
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
