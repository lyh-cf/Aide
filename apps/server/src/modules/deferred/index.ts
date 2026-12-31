import { reopenBatchInTx } from '../inbox/index.js'
import { cancelPendingByDelivery, cancelUnsentPromptInTx, enqueueDirectedInTx } from '../outbox/index.js'
import { createHash, randomUUID, randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import type { Database } from 'better-sqlite3'
import { DeferredCallCard, type ResolveDeferredCall } from '@aide/contracts'
import { assertSafeModelText } from '../../inference-guard.js'

export const BACKGROUND_DEFER_TTL_MS = 24 * 60 * 60 * 1000
export const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')

export function blobs(home: string) {
  const root = join(home, 'deferred-blobs')
  function path(hash: string) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw Error('图片摘要无效')
    for (const dir of [dirname(root), root]) if (existsSync(dir) && !lstatSync(dir).isDirectory()) throw Error('图片缓存路径无效')
    return join(root, hash + '.bin')
  }
  function read(hash: string) {
    const file = path(hash)
    if (!lstatSync(file).isFile()) throw Error('恢复图片不可用')
    const bytes = readFileSync(file)
    if (digest(bytes) !== hash) throw Error('恢复图片校验失败')
    return bytes
  }
  function write(bytes: Buffer) {
    const hash = digest(bytes), file = path(hash)
    mkdirSync(root, { recursive: true, mode: 0o700 })
    if (existsSync(file)) read(hash)
    else writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 })
    return hash
  }
  function collect(db: Database) {
    const live = references(db)
    path('0'.repeat(64))
    if (existsSync(root)) for (const name of readdirSync(root))
      if (/^[a-f0-9]{64}\.bin$/.test(name) && !live.has(name.slice(0, -4))) unlinkSync(join(root, name))
  }
  return { write, read, collect }
}

function references(db: Database) {
  return new Set(db.prepare<[], { hash: string }>(`SELECT DISTINCT j.value->>'sha256' AS hash FROM deferred_calls d,
    json_tree(d.frozen_messages_json) j WHERE j.type='object' AND j.value->>'type'='image_ref'`).all().map(r => r.hash))
}

export function verifyDeferred(db: Database, home: string) {
  if (db.prepare(`SELECT 1 FROM deferred_calls d LEFT JOIN runs r ON r.id=d.run_id
    LEFT JOIN task_runs tr ON tr.id=d.task_run_id LEFT JOIN timers tm ON tm.id=d.timer_id
    WHERE (d.status IN ('approved','rejected') AND NOT EXISTS (
        SELECT 1 FROM event_inbox i WHERE i.dedupe_key='defer:'||d.id AND i.source='deferred_resume' AND i.state='pending' AND i.topic=d.topic))
      OR r.topic IS NOT d.topic
      OR (d.owner_kind='turn' AND (r.turn_id IS NOT d.turn_id OR r.generation IS NOT d.generation))
      OR (d.owner_kind='task_run' AND (r.task_run_id IS NOT d.task_run_id OR r.delegation_id IS NOT d.delegation_id
        OR (d.status IN ('pending','approved','rejected') AND tr.state!='deferred')))
      OR (d.owner_kind='timer' AND (r.timer_id IS NOT d.timer_id
        OR (d.status IN ('pending','approved','rejected') AND tm.status!='deferred')))
      OR (d.status IN ('pending','approved','rejected') AND r.state!='deferred')
      OR NOT EXISTS(SELECT 1 FROM session_events e WHERE e.run_id=d.run_id AND e.kind='deferred_wait' AND e.payload_json->>'deferredId'=d.id)
      OR (d.resolved_at IS NOT NULL AND NOT EXISTS(SELECT 1 FROM session_events e WHERE e.run_id=d.run_id AND e.kind='deferred_resolved' AND e.payload_json->>'deferredId'=d.id))
    UNION ALL SELECT 1 FROM runs r WHERE state='deferred' AND NOT EXISTS(SELECT 1 FROM deferred_calls d WHERE d.run_id=r.id AND d.status IN ('pending','approved','rejected'))`).get())
    throw Error('待确认操作与运行日志不一致')
  return [...references(db)].map(hash => ({ path: 'deferred-blobs/' + hash + '.bin', digest: hash, size: blobs(home).read(hash).length }))
}

