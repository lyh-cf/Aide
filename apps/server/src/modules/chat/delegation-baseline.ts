import type Database from 'better-sqlite3'
import { ArtifactRef, SchedulePlan } from '@aide/contracts'
import type { ConverseTool } from '../../adapters/pi/index.js'
import type { MemoryService } from '../memory/index.js'
import { DEFAULT_DAILY_BG_CALL_CAP, DEFAULT_DAILY_BG_RUN_CAP, type ChatOptions } from './runtime.js'

const DAY_MS = 86_400_000

export function isRecurringPlan(plan: typeof SchedulePlan._output | null | undefined) {
  return Boolean(
    plan && (plan.kind === 'calendar' || plan.kind === 'fixed_interval' || plan.kind === 'after_completion'),
  )
}

export function resolveDailyCaps(options: Pick<ChatOptions, 'dailyBgCallCap' | 'dailyBgRunCap'>) {
  const envCall = Number(process.env.AIDE_DAILY_BG_CALL_CAP)
  const envRun = Number(process.env.AIDE_DAILY_BG_RUN_CAP)
  const callCap =
    options.dailyBgCallCap !== undefined && options.dailyBgCallCap > 0
      ? Math.floor(options.dailyBgCallCap)
      : Number.isFinite(envCall) && envCall > 0
        ? Math.floor(envCall)
        : DEFAULT_DAILY_BG_CALL_CAP
  const runCap =
    options.dailyBgRunCap !== undefined && options.dailyBgRunCap > 0
      ? Math.floor(options.dailyBgRunCap)
      : Number.isFinite(envRun) && envRun > 0
        ? Math.floor(envRun)
        : DEFAULT_DAILY_BG_RUN_CAP
  return { callCap, runCap }
}

export function readRollingDailyUsage(
  db: Database.Database,
  delegation: string,
  refAt: number,
  capResetAt: number | null,
) {
  return db
    .prepare(
      `SELECT COUNT(*) AS runs, COALESCE(SUM(calls), 0) AS calls
       FROM task_runs
       WHERE delegation = ?
         AND scheduledAt > ?
         AND (? IS NULL OR scheduledAt >= ?)
         AND state != 'cancelled'`,
    )
    .get(delegation, refAt - DAY_MS, capResetAt, capResetAt) as {
    runs: number
    calls: number
  }
}

export function hasRevisionCompletedCheck(
  db: Database.Database,
  delegation: string,
  excludeRunId: string,
  revision: number,
): boolean {
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM task_runs t
         WHERE t.delegation = ?
           AND t.state = 'succeeded'
           AND t.id <> ?
           AND COALESCE((SELECT a.revision FROM delegation_attempts a WHERE a.run = t.id AND a.attempt = 1), ?) = ?
         LIMIT 1`,
      )
      .pluck()
      .get(delegation, excludeRunId, revision, revision),
  )
}

export function discardAttemptMemories(db: Database.Database, memory: MemoryService | undefined, turn: string) {
  if (memory) {
    memory.rollbackTurnMemories(turn)
    return
  }
  db.prepare('DELETE FROM memories_fts WHERE memory_id IN (SELECT id FROM memories WHERE sourceTurn=?)').run(turn)
  db.prepare('DELETE FROM memories WHERE sourceTurn=?').run(turn)
}

export type ComparisonContext = {
  at: number
  turn: string | null
  isPrivateBaseline: boolean
  answer: string
  artifacts: string | null
  tainted: number
}

const OBSERVATION_TOOLS = new Set([
  'web_search',
  'fetch_page',
  'browser',
  'sandbox_exec',
  'file_read',
  'list_library',
  'inspect_media',
  'view_media',
])

const MAX_OBSERVED_CHARS = 6000
const MAX_SNAPSHOT_CHARS = 8000

export function isNoReplyToken(raw: string): boolean {
  const cleaned = raw
    .trim()
    .replace(
      /^[\s"'`“”‘’【】\[\]()（）《》<>.,!?;:。，！？；：、\-—]+|[\s"'`“”‘’【】\[\]()（）《》<>.,!?;:。，！？；：、\-—]+$/gu,
      '',
    )
    .trim()
  return cleaned === 'NO_REPLY'
}

