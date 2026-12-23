import type Database from 'better-sqlite3'
import type { TrajectoryStep } from '@aide/contracts'
import type { ConverseDraft, ConverseRoundStep } from '../../adapters/pi/index.js'
import type { ActivityItem } from './runtime.js'
import { EXTERNAL_TAINT_TOOL_NAMES } from './tool-loop-guard.js'

export const WRITING_GENERATION = `id=? AND state='writing' AND EXISTS (
  SELECT 1 FROM turn_output WHERE turn_id=turns.id AND generation=?)`
const ACTIVE_OUTPUT = `turn_id=? AND generation=? AND EXISTS (
  SELECT 1 FROM turns WHERE id=turn_id AND state='writing')`

const CITATION = /\s*⟦记忆[:：][^⟦⟧]*(⟧|$)/g
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

export function splitCitation(raw: string, writing = false) {
  const ids = [...raw.matchAll(CITATION)].flatMap((match) => match[0].match(UUID) ?? [])
  let text = raw.replace(CITATION, '')
  const open = text.lastIndexOf('⟦')
  if (writing && open > text.lastIndexOf('⟧')) text = text.slice(0, open)
  return { text, ids: ids.map((id) => id.toLowerCase()) }
}

export function turnOutput(
  db: Database.Database, id: string, generation: number, signal: AbortSignal, onFirstText?: () => void,
) {
  const steps: TrajectoryStep[] = []
  let current: TrajectoryStep | undefined
  // IDs can repeat in later model requests. Bind each batch to its own slice of the activity log.
  let start = 0
  let count = 0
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
    writeSteps.run(JSON.stringify(steps.filter(hasContent)), id, generation)
  }
  const publish = db.transaction((activity: ActivityItem[]) => {
    const changed = db.prepare(`UPDATE turns SET activity=?,tool_trace=?,tainted=MAX(tainted,?) WHERE ${WRITING_GENERATION}`)
      .run(
        JSON.stringify(activity.map(({ id, ...item }) => item)),
        JSON.stringify(activity.map(({ browser, ...item }) => item)),
        Number(activity.some((item) => EXTERNAL_TAINT_TOOL_NAMES.has(item.tool))),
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
      const preview = draft ? { ...draft, text: splitCitation(draft.text, true).text } : null
      if (!writeDraft.run(preview ? JSON.stringify(preview) : null, id, generation).changes) return
      if (onFirstText && preview?.text && preview.phase !== 'tool' && preview.round !== streamedRound) {
        streamedRound = preview.round
        // Let tool markers in the same provider chunk settle before SSE reads the latest snapshot.
        setImmediate(onFirstText)
      }
    },
    onRoundStep({ toolCallIds, ...step }: ConverseRoundStep) {
      if (!db.open || signal.aborted) return
      start = count
      ids = new Set(toolCallIds)
      current = { ...step, toolCalls: [] }
      persistStep()
    },
    setActivity(activity: ActivityItem[]) {
      if (db.open && !signal.aborted) publish.immediate(activity)
    },
  }
}