export type Wait = {
  expires_at: number | null; id: string; topic: number; owner_kind: 'turn' | 'task_run' | 'timer'
  turn_id: string | null; task_run_id: string | null; delegation_id: string | null; timer_id: string | null
  generation: number; run_id: string; status: string; kind: string
  command_json: string; summary: string; ui_payload_json: string; decision_json: string | null; effect_result_json: string | null
  loop_state_json: string; model_binding_json: string; sources_json: string; channel_origin_json: string | null
  confirm_code: string | null; memory_disabled: number; canonical_key: string; tainted: number; claim_attempt: number
  frozen_messages_json: string; frozen_tools_json: string; frozen_system: string
  tool_call_id: string; tool_name: string; cancelled_siblings_json: string; ordinal: number
}

export function confirmationCode(db: Database) {
  let code: string
  if (Number(db.prepare('SELECT count(confirm_code) FROM deferred_calls').pluck().get()) >= 65536) throw Error('确认码已用尽')
  do code = randomBytes(2).toString('hex').toUpperCase()
  while (db.prepare('SELECT 1 FROM deferred_calls WHERE confirm_code=?').get(code))
  return code
}

export function waitForId(db: Database, id: string): Wait | undefined {
  const row = db.prepare<[string], Wait>('SELECT * FROM deferred_calls WHERE id=?').get(id)
  if (!row) return undefined
  if (row.owner_kind === 'turn') {
    if (!row.turn_id) return undefined
    const valid = db.prepare<[string, number]>(
      `SELECT 1 FROM turns t JOIN turn_output o ON o.turn_id=t.id WHERE t.id=? AND o.generation=? AND t.stopped=0`,
    ).get(row.turn_id, row.generation)
    return valid ? row : undefined
  }
  if (row.owner_kind === 'task_run') {
    if (!row.task_run_id || !row.delegation_id) return undefined
    const valid = db.prepare<[string, string]>(
      `SELECT 1 FROM task_runs tr JOIN delegations d ON d.id=tr.delegation
       WHERE tr.id=? AND d.id=? AND tr.state IN ('running','deferred') AND d.state IN ('Active','Paused')`,
    ).get(row.task_run_id, row.delegation_id)
    return valid ? row : undefined
  }
  if (!row.timer_id) return undefined
  const valid = db.prepare<[string]>(`SELECT 1 FROM timers WHERE id=? AND status IN ('running','deferred')`).get(row.timer_id)
  return valid ? row : undefined
}

export function listPendingDeferred(db: Database, topic?: number, backgroundOnly = true) {
  const ownerFilter = backgroundOnly ? "AND owner_kind IN ('task_run','timer')" : ''
  const topicFilter = topic !== undefined ? 'AND topic=?' : ''
  const params = topic !== undefined ? [topic] : []
  const rows = db.prepare<unknown[], {
    id: string; kind: string; status: string; tool_name: string; summary: string; ui_payload_json: string
    owner_kind: string; delegation_id: string | null; task_run_id: string | null; timer_id: string | null
    topic: number; confirm_code: string | null; expires_at: number | null; created_at: number
  }>(`SELECT id,kind,status,tool_name,summary,ui_payload_json,owner_kind,delegation_id,task_run_id,timer_id,
      topic,confirm_code,expires_at,created_at
      FROM deferred_calls WHERE status IN ('pending','approved','rejected') ${ownerFilter} ${topicFilter}
      ORDER BY created_at DESC, rowid DESC`).all(...params)
  return rows.map(r => DeferredCallCard.parse({
    id: r.id, kind: r.kind, status: r.status, toolName: r.tool_name, summary: r.summary,
    uiPayload: JSON.parse(r.ui_payload_json), ownerKind: r.owner_kind,
    delegationId: r.delegation_id, taskRunId: r.task_run_id, timerId: r.timer_id,
    topic: r.topic, confirmCode: r.confirm_code, expiresAt: r.expires_at, createdAt: r.created_at,
  }))
}

export function event(db: Database, row: Wait, kind: string, payload: object, now: number) {
  const saved = db.prepare(`INSERT INTO session_events(topic,run_id,turn_id,generation,kind,payload_json,tainted,created_at)
    VALUES(?,?,?,?,?,?,?,?)`).run(row.topic, row.run_id, row.turn_id, row.generation, kind,
    JSON.stringify({ deferredId: row.id, ...payload }), row.tainted, now)
  if (!saved.changes) throw Error('待确认日志未提交')
}

