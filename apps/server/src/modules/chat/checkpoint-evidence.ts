import type Database from 'better-sqlite3'
import { z } from 'zod'
import { redactSecrets } from '../../inference-guard.js'
import { fenceExternal, stripInvisibleUnicode } from '../../untrusted-content.js'
import { linkedHistoryArtifacts, type HistoryArtifactPointer } from '../artifacts/index.js'
import { isAllowedEvidenceTool, isExternalTool } from './tool-loop-guard.js'

export { isAllowedEvidenceTool }

export type CheckpointEvidenceRef = {
  epochNo: number
  turnId: string
  generation: number
  kind: 'artifact' | 'tool_ref' | 'activity'
  label: string
  artifactId?: string
  version?: number
}

export type TurnActivityItem = {
  tool: string
  label: string
  status: string
}

export type TurnHistoricalEvidence = {
  turnId: string
  artifacts: HistoryArtifactPointer[]
  activities: TurnActivityItem[]
  toolRefs: {
    id: string
    toolName: string
    summary: string
    charCount: number
    tainted: boolean
    expiresAt: number
  }[]
  sessionReceipts: {
    toolName: string
    excerpt: string
    tainted: boolean
    expiresAt: number
  }[]
  hasTainted: boolean
}

const TurnActivityEntrySchema = z.object({
  tool: z.string(),
  label: z.string(),
  status: z.string().optional(),
})

const SessionToolResultPayloadSchema = z.object({
  toolName: z.string().optional(),
  tool: z.string().optional(),
  name: z.string().optional(),
  text: z.string().optional(),
  summary: z.string().optional(),
  tainted: z.boolean().optional(),
  isError: z.boolean().optional(),
})

// Strictly execution-trace tools only — NEVER memory tools (remember/memory_search/memory_read/forget_memory)
// and NEVER artifact/file/media tools (create_artifact/update_artifact/file_read/view_media/inspect_media),
// which must pass exclusively through live visibility & ParentSources gates.
export const TOOL_RECEIPT_TTL_MS = 7 * 86_400_000

const MAX_EVIDENCE_REFS_TOTAL = 16
const MAX_EVIDENCE_REFS_PER_EPOCH = 6
const MAX_WINDOW_EVIDENCE_CHARS = 2400

function cleanOneLine(text: string, redact: (s: string) => string, limit: number): string {
  return stripInvisibleUnicode(redact(text)).replace(/\s+/g, ' ').trim().slice(0, limit)
}

export function stripArtifactPointerText(text: string): string {
  return text
    .replace(/\[(?:已生成产物|关联产物|产物)[^\]]*\]/gu, '')
    .replace(/\b(?:artifact_id|attachment_id)\s*=\s*["']?[a-zA-Z0-9_-]+["']?/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function parseJsonUnknown(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return null
  }
}

function parseTurnActivities(
  raw: string | null | undefined,
  redact: (text: string) => string,
  allowArtifacts: boolean,
): TurnActivityItem[] {
  if (!raw || raw === '[]') return []
  const arr = z.array(z.unknown()).safeParse(parseJsonUnknown(raw))
  if (!arr.success) return []
  const out: TurnActivityItem[] = []
  for (const item of arr.data) {
    const validated = TurnActivityEntrySchema.safeParse(item)
    if (!validated.success) continue
    const tool = validated.data.tool.trim().slice(0, 48)
    if (!isAllowedEvidenceTool(tool, allowArtifacts)) continue
    const label = cleanOneLine(stripArtifactPointerText(validated.data.label), redact, 160)
    const status = (validated.data.status ?? 'done').trim().slice(0, 24)
    if (!tool || !label) continue
    out.push({ tool, label, status })
    if (out.length >= 6) break
  }
  return out
}

function summarizeActivityChain(activities: readonly TurnActivityItem[]): string {
  if (!activities.length) return ''
  return activities
    .slice(0, 4)
    .map((a) => `${a.tool}(${a.status === 'error' ? '失败' : a.status}):${a.label.slice(0, 48)}`)
    .join(' → ')
    .slice(0, 160)
}