export function readPreviousComparisonContext(
  db: Database.Database,
  delegation: string,
  excludeRunId: string,
  revision?: number,
): ComparisonContext | undefined {
  const row = db
    .prepare(
      `SELECT t.scheduledAt AS at,
              t.turn AS turn,
              CASE WHEN t.turn IS NOT NULL THEN u.answer ELSE t.snapshot END AS answer,
              u.artifacts AS artifacts,
              CASE WHEN t.turn IS NOT NULL THEN u.tainted ELSE COALESCE(t.snapshotTainted, 0) END AS tainted
       FROM task_runs t
       LEFT JOIN turns u ON u.id = t.turn
       WHERE t.delegation = ?
         AND t.state = 'succeeded'
         AND t.id <> ?
         AND (? IS NULL OR COALESCE((SELECT a.revision FROM delegation_attempts a WHERE a.run = t.id AND a.attempt = 1), ?) = ?)
         AND (
           (t.turn IS NOT NULL AND u.id IS NOT NULL)
           OR (t.turn IS NULL AND t.snapshot IS NOT NULL AND t.snapshot != '')
         )
       ORDER BY t.rowid DESC
       LIMIT 1`,
    )
    .get(delegation, excludeRunId, revision ?? null, revision ?? 1, revision ?? 1) as
    | {
        at: number
        turn: string | null
        answer: string | null
        artifacts: string | null
        tainted: number
      }
    | undefined
  if (!row) return undefined
  return {
    at: row.at,
    turn: row.turn,
    isPrivateBaseline: row.turn === null,
    answer: row.answer ?? '',
    artifacts: row.artifacts,
    tainted: row.tainted,
  }
}

export function formatComparisonRecap(
  previous: ComparisonContext | undefined,
  when: (at: number) => string,
): string {
  if (!previous) return ''
  const prevArtifacts = previous.artifacts
    ? (ArtifactRef.array().safeParse(JSON.parse(previous.artifacts)).data ?? [])
    : []
  const prevArtifactLines = prevArtifacts.length
    ? '\n' +
      prevArtifacts
        .map((a) => `[上次交付产物: ${a.title} | artifact_id=${a.id} | version=v${a.version}]`)
        .join('\n')
    : ''
  if (!previous.answer.trim() && !prevArtifactLines) return ''
  const clipped =
    previous.answer.length > 6000
      ? previous.answer.slice(0, 6000) + '\n……（以下省略）'
      : previous.answer
  if (previous.isPrivateBaseline) {
    return `\n上次巡检基准（${when(previous.at)} 静默建基，尚未通知用户）：\n${clipped}\n据此判断哪些是新的、避免把建基时已有的旧内容当作新变化；委托要求只报告新变化时以上述基准为准，没有新变化时遵守静默协议。`
  }
  return `\n上次交付（${when(previous.at)} 那次执行，已经告诉用户）：\n${clipped}${prevArtifactLines}\n据此判断哪些是新的、避免重复；委托要求只报告新变化时以上次交付为基准，没有新变化时遵守静默协议。`
}

export function wrapToolsForBaselineObservation(
  tools: ConverseTool[],
  captureEnabled: boolean,
  observedSnippets: string[],
): ConverseTool[] {
  if (!captureEnabled) return tools
  let totalChars = 0
  return tools.map((tool) => {
    if (!OBSERVATION_TOOLS.has(tool.name)) return tool
    return {
      ...tool,
      async execute(args, signal) {
        const result = await tool.execute(args, signal)
        const text =
          typeof result === 'function'
            ? (result(4000) ?? '')
            : typeof result === 'string'
              ? result
              : result?.text ?? ''
        const trimmed = text.trim()
        if (trimmed && totalChars < MAX_OBSERVED_CHARS) {
          const remaining = MAX_OBSERVED_CHARS - totalChars
          const entry = `[${tool.name}] ${trimmed.slice(0, Math.min(2000, remaining))}`
          observedSnippets.push(entry)
          totalChars += entry.length
        }
        return result
      },
    }
  })
}

export function resolveSilentBaselineSnapshot(input: {
  hasPrevious: boolean
  noReply: boolean
  answer: string
  headline: string | null | undefined
  isNoReplyToken: (raw: string) => boolean
  observedSnippets: readonly string[]
}): string | null {
  if (input.hasPrevious) return null
  if (!input.noReply && input.answer.trim()) {
    return input.answer.trim().slice(0, MAX_SNAPSHOT_CHARS)
  }
  const parts: string[] = []
  const cleanHeadline = input.headline?.trim()
  if (cleanHeadline && !input.isNoReplyToken(cleanHeadline)) {
    parts.push(cleanHeadline)
  }
  if (input.observedSnippets.length > 0) {
    parts.push(input.observedSnippets.join('\n---\n'))
  }
  const combined = parts.join('\n\n').trim()
  return combined ? combined.slice(0, MAX_SNAPSHOT_CHARS) : null
}