export function resolveInTx(db: Database, id: string, decision: ResolveDeferredCall, now: number, secrets: readonly string[], resolvedBy: string, effect?: string) {
  const row = waitForId(db, id)
  if (!row) return
  if (row.status === 'pending' && row.expires_at != null && row.expires_at <= now) {
    cancelDeferredRowInTx(db, row, now, true)
    return
  }
  const status = decision.action === 'approve' ? 'approved' : 'rejected'
  const json = JSON.stringify(decision)
  if (row.status !== 'pending') return row.status === status && row.decision_json === json ? row : undefined
  if (row.kind === 'clarification' && status === 'approved' && !decision.answer) return
  assertSafeModelText(JSON.stringify([decision, effect]), secrets)
  if (status === 'approved') assertSafeModelText(row.command_json, secrets)
  // A rotated credential may invalidate replay without invalidating the user's decision.
  try { assertSafeModelText(JSON.stringify(row), secrets) }
  catch {
    db.prepare("UPDATE deferred_calls SET sources_json=json_set(sources_json,'$.invalidated',1) WHERE id=?").run(id)
  }
  if (!db.prepare(`UPDATE deferred_calls SET status=?,decision_json=?,resolved_at=?,effect_result_json=?
    WHERE id=? AND status='pending'`).run(status, json, now, effect ? JSON.stringify({ text: effect, applied: status === 'approved' }) : null, id).changes) return
  cancelPendingByDelivery(db, 'defer_prompt:' + id, now)
  event(db, row, 'deferred_resolved', { action: decision.action, resolvedBy }, now)
  if (!db.prepare(`INSERT INTO event_inbox(id,topic,source,source_class,external_id,dedupe_key,payload_json,state,available_at,created_at)
    VALUES(?,?,'deferred_resume','human',?,?,?,'pending',?,?) RETURNING id`)
    .get(randomUUID(), row.topic, id, 'defer:' + id, JSON.stringify({ deferredId: id }), now, now)) throw Error('未登记恢复指针')
  return row
}

export function recoverDeferred(db: Database) {
  const active = "FROM deferred_calls WHERE status IN ('approved','rejected')"
  db.exec(`UPDATE runs SET state='deferred' WHERE state='running' AND id IN (SELECT run_id ${active});
    UPDATE turns SET state='done',runPhase='settled' WHERE state='writing' AND id IN (SELECT turn_id ${active} AND turn_id IS NOT NULL);
    UPDATE task_runs SET state='deferred' WHERE state='running' AND id IN (SELECT task_run_id ${active} AND task_run_id IS NOT NULL);
    UPDATE timers SET status='deferred' WHERE status='running' AND id IN (SELECT timer_id ${active} AND timer_id IS NOT NULL);
    INSERT INTO event_inbox(id,topic,source,source_class,external_id,dedupe_key,payload_json,state,available_at,created_at)
      SELECT lower(hex(randomblob(16))),topic,'deferred_resume','human',id,'defer:'||id,json_object('deferredId',id),'pending',
        resolved_at,resolved_at ${active} AND NOT EXISTS (SELECT 1 FROM event_inbox WHERE dedupe_key='defer:'||deferred_calls.id);
    UPDATE event_inbox SET state='pending',claimed_at=NULL WHERE source='deferred_resume' AND state!='pending'
      AND external_id IN (SELECT id ${active});`)
}

export function claimInTx(db: Database, id: string, now: number) {
  const row = waitForId(db, id)
  if (!row || !['approved', 'rejected'].includes(row.status)) return
  if (!db.prepare("UPDATE event_inbox SET state='claimed',claimed_at=? WHERE dedupe_key=? AND state='pending'").run(now, 'defer:' + id).changes) return
  if (!db.prepare("UPDATE runs SET state='running' WHERE id=? AND state='deferred'").run(row.run_id).changes)
    throw Error('恢复运行态无效')
  if (row.owner_kind === 'turn') {
    if (!db.prepare("UPDATE turns SET state='writing',runPhase='running' WHERE id=? AND state='done'").run(row.turn_id).changes)
      throw Error('恢复代次无效')
  } else if (row.owner_kind === 'task_run') {
    if (!db.prepare("UPDATE task_runs SET state='running' WHERE id=? AND state='deferred'").run(row.task_run_id).changes)
      throw Error('后台委托恢复状态无效')
  } else {
    if (!db.prepare("UPDATE timers SET status='running' WHERE id=? AND status='deferred'").run(row.timer_id).changes)
      throw Error('跟进恢复状态无效')
  }
  if (!db.prepare('UPDATE deferred_calls SET claim_attempt=claim_attempt+1 WHERE id=?').run(id).changes) throw Error('恢复领取失败')
  row.claim_attempt++
  return row
}

