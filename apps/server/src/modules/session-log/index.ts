import { recoverDeferred } from '../deferred/index.js'
import type Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import { MAIN_TOPIC_ID } from '@aide/contracts'
import { redactSecrets } from '../../inference-guard.js'
import { completeBatchInTx, pendingOwner } from '../inbox/index.js'
import { enqueueDirectedInTx } from '../outbox/index.js'
import { formatClarificationForChannel, recoverUnsettledTurns, redactClarificationCredentials } from '../clarification/index.js'

type Db = Database.Database
type Run = {
  id: string; topic: number; turnId: string | null; generation: number | null
  finalRound?: number; tainted?: boolean
}
type Terminal = 'delivered' | 'silent' | 'failed' | 'cancelled'
type EventKind = 'user_message' | 'assistant_tool_call' | 'tool_result' | 'assistant_final' | 'run_error' | 'system_notice'
type Details = Record<string, unknown>
const MAX_BYTES = 524288
const digest = (value: string) => createHash('sha256').update(value).digest('hex')

export function safeSessionText(value: string, secrets: readonly string[]) {
  if (/data:(?:image|audio|video)\//i.test(value) || /["'](?:jpeg|base64)["']\s*:\s*["'][^"']{128}/i.test(value))
    return '[已省略内联媒体]'
  const text = redactSecrets(value, secrets)
    .replace(/(["']?(?:password|passcode|api[_-]?key|authorization|cookie|(?:access[_-]?)?token|secret)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^,\n}]+)/gi, '$1[已隐藏]')
  return redactClarificationCredentials(text)
}

function serialize(payload: Details) {
  const json = JSON.stringify(payload)
  const bytes = Buffer.byteLength(json)
  if (bytes <= MAX_BYTES) return json
  // Size the serialized representation (including JSON escapes). Keep identifiers and a digest of the full safe event.
  const { text, args, ...fields } = payload
  const meta = { truncated: true, bytes, sha256: digest(json) }
  const body = typeof text === 'string' ? text : JSON.stringify(args ?? payload)
  let length = Math.min(body.length, MAX_BYTES)
  while (length > 0) {
    const prefix = body.slice(0, length).replace(/[\uD800-\uDBFF]$/, '')
    const limited = JSON.stringify({ ...fields, ...meta, text: prefix })
    if (Buffer.byteLength(limited) <= MAX_BYTES) return limited
    length = Math.floor(length / 2)
  }
  return JSON.stringify(meta)
}

function append(db: Db, run: Run, kind: EventKind, payload: Details, at: number, tainted = false) {
  run.tainted ||= tainted
  const safe = run.tainted ? { ...payload, tainted: true, origin: 'external_untrusted' } : payload
  const result = db.prepare(`INSERT INTO session_events(topic,run_id,turn_id,generation,kind,payload_json,tainted,created_at)
    VALUES(?,?,?,?,?,?,?,?)`).run(run.topic, run.id, run.turnId, run.generation ?? 0, kind, serialize(safe), Number(run.tainted), at)
  if (!result.changes) throw Error('会话事件未提交')
}

export function startTurnInTx(db: Db, turnId: string, turn: {
  topic: number; generation: number; question: string; sourceChannel: string; secretBlocked: number
  image: string | null; files: string; memoryDisabled: number
}, now: number, secrets: readonly string[]) {
  const run = { id: String(randomUUID()), topic: turn.topic, turnId, generation: turn.generation }
  const inserted = db.prepare(`INSERT INTO runs(id,topic,turn_id,generation,trigger_kind,state,started_at)
    VALUES(?,?,?,?,?,'running',?)`).run(run.id, run.topic, turnId, run.generation, turn.sourceChannel, now)
  if (!inserted.changes) throw Error('对话运行未登记')
  append(db, run, 'user_message', {
    text: turn.secretBlocked ? '[REDACTED_SECRET]' : safeSessionText(turn.question, secrets),
    memoryDisabled: Boolean(turn.memoryDisabled),
    mediaIds: [turn.image && JSON.parse(turn.image).id, ...JSON.parse(turn.files).map((f: { id: string }) => f.id)].filter(Boolean),
  }, now, Boolean(turn.image || turn.files !== '[]'))
  return run
}

export function startTaskInTx(db: Db, task: string, delegation: string, attempt: number, now: number) {
  const run = { id: randomUUID(), topic: MAIN_TOPIC_ID, turnId: null, generation: null }
  const inserted = db.prepare(`INSERT INTO runs(id,topic,task_run_id,delegation_id,attempt,trigger_kind,state,started_at)
    VALUES(?,?,?,?,?,'delegation','running',?)`).run(run.id, run.topic, task, delegation, attempt, now)
  if (!inserted.changes) throw Error('委托运行未登记')
  return run
}

export function startTimerInTx(db: Db, timerId: string, topic: number, attempt: number, now: number) {
  if (!db.inTransaction || !Number.isSafeInteger(attempt) || attempt < 1) throw Error('跟进领取无效')
  const run = { id: randomUUID(), topic, turnId: null, generation: null }
  const inserted = db.prepare(`INSERT INTO runs(id,topic,timer_id,attempt,trigger_kind,state,started_at)
    VALUES(?,?,?,?,'timer','running',?)`).run(run.id, topic, timerId, attempt, now)
  if (inserted.changes !== 1) throw Error('跟进运行未登记')
  return run
}

export type SessionRun = Run
export function logModelEvents(db: Db, run: Run, clock: () => number, system: string, tools: unknown) {
  db.prepare("UPDATE runs SET frozen_prefix_hash=COALESCE(frozen_prefix_hash,?) WHERE id=? AND state='running'").run(
    digest(JSON.stringify([system, tools])), run.id)
  return (event: { kind: 'assistant_tool_call' | 'tool_result' | 'assistant_final'; round: number; tainted: boolean }) => {
    // Final output may still be vetoed or transformed. Publish only the business result in its settlement transaction.
    if (event.kind === 'assistant_final') {
      run.finalRound = event.round
      run.tainted ||= event.tainted
      return
    }
    if (!db.open) return
    const { kind, ...payload } = event
    db.transaction(() => {
      if (db.prepare("SELECT 1 FROM runs WHERE id=? AND state='running'").get(run.id))
        append(db, run, kind, payload, clock(), event.tainted)
    }).immediate()
  }
}

export function finishRunInTx(db: Db, run: Run, state: Terminal, now: number, options: {
  significance?: number; threshold?: number; turnId?: string; text?: string; reason?: string; tainted?: boolean; secrets?: readonly string[]
} = {}) {
  const turnId = options.turnId ?? run.turnId
  const error = options.reason ?? null
  const changed = db.prepare(`UPDATE runs SET state=?,turn_id=?,finished_at=?,error=?
    WHERE id=? AND state='running'`).run(state, turnId, now, error, run.id)
  if (!changed.changes) throw Error('运行终态未提交')
  const delivered = state === 'delivered'
  const payload = delivered
    ? { state, round: run.finalRound, text: safeSessionText(options.text ?? '', options.secrets ?? []) }
    : { state, reason: error, significance: options.significance, threshold: options.threshold }
  append(db, { ...run, turnId }, delivered ? 'assistant_final' : state === 'silent' ? 'system_notice' : 'run_error',
    payload, now, options.tainted)
}

export function finishCurrentTurnInTx(db: Db, turnId: string, state: Terminal, now: number, text?: string) {
  const run = db.prepare<[string], Run>(`SELECT r.id,r.topic,r.turn_id AS turnId,r.generation FROM runs r
    LEFT JOIN turn_output o ON o.turn_id=r.turn_id
    WHERE r.turn_id=? AND r.generation=COALESCE(o.generation,0) AND r.task_run_id IS NULL AND r.timer_id IS NULL AND r.state='running'`).get(turnId)
  if (run) finishRunInTx(db, run, state, now, { text, reason: state === 'delivered' ? undefined : state })
}

export function interruptRunsInTx(db: Db, now: number, all = false) {
  const rows = db.prepare<[], Run>(`SELECT id,topic,turn_id AS turnId,generation FROM runs
    WHERE state='running' ${all ? '' : 'AND task_run_id IS NULL AND timer_id IS NULL'}`).all()
  for (const run of rows) finishRunInTx(db, run, 'failed', now, { reason: 'interrupted' })
}

export function logSandboxInTx(db: Db, turnId: string, topic: number, now: number, text: string, failed: boolean) {
  const run = { id: randomUUID(), topic, turnId, generation: 0 }
  if (!db.prepare(`INSERT INTO runs(id,topic,turn_id,generation,trigger_kind,state,started_at)
    VALUES(?,?,?,0,'sandbox','running',?)`).run(run.id, topic, turnId, now).changes) throw Error('沙盒运行未登记')
  finishRunInTx(db, run, failed ? 'failed' : 'delivered', now, { text, tainted: true, reason: failed ? 'sandbox' : undefined })
}

export function terminalCardText(db: Db, id: string, generation: number) {
  const card = db.prepare<[string, number], { intro: string; questions_json: string }>(
    'SELECT intro,questions_json FROM turn_clarifications WHERE parent_turn_id=? AND parent_generation=?')
    .get(id, generation)
  return card && formatClarificationForChannel({ intro: card.intro, questions: JSON.parse(card.questions_json) })
}

// Called before attaching channels or allowing a later message to supersede a committed card.
export function recoverForegroundInTx(db: Db, now: number) {
  recoverDeferred(db)
  const ids = recoverUnsettledTurns(db)
  for (const id of ids) {
    const turn = db.prepare<[string], { generation: number }>(`SELECT COALESCE(o.generation,0) AS generation
      FROM turns t LEFT JOIN turn_output o ON o.turn_id=t.id WHERE t.id=? AND t.state='done'`).get(id)
    if (!turn) continue
    const text = terminalCardText(db, id, turn.generation)
    if (!text) continue
    const owner = pendingOwner(db, id)
    if (owner) {
      enqueueDirectedInTx(db, owner.channel, owner.channel === 'telegram' ? owner.chatId : owner.senderId, {
        kind: 'im_reply', dedupeKey: `im_reply:${id}:${turn.generation}`, body: text, plainText: true, onTime: true,
      }, now)
      completeBatchInTx(db, owner, now)
    }
    finishCurrentTurnInTx(db, id, 'delivered', now, text)
  }
  interruptRunsInTx(db, now)
  return ids
}