export function collectEpochEvidenceRefs(
  db: Database.Database,
  turns: readonly {
    id: string
    rowid: number
    generation: number | null
    kind: 'chat' | 'task'
    state: string
    memoryDisabled: number
    tainted: number
    history_tainted: number
    secretBlocked: number
    activity?: string | null
  }[],
  epochNo: number,
  redact: (text: string) => string,
): CheckpointEvidenceRef[] {
  // Strictly clean, non-incognito, done chat turns only; never place tainted or incognito clues in trusted checkpoints.
  const cleanTurns = turns.filter(
    (t) =>
      t.kind === 'chat' &&
      t.state === 'done' &&
      !t.memoryDisabled &&
      !t.tainted &&
      !t.history_tainted &&
      !t.secretBlocked,
  )
  if (!cleanTurns.length) return []

  const maxRowid = Math.max(...cleanTurns.map((t) => t.rowid))
  const byTurn = linkedHistoryArtifacts(
    db,
    cleanTurns.map((t) => t.id),
    { cutoff: maxRowid },
  )

  const refs: CheckpointEvidenceRef[] = []
  for (const turn of cleanTurns) {
    if (refs.length >= MAX_EVIDENCE_REFS_PER_EPOCH) break
    const gen = turn.generation ?? 0
    const artifacts = (byTurn.get(turn.id) ?? []).filter((a) => !a.tainted)
    for (const a of artifacts) {
      if (refs.length >= MAX_EVIDENCE_REFS_PER_EPOCH) break
      refs.push({
        epochNo,
        turnId: turn.id,
        generation: gen,
        kind: 'artifact',
        label: cleanOneLine(a.linkedTitle || a.title, redact, 80),
        artifactId: a.id,
        version: a.linkedVersion,
      })
    }
    const activities = parseTurnActivities(turn.activity, redact, true)
    const notable = activities.some((a) => a.status === 'error' || a.tool === 'sandbox_exec')
    if (notable && refs.length < MAX_EVIDENCE_REFS_PER_EPOCH) {
      const chain = summarizeActivityChain(activities)
      if (chain) {
        refs.push({
          epochNo,
          turnId: turn.id,
          generation: gen,
          kind: 'activity',
          label: chain,
        })
      }
    }
  }
  return refs
}