export function finishInTx(db: Database, row: Wait, now: number) {
  if (!db.prepare(`UPDATE deferred_calls SET status='resumed',resumed_at=? WHERE id=? AND claim_attempt=?
    AND status IN ('approved','rejected')`).run(now, row.id, row.claim_attempt).changes) throw Error('恢复已失效')
  if (!db.prepare("UPDATE event_inbox SET state='done',finished_at=? WHERE dedupe_key=? AND state='claimed'").run(now, 'defer:' + row.id).changes)
    throw Error('恢复指针未结算')
}

function finalizeCancelledRowInTx(db: Database, row: Wait, now: number, expired: boolean) {
  const { unsent } = cancelUnsentPromptInTx(db, 'defer_prompt:' + row.id, now)
  if (expired && row.channel_origin_json) {
    const origin = JSON.parse(row.channel_origin_json) as { channel: string; senderId: string; chatId: string }
    if (origin.channel === 'telegram' || origin.channel === 'feishu') {
      enqueueDirectedInTx(db, origin.channel, origin.channel === 'telegram' ? origin.chatId : origin.senderId, {
        kind: 'deferred', dedupeKey: 'defer_expired:' + row.id, body: '待确认操作已过期并取消。', plainText: true, onTime: true,
      }, now)
    }
  } else if (!expired && unsent && row.owner_kind === 'turn' && row.turn_id) {
    reopenBatchInTx(db, row.turn_id, row.generation)
  }
  db.prepare("UPDATE event_inbox SET state='cancelled',finished_at=? WHERE dedupe_key=?").run(now, 'defer:' + row.id)
  if (expired && row.owner_kind === 'task_run' && row.task_run_id) {
    db.prepare("UPDATE task_runs SET state='cancelled',finished=?,lastError='待确认操作已超时取消' WHERE id=? AND state='deferred'")
      .run(now, row.task_run_id)
  }
  if (expired && row.owner_kind === 'timer' && row.timer_id) {
    db.prepare("UPDATE timers SET status='cancelled',finished_at=?,last_error='待确认操作已超时取消' WHERE id=? AND status='deferred'")
      .run(now, row.timer_id)
  }
  if (db.prepare("UPDATE runs SET state='cancelled',finished_at=? WHERE id=? AND state IN ('running','deferred')").run(now, row.run_id).changes)
    event(db, row, 'run_error', { state: 'cancelled', ...(expired ? { reason: 'expired' } : {}) }, now)
}

export function cancelDeferredRowInTx(db: Database, row: Wait, now: number, expired = false) {
  const updated = db.prepare<[string], Wait>(
    `UPDATE deferred_calls SET status='cancelled' WHERE id=? AND status IN ('pending','approved','rejected') RETURNING *`,
  ).get(row.id)
  if (updated) finalizeCancelledRowInTx(db, updated, now, expired)
}

export function cancelInTx(db: Database, turn: string, now: number, expired = false) {
  for (const row of db.prepare<[string], Wait>(`UPDATE deferred_calls SET status='cancelled'
    WHERE turn_id=? AND status IN ('pending','approved','rejected') RETURNING *`).all(turn)) {
    finalizeCancelledRowInTx(db, row, now, expired)
  }
}

export function cancelByDelegationInTx(db: Database, delegationId: string, now: number, expired = false) {
  for (const row of db.prepare<[string], Wait>(`UPDATE deferred_calls SET status='cancelled'
    WHERE delegation_id=? AND status IN ('pending','approved','rejected') RETURNING *`).all(delegationId)) {
    finalizeCancelledRowInTx(db, row, now, expired)
  }
}

export function cancelByTaskRunInTx(db: Database, taskRunId: string, now: number, expired = false) {
  for (const row of db.prepare<[string], Wait>(`UPDATE deferred_calls SET status='cancelled'
    WHERE task_run_id=? AND status IN ('pending','approved','rejected') RETURNING *`).all(taskRunId)) {
    finalizeCancelledRowInTx(db, row, now, expired)
  }
}

export function cancelByTimerInTx(db: Database, timerId: string, now: number, expired = false) {
  for (const row of db.prepare<[string], Wait>(`UPDATE deferred_calls SET status='cancelled'
    WHERE timer_id=? AND status IN ('pending','approved','rejected') RETURNING *`).all(timerId)) {
    finalizeCancelledRowInTx(db, row, now, expired)
  }
}

export function expireDeferred(db: Database, now: number) {
  let count = 0
  db.transaction(() => {
    const rows = db.prepare<[number], Wait>(
      "SELECT * FROM deferred_calls WHERE status='pending' AND expires_at IS NOT NULL AND expires_at<=?",
    ).all(now)
    for (const row of rows) {
      cancelDeferredRowInTx(db, row, now, true)
      count++
    }
  }).immediate()
  return count
}
