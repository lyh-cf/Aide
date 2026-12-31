import { dreamSummary } from '../memory/index.js'
import { statSync } from 'node:fs'
import type Database from 'better-sqlite3'
import { DiagnosticsOverview } from '@aide/contracts'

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
  function channelCounts(table: 'event_inbox' | 'outbox'): Record<string, number> {
    const rows = db.prepare<[], { state: string; count: number }>(
      `SELECT state, COUNT(*) AS count FROM ${table}
       ${table === 'event_inbox' ? "WHERE source IN ('feishu','telegram') AND source_class='human'" : "WHERE surface IN ('feishu','telegram')"} GROUP BY state`,
    ).all()
    return Object.fromEntries(rows.map(row => {
      const state = table !== 'event_inbox' ? row.state
        : row.state === 'pending' ? 'queued' : row.state === 'claimed' ? 'running' : row.state
      return [state, row.count]
    }))
  }

  function overview(): DiagnosticsOverview {
    const runs = db.prepare<[], DiagnosticsOverview['runs'][number]>(`
      SELECT id,delegation,state,attempts,calls,inputTokens,outputTokens,cacheTokens,
        lastError,created,finished,outcome FROM task_runs ORDER BY rowid DESC LIMIT 50
    `).all().map(run => ({ ...run, lastError: run.lastError ? redact(run.lastError) : null }))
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
    // A delivery turn mirrors the last attempt. Use the run's cumulative usage,
    // keeping quiet runs, retries and unrelated sandbox deliveries in the total.
    const usage = db.prepare<[], Omit<DiagnosticsOverview['promptCache'], 'hitRate'>>(`
      SELECT TOTAL(i) AS inputTokens, TOTAL(o) AS outputTokens,
             TOTAL(r) AS cacheReadTokens, TOTAL(w) AS cacheWriteTokens
      FROM (
        SELECT input_tokens AS i, output_tokens AS o, cache_read_tokens AS r, cache_write_tokens AS w
        FROM turns t WHERE NOT EXISTS (SELECT 1 FROM task_runs WHERE turn=t.id)
          AND NOT EXISTS (SELECT 1 FROM timers WHERE result_turn_id=t.id)
        UNION ALL
        SELECT input_tokens, output_tokens, cache_read_tokens, cache_write_tokens FROM timers
        UNION ALL
        SELECT inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens FROM task_runs
      )
    `).get()!
    const timers = db.prepare(`SELECT
      COUNT(*) FILTER (WHERE status='pending') AS pending, COUNT(*) FILTER (WHERE status='running') AS running,
      COUNT(*) FILTER (WHERE status='deferred') AS deferred,
      COUNT(*) FILTER (WHERE status='retry') AS retry, COUNT(*) FILTER (WHERE status='done') AS done,
      COUNT(*) FILTER (WHERE status='cancelled') AS cancelled, COUNT(*) FILTER (WHERE status='failed') AS failed
      FROM timers`).get()
    const hitRate = usage.cacheReadTokens / Math.max(1, usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens)
    const inboundByState = channelCounts('event_inbox')
    const outboxByState = channelCounts('outbox')
    const pendingOutbox = ['pending', 'retry', 'sending'].reduce((sum, state) => sum + (outboxByState[state] ?? 0), 0)
    const compaction = db.prepare(`
      SELECT (SELECT COUNT(DISTINCT topic) FROM turns) AS topicCount,
             (SELECT TOTAL(compaction_count) FROM chat_topics) AS checkpointCount,
             COUNT(*) FILTER (WHERE tier='core') AS activeCoreMemories,
             COUNT(*) FILTER (WHERE tier='episodic') AS activeEpisodicMemories
      FROM memories WHERE status='active' AND validFrom<=@now AND (validUntil IS NULL OR validUntil>@now)
    `).get({ now: Date.now() })
    const security = db.prepare(`
      SELECT COUNT(*) FILTER (WHERE tainted=1) AS taintedTurns,
             COUNT(*) FILTER (WHERE history_tainted=1) AS historyTaintedTurns,
             COUNT(*) FILTER (WHERE state='interrupted') AS interruptedTurns,
             (SELECT COUNT(*) FROM delegations WHERE state='Active' AND consecutiveReadFailures>=3) AS readFailedStreaks
      FROM turns
    `).get()
    const pendingSandboxSettlements = db.prepare('SELECT COUNT(*) FROM sandbox_completions').pluck().get()
    const pageCount = Number(db.pragma('page_count', { simple: true }))
    const pageSizeBytes = Number(db.pragma('page_size', { simple: true }))
    let approxBytes = pageCount * pageSizeBytes
    if (db.name && db.name !== ':memory:') {
      try {
        approxBytes += statSync(db.name + '-wal').size
      } catch {
        // A checkpoint can remove the WAL before we sample it.
      }
    }
    return DiagnosticsOverview.parse({
      dreaming: dreamSummary(db),
      outboxBySurface: Object.fromEntries(['web','feishu','telegram'].map(surface => [surface,
        db.prepare(`SELECT COUNT(*) FILTER (WHERE state IN ('pending','retry','sending')) AS pending,
          COUNT(*) FILTER (WHERE state='sent') AS sent, COUNT(*) FILTER (WHERE state='failed') AS failed
          FROM outbox WHERE surface=?`).get(surface)])),
      runOutcomes: db.prepare(`SELECT COUNT(*) FILTER (WHERE state='delivered') AS delivered,
        COUNT(*) FILTER (WHERE state='silent') AS silent, COUNT(*) FILTER (WHERE state='deferred') AS deferred,
        COUNT(*) FILTER (WHERE state='failed') AS failed, COUNT(*) FILTER (WHERE state='cancelled') AS cancelled FROM runs`).get(),
      runs,
      attempts,
      eventCounts,
      schedules,
      timers,
      promptCache: { ...usage, hitRate },
      channels: {
        inboundByState, outboxByState, pendingOutbox, failedOutbox: outboxByState.failed ?? 0,
        outboxRetryBacklog: outboxByState.retry ?? 0,
      },
      compaction,
      storage: {
        journalMode: db.pragma('journal_mode', { simple: true }), pageCount, pageSizeBytes,
        approxBytes, pendingSandboxSettlements,
      },
      security,
      secretsIncluded: false,
    })
  }
  return { overview }
}
export type DiagnosticsService = ReturnType<typeof openDiagnostics>
