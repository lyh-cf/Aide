import { Turn, type DeliveryFeedback, type ClarificationStatus } from '@aide/contracts'
import { awaitingImReply } from '../inbox/index.js'
import { displayedSelection } from '../clarification/index.js'

export const RATEABLE = `SELECT d.id FROM delegations d JOIN schedules s ON s.delegation=d.id
  WHERE d.state IN ('Active','Paused') AND s.status IN ('active','paused')`
export const pendingReply = awaitingImReply('i')
export const pendingRecovery = `u.state='interrupted' AND u.stopped=0 AND EXISTS (
  SELECT 1 FROM event_inbox i WHERE i.turn_id=u.id AND ${pendingReply})`
// 每轮对话连同它作为后台交付的评价
export const TURNS = `SELECT u.id, u.topic, u.kind, u.question, u.answer, u.state, u.memoryDisabled, u.created,
    u.activity, u.stopped, u.failure, u.memories, u.image, u.files, u.artifacts, u.tainted, u.sourceChannel, u.admissionSeq,
    CASE WHEN ${pendingRecovery} THEN 1 END AS pendingRecovery,
    r.id IS NOT NULL AS rateable, r.rating, r.note,
    (SELECT json_object('id',d.id,'kind',d.kind,'summary',d.summary,'toolName',d.tool_name,'status',d.status,'uiPayload',json(d.ui_payload_json))
     FROM deferred_calls d WHERE d.turn_id=u.id AND d.generation=o.generation AND d.status IN ('pending','approved','rejected')) AS deferred_json,
    o.generation, o.seq, o.progress_json, o.draft_json, o.partial,
    c.id AS clarification_id, c.status AS clarification_status, c.intro, c.questions_json, c.selection_json, c.reply_turn_id,
    rep.question AS reply_question
  FROM turns u
  LEFT JOIN turn_output o ON o.turn_id=u.id
  LEFT JOIN turn_clarifications c ON c.parent_turn_id=u.id AND c.parent_generation=COALESCE(o.generation,0)
  LEFT JOIN turns rep ON rep.id=c.reply_turn_id
  LEFT JOIN task_runs r ON r.turn=u.id AND r.state='succeeded' AND r.delegation IN (${RATEABLE})`

export interface TurnRow extends Pick<typeof Turn._output, 'id' | 'topic' | 'kind' | 'question' | 'answer' | 'state' | 'created' | 'sourceChannel'> {
  deferred_json:string|null
  memoryDisabled: number
  activity: string
  stopped: number
  failure: string | null
  memories: string | null
  image: string | null
  files: string
  artifacts: string
  tainted: number
  rateable: number
  rating: typeof DeliveryFeedback._output['rating'] | null
  note: string | null
  generation: number | null
  admissionSeq: number | null
  pendingRecovery: number | null
  seq: number | null
  progress_json: string | null
  draft_json: string | null
  partial: string | null
  clarification_id: string | null
  clarification_status: ClarificationStatus | null
  intro: string | null
  questions_json: string | null
  selection_json: string | null
  reply_turn_id: string | null
  reply_question: string | null
}

function parseClarification(row: TurnRow) {
  if (!row.clarification_id) return null
  if (row.questions_json === null || row.clarification_status === null) throw Error('澄清卡记录不完整')
  const questions = JSON.parse(row.questions_json)
  return {
    id: row.clarification_id,
    intro: row.intro ?? '',
    questions,
    ...displayedSelection(row.clarification_status, questions, JSON.parse(row.selection_json ?? '[]'), row.reply_question),
    replyTurnId: row.reply_turn_id,
  }
}

export function parseTurn(row: TurnRow) {
  const delivery = row.rateable ? { feedback: row.rating ? { rating: row.rating, note: row.note } : null } : null
  return Turn.parse({
    ...row,
    image: row.image ? JSON.parse(row.image) : undefined,
    files: row.files ? JSON.parse(row.files) : [],
    artifacts: row.artifacts ? JSON.parse(row.artifacts) : [],
    generation: row.generation ?? 0,
    admissionSeq: row.state === 'writing' ? row.admissionSeq ?? undefined : undefined,
    pendingRecovery: row.pendingRecovery ? true : undefined,
    seq: row.seq ?? 0,
    progress: row.progress_json ?? [],
    draft: row.draft_json ?? null,
    partial: row.partial ?? null,
    clarification: parseClarification(row),
    deferred:row.deferred_json?JSON.parse(row.deferred_json):null,
    delivery,
  })
}
