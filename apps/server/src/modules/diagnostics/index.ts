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
    const runs = (
      db
        .prepare(
          `SELECT id,delegation,revision,state,attempt,reserved,actual,retries,lastError,created,finished,
                  CASE WHEN report IS NOT NULL THEN 1 ELSE 0 END AS hasReport
           FROM runs ORDER BY rowid DESC LIMIT 50`,
        )
        .all() as {
        id: string
        delegation: string
        revision: number
        state: string
        attempt: string | null
        reserved: number
        actual: number | null
        retries: number
        lastError: string | null
        created: number
        finished: number | null
        hasReport: number
      }[]
    ).map((run) => ({
      ...run,
      lastError: run.lastError ? redact(run.lastError) : null,
    }))
    const context = (
      db
        .prepare(
          "SELECT run,attempt,payload,at FROM run_events WHERE kind='context' ORDER BY seq DESC LIMIT 30",
        )
        .all() as { run: string; attempt: string; payload: string; at: number }[]
    ).map((event) => ({
      ...event,
      payload: redact(event.payload),
    }))
    const eventCounts = db
      .prepare('SELECT kind,COUNT(*) AS count FROM run_events GROUP BY kind ORDER BY kind')
      .all() as { kind: string; count: number }[]
    const schedules = db
      .prepare('SELECT delegation,status,nextRun,lastRun,missed FROM schedules ORDER BY delegation')
      .all()
    const observations = db
      .prepare(
        'SELECT id,delegation,label,coverage,lastChecked,lastSuccess,consecutiveFailures,nextAttempt FROM observation_sources ORDER BY rowid',
      )
      .all()
    return {
      runs,
      context,
      eventCounts,
      schedules,
      observations,
      secretsIncluded: false,
    }
  }
  return { overview }
}
export type DiagnosticsService = ReturnType<typeof openDiagnostics>
