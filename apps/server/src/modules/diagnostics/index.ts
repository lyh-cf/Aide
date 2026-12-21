import type Database from 'better-sqlite3'

const keyValue =
  /(["']?)(api[_-]?key|access[_-]?(?:key|token)|refresh[_-]?token|client[_-]?secret|secret[_-]?key|authorization|secret|token|password)\1(\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/gi

function redact(value: unknown) {
  return String(value ?? '')
    .replace(/\b(?:sk|key|token)-[A-Za-z0-9._-]+/gi, '[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]')
    .replace(keyValue, (_match: string, quote: string, key: string, separator: string, raw: string) => {
      const hidden = raw.startsWith('"')
        ? '"[redacted]"'
        : raw.startsWith("'")
          ? "'[redacted]'"
          : '[redacted]'
      return `${quote}${key}${quote}${separator}${hidden}`
    })
}

export function openDiagnostics(db: Database.Database) {
  function overview() {
    const runs = db.prepare(`
      SELECT id,delegation,state,attempts,calls,inputTokens,outputTokens,cacheTokens,
        lastError,created,finished,outcome FROM task_runs ORDER BY rowid DESC LIMIT 50
    `).all().map((row) => {
      const run = row as { lastError: string | null }
      return { ...run, lastError: run.lastError ? redact(run.lastError) : null }
    })
    const attempts = db.prepare(`
      SELECT run,attempt,revision,state,started,finished,calls FROM delegation_attempts
      ORDER BY rowid DESC LIMIT 30
    `).all()
    const eventCounts = db.prepare(
      'SELECT state AS kind,COUNT(*) AS count FROM delegation_attempts GROUP BY state ORDER BY state',
    ).all()
    const schedules = db
      .prepare('SELECT delegation,status,nextRun,lastRun,missed FROM schedules ORDER BY delegation')
      .all()
    return {
      runs,
      attempts,
      eventCounts,
      schedules,
      secretsIncluded: false,
    }
  }
  return { overview }
}
export type DiagnosticsService = ReturnType<typeof openDiagnostics>
