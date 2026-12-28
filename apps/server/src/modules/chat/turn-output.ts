import type Database from 'better-sqlite3'
import type { TrajectoryStep } from '@aide/contracts'
import type { ConverseDraft, ConverseRoundStep, ConverseUsage } from '../../adapters/pi/index.js'
import { containsSecret, redactSecrets, type trackSecrets } from '../../inference-guard.js'
import type { ActivityItem } from './runtime.js'
import { isExternalTool } from './tool-loop-guard.js'

export const WRITING_GENERATION = `id=? AND state='writing' AND EXISTS (
  SELECT 1 FROM turn_output WHERE turn_id=turns.id AND generation=?)`
const ACTIVE_OUTPUT = `turn_id=? AND generation=? AND EXISTS (
  SELECT 1 FROM turns WHERE id=turn_id AND state='writing')`

export function turnUsage() {
  const totals = { firstPrompt: 0, lastPrompt: 0, lastCompletion: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  function record(usage: ConverseUsage) {
    if (usage.promptTokens) {
      totals.firstPrompt ||= usage.promptTokens
      totals.lastPrompt = usage.promptTokens
    }
    if (usage.output) totals.lastCompletion = usage.output
    totals.input += usage.input
    totals.output += usage.output
    totals.cacheRead += usage.cacheRead
    totals.cacheWrite += usage.cacheWrite
    totals.total += usage.totalTokens
  }
  return { totals, record }
}

const CITATION = /\s*⟦记忆[:：][^⟦⟧]*(⟧|$)/g
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

export function splitCitation(raw: string, writing = false) {
  const ids = [...raw.matchAll(CITATION)].flatMap((match) => match[0].match(UUID) ?? [])
  let text = raw.replace(CITATION, '')
  const open = text.lastIndexOf('⟦')
  if (writing && open > text.lastIndexOf('⟧')) text = text.slice(0, open)
  return { text, ids: ids.map((id) => id.toLowerCase()) }
}

function outputJson(value: unknown, redact: (text: string) => string) {
  return JSON.stringify(value, (key, field) => {
    if (typeof field !== 'string') return field
    if (key === 'thinking' || key === 'narration')
      return redact(field).slice(0, key === 'thinking' ? 8000 : 4000).replace(/[\uD800-\uDBFF]$/, '')
    if (key === 'text' || key === 'id' || key === 'tool' || key === 'label' || key === 'actionLabel') return redact(field)
    return field
  })
}

export function redactTurnOutput(db: Database.Database, id: string, secrets: readonly string[], generation?: number) {
  if (!secrets.length) return
  const row = db.prepare('SELECT generation,progress_json,draft_json,activity,tool_trace FROM turns JOIN turn_output ON turn_id=id WHERE id=?')
    .get(id) as { generation: number; progress_json: string; draft_json: string | null; activity: string; tool_trace: string } | undefined
  if (!row || (generation !== undefined && generation !== row.generation)) return
  function scrub(raw: string) {
    if (!raw.includes('\\') && !containsSecret(raw, secrets)) return raw
    return outputJson(JSON.parse(raw), text => redactSecrets(text, secrets))
  }
  const progress = scrub(row.progress_json)
  const draft = row.draft_json && scrub(row.draft_json)
  const activity = scrub(row.activity)
  const trace = scrub(row.tool_trace)
  if (progress !== row.progress_json || draft !== row.draft_json)
    db.prepare('UPDATE turn_output SET progress_json=?,draft_json=?,seq=seq+1 WHERE turn_id=?').run(progress, draft, id)
  if (activity !== row.activity || trace !== row.tool_trace)
    db.prepare('UPDATE turns SET activity=?,tool_trace=? WHERE id=?').run(activity, trace, id)
}

export function turnOutput(
  db: Database.Database, id: string, generation: number, signal: AbortSignal, onFirstText?: () => void,
  secrets?: ReturnType<typeof trackSecrets>,
) {
  const redact = secrets?.redact ?? ((text: string) => text)
  const steps: TrajectoryStep[] = JSON.parse(db.prepare('SELECT progress_json FROM turn_output WHERE turn_id=? AND generation=?').pluck().get(id,generation) as string || '[]')
  let current: TrajectoryStep | undefined
  // IDs can repeat in later model requests. Bind each batch to its own slice of the activity log.
  let start = 0
  let count = Number(db.prepare('SELECT json_array_length(activity) FROM turns WHERE id=?').pluck().get(id)??0)
  for(const step of steps) for(const call of step.toolCalls) if(call.status==='running') call.status='done'
  let ids = new Set<string>()
  let toolDraft = false
  let streamedRound = -1
  const writeDraft = db.prepare(`UPDATE turn_output SET draft_json=?,seq=seq+1 WHERE ${ACTIVE_OUTPUT}`)
  const writeSteps = db.prepare(`UPDATE turn_output SET progress_json=?,seq=seq+1 WHERE ${ACTIVE_OUTPUT}`)
  const hasContent = (step: TrajectoryStep) => step.narration || step.thinking || step.toolCalls.length
  function persistStep() {
    // Pi may reject every call before execute. Keep an empty round pending until a tool actually starts.
    if (!current || !hasContent(current)) return
    if (steps.at(-1) !== current) steps.push(current)
    writeSteps.run(outputJson(steps.filter(hasContent), redact), id, generation)
  }
  const publish = db.transaction((activity: ActivityItem[]) => {
    const changed = db.prepare(`UPDATE turns SET activity=?,tool_trace=?,tainted=MAX(tainted,?) WHERE ${WRITING_GENERATION}`)
      .run(
        outputJson(activity.map(({ id, ...item }) => item), redact),
        outputJson(activity.map(({ browser, ...item }) => item), redact),
        Number(activity.some((item) => isExternalTool(item.tool))),
        id, generation,
      ).changes
    if (!changed) return
    count = activity.length
    if (current) {
      current.toolCalls = activity.slice(start).filter(item => ids.has(item.id))
        .map(({ tool, label, status }) => ({ tool, label, status }))
      persistStep()
    }
  })
  return {
    onDraft(draft: ConverseDraft | null) {
      if (!db.open || signal.aborted) return
      // Terminal prose stays visible until settle_turn_output clears it atomically with the answer or partial.
      if (!draft && !toolDraft) return
      toolDraft = draft?.phase === 'tool'
      const preview = draft ? {
        ...draft, text: redact(splitCitation(draft.text, true).text), thinking: redact(draft.thinking).slice(0, 8000),
      } : null
      if (!writeDraft.run(preview ? JSON.stringify(preview) : null, id, generation).changes) return
      if (onFirstText && preview?.text && preview.phase !== 'tool' && preview.round !== streamedRound) {
        streamedRound = preview.round
        // Let tool markers in the same provider chunk settle before SSE reads the latest snapshot.
        setImmediate(onFirstText)
      }
    },
    onRoundStep({ toolCallIds, ...step }: ConverseRoundStep) {
      if (!db.open || signal.aborted) return
      secrets?.forSettlement()
      start = count
      ids = new Set(toolCallIds)
      current = { ...step, toolCalls: [] }
      persistStep()
    },
    onRoundEnd() {
      if (secrets && db.open && !signal.aborted) redactTurnOutput(db, id, secrets.forSettlement(), generation)
    },
    setActivity(activity: ActivityItem[]) {
      if (db.open && !signal.aborted) publish.immediate(activity)
    },
  }
}