export function mergeEvidenceRefs(
  prev: readonly CheckpointEvidenceRef[],
  next: readonly CheckpointEvidenceRef[],
  epochNo: number,
): CheckpointEvidenceRef[] {
  const kept = prev.filter((r) => r.epochNo < epochNo)
  const merged = [...kept]
  const seen = new Set(kept.map((r) => `${r.turnId}:${r.kind}:${r.artifactId ?? ''}`))
  for (const ref of next) {
    const key = `${ref.turnId}:${ref.kind}:${ref.artifactId ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(ref)
  }
  return merged.slice(-MAX_EVIDENCE_REFS_TOTAL)
}

export function formatEvidenceRefLines(refs: readonly CheckpointEvidenceRef[]): string[] {
  if (!refs.length) return []
  return refs.slice(-6).map((ref) => {
    if (ref.kind === 'artifact' && ref.artifactId) {
      return `E${ref.epochNo} · 产物 · turn_id=${ref.turnId} · 《${ref.label}》(artifact_id=${ref.artifactId}, v${ref.version ?? 1})`
    }
    if (ref.kind === 'tool_ref') {
      return `E${ref.epochNo} · 工具回执 · turn_id=${ref.turnId} · ${ref.label}`
    }
    return `E${ref.epochNo} · 执行轨迹 · turn_id=${ref.turnId} · ${ref.label}`
  })
}

export function loadTurnHistoricalEvidence(
  db: Database.Database,
  input: {
    turnIds: readonly string[]
    origin: string
    currentTopic: number
    scopeTopicOnly: boolean
    now: number
    secrets: readonly string[]
    allowArtifacts: boolean
  },
): Map<string, TurnHistoricalEvidence> {
  const out = new Map<string, TurnHistoricalEvidence>()
  if (!input.turnIds.length) return out

  const redact = (text: string) => redactSecrets(text, input.secrets)
  const originBoundary = db.prepare('SELECT topic, rowid FROM turns WHERE id=?').get(input.origin) as
    | { topic: number; rowid: number }
    | undefined
  const originTopic = originBoundary?.topic ?? null
  const cutoffRowid = originBoundary?.rowid ?? Number.MAX_SAFE_INTEGER

  // Re-verify non-incognito & temporal visibility of every requested turnId before attaching any evidence.
  const turnRows = db
    .prepare(
      `SELECT t.id, t.topic, t.rowid, t.activity, t.tainted, t.history_tainted, COALESCE(o.generation, 0) AS generation
       FROM turns t LEFT JOIN turn_output o ON o.turn_id = t.id
       WHERE t.id IN (SELECT value FROM json_each(@ids))
         AND t.memoryDisabled = 0 AND t.state != 'writing' AND t.kind IN ('chat', 'task')
         AND (@scopeTopic IS NULL OR t.topic = @scopeTopic)
         AND (@originTopic IS NULL OR t.topic != @originTopic OR t.rowid < @cutoffRowid)`,
    )
    .all({
      ids: JSON.stringify(input.turnIds),
      scopeTopic: input.scopeTopicOnly ? input.currentTopic : null,
      originTopic,
      cutoffRowid,
    }) as {
    id: string
    topic: number
    rowid: number
    activity: string | null
    tainted: number
    history_tainted: number
    generation: number
  }[]

  if (!turnRows.length) return out
  const allowedIds = turnRows.map((r) => r.id)
  const genByTurn = new Map(turnRows.map((r) => [r.id, r.generation]))
  const turnTaintedMap = new Map(turnRows.map((r) => [r.id, Boolean(r.tainted || r.history_tainted)]))

  const minReceiptCreatedAt = input.now - TOOL_RECEIPT_TTL_MS

  const artifactMap = input.allowArtifacts
    ? linkedHistoryArtifacts(db, allowedIds, { origin: input.origin })
    : new Map<string, HistoryArtifactPointer[]>()

  const toolRefRows = db
    .prepare(
      `SELECT r.id, r.turn_id, r.generation, r.tool_name, r.summary, r.char_count, r.tainted, r.expires_at
       FROM tool_result_refs r
       WHERE r.turn_id IN (SELECT value FROM json_each(@ids))
         AND r.memory_disabled = 0
       ORDER BY r.created_at DESC`,
    )
    .all({ ids: JSON.stringify(allowedIds) }) as {
    id: string
    turn_id: string
    generation: number
    tool_name: string
    summary: string
    char_count: number
    tainted: number
    expires_at: number
  }[]

  const expiredToolKeys = new Set<string>()
  const toolRefsByTurn = new Map<string, TurnHistoricalEvidence['toolRefs']>()
  for (const row of toolRefRows) {
    if (genByTurn.get(row.turn_id) !== row.generation) continue
    if (row.expires_at <= input.now) {
      expiredToolKeys.add(`${row.turn_id}:${row.generation}:${row.tool_name}`)
      continue
    }
    if (!isAllowedEvidenceTool(row.tool_name, input.allowArtifacts)) continue
    const list = toolRefsByTurn.get(row.turn_id) ?? []
    if (list.length >= 3) continue
    const summary = cleanOneLine(stripArtifactPointerText(row.summary), redact, 220)
    if (!summary) continue
    list.push({
      id: row.id,
      toolName: row.tool_name,
      summary,
      charCount: row.char_count,
      tainted: Boolean(row.tainted || isExternalTool(row.tool_name)),
      expiresAt: row.expires_at,
    })
    toolRefsByTurn.set(row.turn_id, list)
  }

  // Join runs so background delegation/timer tool_result events (written with turn_id=NULL and linked via runs.turn_id
  // upon settlement) are also surfaced cleanly for delivered task turns at matching generation within the 7-day TTL.
  const eventRows = db
    .prepare(
      `SELECT COALESCE(e.turn_id, r.turn_id) AS resolved_turn_id,
              CASE WHEN e.turn_id IS NOT NULL THEN e.generation ELSE COALESCE(r.generation, 0) END AS resolved_gen,
              e.payload_json, e.tainted, e.created_at
       FROM session_events e
       LEFT JOIN runs r ON r.id = e.run_id
       WHERE e.kind = 'tool_result'
         AND e.created_at > @minCreatedAt
         AND (
           e.turn_id IN (SELECT value FROM json_each(@ids))
           OR (e.turn_id IS NULL AND r.turn_id IN (SELECT value FROM json_each(@ids)))
         )
       ORDER BY e.rowid ASC`,
    )
    .all({ ids: JSON.stringify(allowedIds), minCreatedAt: minReceiptCreatedAt }) as {
    resolved_turn_id: string
    resolved_gen: number
    payload_json: string
    tainted: number
    created_at: number
  }[]

  const receiptsByTurn = new Map<string, TurnHistoricalEvidence['sessionReceipts']>()
  for (const row of eventRows) {
    if (genByTurn.get(row.resolved_turn_id) !== row.resolved_gen) continue
    const list = receiptsByTurn.get(row.resolved_turn_id) ?? []
    if (list.length >= 4) continue
    const validated = SessionToolResultPayloadSchema.safeParse(parseJsonUnknown(row.payload_json))
    if (!validated.success) continue
    const payload = validated.data
    const toolName = (payload.toolName ?? payload.tool ?? payload.name ?? '').trim()
    if (!isAllowedEvidenceTool(toolName, input.allowArtifacts)) continue
    if (expiredToolKeys.has(`${row.resolved_turn_id}:${row.resolved_gen}:${toolName}`)) continue
    const rawText = payload.text ?? payload.summary ?? ''
    const excerpt = cleanOneLine(stripArtifactPointerText(rawText), redact, 240)
    if (!excerpt) continue
    list.push({
      toolName,
      excerpt,
      tainted: Boolean(row.tainted || payload.tainted || isExternalTool(toolName)),
      expiresAt: row.created_at + TOOL_RECEIPT_TTL_MS,
    })
    receiptsByTurn.set(row.resolved_turn_id, list)
  }

  for (const row of turnRows) {
    const artifacts = artifactMap.get(row.id) ?? []
    const activities = parseTurnActivities(row.activity, redact, input.allowArtifacts)
    const toolRefs = toolRefsByTurn.get(row.id) ?? []
    const sessionReceipts = receiptsByTurn.get(row.id) ?? []
    const hasTainted =
      Boolean(turnTaintedMap.get(row.id)) ||
      artifacts.some((a) => Boolean(a.tainted)) ||
      toolRefs.some((r) => r.tainted) ||
      sessionReceipts.some((r) => r.tainted)
    out.set(row.id, {
      turnId: row.id,
      artifacts,
      activities,
      toolRefs,
      sessionReceipts,
      hasTainted,
    })
  }
  return out
}

export function formatTurnEvidenceBlock(
  ev: TurnHistoricalEvidence | undefined,
  redact: (text: string) => string,
  options: { budgetChars?: number } = {},
): string {
  if (!ev) return ''
  const lines: string[] = []
  let remaining = options.budgetChars ?? MAX_WINDOW_EVIDENCE_CHARS

  const push = (line: string) => {
    if (!line || line.length + 1 > remaining) return
    lines.push(line)
    remaining -= line.length + 1
  }

  for (const a of ev.artifacts) {
    const linkedTitle = cleanOneLine(a.linkedTitle || a.title, redact, 120)
    const currentTitle = cleanOneLine(a.title, redact, 120)
    const renamedNote = linkedTitle !== currentTitle ? `（现已更名为《${currentTitle}》）` : ''
    const verLabel =
      a.linkedVersion !== a.currentVersion ? `当轮 v${a.linkedVersion}，当前最新 v${a.currentVersion}` : `v${a.currentVersion}`
    const summaryText = cleanOneLine(a.linkedSummary || a.summary || '', redact, 260)
    const base = `[关联产物] 《${linkedTitle}》${renamedNote}(artifact_id=${a.id}, ${verLabel}) — 可用 file_read(attachment_id="${a.id}") 读取当前最新 v${a.currentVersion} 完整正文`
    const full = summaryText ? `${base}\n  当轮版本摘要：${summaryText}` : base
    push(a.tainted ? fenceExternal('artifact', full) : full)
  }

  for (const r of ev.toolRefs) {
    const line = `[工具输出索引 result_ref=${r.id} | ${r.toolName} | 原 ${r.charCount} 字符] ${r.summary}`
    push(r.tainted ? fenceExternal(r.toolName, line) : line)
  }

  if (ev.activities.length) {
    const items = ev.activities.map((a) => `${a.tool}[${a.status}]: ${a.label}`).join('；')
    const line = `[当轮执行线索（仅作导航参考，不授予文件权限）] ${items}`
    push(ev.hasTainted ? fenceExternal('activity', line) : line)
  }

  for (const s of ev.sessionReceipts) {
    const line = `[工具回执 ${s.toolName}] ${s.excerpt}`
    push(s.tainted ? fenceExternal(s.toolName, line) : line)
  }

  return lines.join('\n')
}
