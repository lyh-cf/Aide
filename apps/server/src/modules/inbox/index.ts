import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { Ask, MAIN_TOPIC_ID } from '@aide/contracts'

type Db = Database.Database
export type ImSource = 'feishu' | 'telegram'
export type ImRow = {
  id: string; arrival: number; channel: ImSource; senderId: string; chatId: string
  payload: string; replyJson: string | null; receiptsJson: string; state: 'pending' | 'claimed'
  turnId: string | null; turnGeneration: number; createdAt: number; attempts: number
  retryAt: number; availableAt: number; batchId: string | null; topic: number; sourceClass: string
}

export const isHumanIm = (row: string) =>
  `${row}.source IN ('feishu','telegram') AND ${row}.source_class='human'`
export const imOwner = (row: string) => `${isHumanIm(row)} AND ${row}.batch_owner=1`
export const awaitingImReply = (row: string) => `${imOwner(row)}
  AND ${row}.state IN ('pending','claimed') AND ${row}.reply_json IS NULL
  AND ${row}.turn_generation=COALESCE((SELECT generation FROM turn_output WHERE turn_id=${row}.turn_id),0)`

const imColumns = `id,seq AS arrival,topic,source AS channel,source_class AS sourceClass,sender_id AS senderId,chat_id AS chatId,
  payload_json AS payload,reply_json AS replyJson,receipts_json AS receiptsJson,state,turn_id AS turnId,
  turn_generation AS turnGeneration,created_at AS createdAt,attempts,retry_at AS retryAt,
  available_at AS availableAt,batch_id AS batchId`

export function recordWebInTx(db: Db, turnId: string, topic: number, at: number) {
  const saved = db.prepare(`INSERT INTO event_inbox(id,topic,source,source_class,external_id,dedupe_key,
    payload_json,state,available_at,created_at,finished_at,turn_id)
    VALUES(?,?,'web','human',?,?,?,'done',?,?,?,?)`)
    .run(randomUUID(), topic, turnId, 'web:' + turnId, JSON.stringify({ turnId }), at, at, at, turnId)
  if (!saved.changes) throw Error('网页消息未能入箱')
}

export function recordSandboxInTx(db: Db, turnId: string, topic: number, at: number) {
  const key = 'sandbox:' + turnId
  const inserted = db.prepare(`INSERT INTO event_inbox(id,topic,source,source_class,external_id,dedupe_key,
    payload_json,available_at,created_at) VALUES(?,?,'sandbox','system',?,?,?,?,?)
    ON CONFLICT(dedupe_key) DO NOTHING`).run(randomUUID(), topic, turnId, key, JSON.stringify({ turnId }), at, at)
  if (!inserted.changes && !db.prepare(`SELECT 1 FROM event_inbox WHERE dedupe_key=? AND topic=?
    AND source='sandbox' AND source_class='system' AND external_id=? AND state='pending'`).get(key, topic, turnId))
    throw Error('沙盒完成指针未能入箱')
}

export function finishSandboxInTx(db: Db, turnId: string, topic: number, at: number) {
  if (!db.prepare(`UPDATE event_inbox SET state='done',turn_id=?,finished_at=? WHERE dedupe_key=?
    AND topic=? AND source='sandbox' AND source_class='system' AND state='pending'`)
    .run(turnId, at, 'sandbox:' + turnId, topic).changes) throw Error('沙盒完成指针未结算')
}

export function admitIm(db: Db, source: ImSource, entry: {
  externalMessageId: string; senderId: string; chatId: string
}, payload: string, now: number) {
  return db.transaction(() => {
    const key = source + ':' + entry.externalMessageId
    const inserted = db.prepare(`INSERT INTO event_inbox(id,source,source_class,external_id,dedupe_key,
      sender_id,chat_id,payload_json,available_at,created_at) VALUES(?,?,'human',?,?,?,?,?,?,?)
      ON CONFLICT(dedupe_key) DO NOTHING`)
      .run(randomUUID(), source, entry.externalMessageId, key, entry.senderId, entry.chatId, payload, now, now)
    if (inserted.changes) return true
    if (!db.prepare(`SELECT 1 FROM event_inbox WHERE dedupe_key=? AND source=? AND external_id=?
      AND sender_id=? AND chat_id=? AND source_class='human'`)
      .get(key, source, entry.externalMessageId, entry.senderId, entry.chatId)) throw Error('通道消息未写入收件箱')
    return false
  }).immediate()
}

export class InboxWriteError extends Error {}

// RETURNING has no guaranteed order. IGNORE in a trigger can skip just one member.
function checked(db: Db, expected: string[], sql: string, ...params: unknown[]) {
  if (!db.inTransaction || !expected.length) throw Error('收件箱批次缺少事务或成员')
  let ids: unknown[]
  try {
    ids = db.prepare(sql + ' RETURNING id').pluck().all(...params)
  } catch (cause) {
    throw new InboxWriteError('收件箱写入失败', { cause })
  }
  const members = new Set(ids)
  if (ids.length !== expected.length || expected.some(id => !members.has(id)))
    throw new InboxWriteError('收件箱批次未完整提交')
}

function memberIds(db: Db, batchId: string) {
  return db.prepare('SELECT id FROM event_inbox WHERE batch_id=? ORDER BY seq').pluck().all(batchId) as string[]
}

function updateBatch(db: Db, row: ImRow, assignments: string, ...params: unknown[]) {
  if (!row.batchId) throw Error('收件箱批次未封口')
  const expected = memberIds(db, row.batchId)
  if (expected[0] !== row.id) throw Error('收件箱批首不匹配')
  checked(db, expected, `UPDATE event_inbox SET ${assignments}
    WHERE batch_id=? AND state=? AND turn_id IS ? AND turn_generation=? AND batch_owner=(id=?)
      AND source=? AND topic=? AND sender_id=? AND chat_id=? AND source_class=?`,
    ...params, row.batchId, row.state, row.turnId, row.turnGeneration, row.id,
    row.channel, row.topic, row.senderId, row.chatId, row.sourceClass)
}

export function pendingOwner(db: Db, turnId: string) {
  return db.prepare<[string], ImRow>(`SELECT ${imColumns} FROM event_inbox i
    WHERE turn_id=? AND ${awaitingImReply('i')}`).get(turnId)
}

export function advanceGenerationInTx(db: Db, turnId: string) {
  const owner = pendingOwner(db, turnId)
  if (!owner) return false
  updateBatch(db, owner, 'turn_generation=turn_generation+1')
  return true
}

export function snapshotInTx(db: Db, owner: ImRow, reply: unknown) {
  updateBatch(db, owner, 'reply_json=CASE WHEN batch_owner=1 THEN ? END', JSON.stringify(reply))
}

export function replacePendingReplyInTx(db: Db, turnId: string, reply: { text: string; plainText: boolean } | null) {
  const filter = `turn_id=? AND ${imOwner('i')} AND state IN ('pending','claimed')
    AND receipts_json='[]' AND reply_json IS NOT NULL`
  const ids = db.prepare(`SELECT id FROM event_inbox i WHERE ${filter}`).pluck().all(turnId) as string[]
  if (ids.length) checked(db, ids, `UPDATE event_inbox AS i SET reply_json=? WHERE ${filter}`,
    reply === null ? null : JSON.stringify(reply), turnId)
}

export function clearPendingReplyInTx(db: Db, turnId: string) {
  replacePendingReplyInTx(db, turnId, null)
}

export function rejectInTx(db: Db, turnId: string, now: number) {
  const owner = pendingOwner(db, turnId)
  if (owner) updateBatch(db, owner, `state='failed',finished_at=?,retry_at=0,
    last_error=CASE WHEN batch_owner=1 THEN '通道已停用或收件人未获授权' END`, now)
}

export function requeueClaimedInTx(db: Db, except: string | null = null, allSources = false) {
  const scope = allSources ? '1' : isHumanIm('i')
  const rows = db.prepare<[string | null], ImRow>(`SELECT ${imColumns} FROM event_inbox i
    WHERE state='claimed' AND (batch_owner=1 OR batch_id IS NULL) AND id IS NOT ? AND ${scope} ORDER BY seq`).all(except)
  for (const row of rows) {
    if (row.batchId) updateBatch(db, row, "state='pending',claimed_at=NULL")
    else checked(db, [row.id], "UPDATE event_inbox SET state='pending',claimed_at=NULL WHERE id=?", row.id)
  }
}

export type ImBatch = { owner: ImRow; ids: string[]; text: string; deadline: number; media: boolean; blocked: boolean }
type TextPayload = { text: string; media: unknown[]; secretBlocked?: boolean }
type Window = { debounce: number; max: number; inspect: (raw: string) => TextPayload }

export function openImInbox(db: Db, { debounce, max, inspect }: Window) {
  const first = (unbound: boolean) => db.prepare<[], ImRow>(`SELECT ${imColumns} FROM event_inbox i
    WHERE topic=${MAIN_TOPIC_ID} AND ${isHumanIm('i')} AND (batch_id IS NULL OR batch_owner=1)
      AND ${unbound ? "turn_id IS NULL AND state IN ('pending','claimed')" : "state='pending'"} ORDER BY seq LIMIT 1`)
  const next = first(false)
  const unbound = first(true)
  const neighbors = db.prepare<[number], ImRow>(`SELECT ${imColumns} FROM event_inbox WHERE seq>? ORDER BY seq`)

  function select(owner: ImRow): ImBatch {
    const payload = inspect(owner.payload)
    const batch: ImBatch = {
      owner, ids: [owner.id], text: payload.text.trim(), deadline: 0,
      media: Boolean(payload.media.length), blocked: Boolean(payload.secretBlocked),
    }
    if (owner.batchId) {
      batch.ids = memberIds(db, owner.batchId)
      if (!owner.turnId && batch.ids.length > 1) {
        const parts = db.prepare('SELECT payload_json FROM event_inbox WHERE batch_id=? ORDER BY seq')
          .pluck().all(owner.batchId) as string[]
        const messages = parts.map(inspect)
        batch.blocked = messages.some(p => p.secretBlocked)
        batch.text = messages.map(p => p.text.trim()).join('\n')
      }
      return batch
    }
    if (owner.turnId || batch.media || batch.blocked || !batch.text || !debounce ||
        db.prepare("SELECT 1 FROM turn_clarifications WHERE topic=? AND status='pending'").get(owner.topic)) return batch
    const limit = owner.createdAt + max
    batch.deadline = Math.min(limit, owner.createdAt + debounce)
    for (const row of neighbors.iterate(owner.arrival)) {
      if (row.channel !== owner.channel || row.sourceClass !== owner.sourceClass || row.senderId !== owner.senderId ||
          row.chatId !== owner.chatId || row.topic !== owner.topic || row.state !== 'pending' ||
          row.turnId || row.batchId || row.createdAt >= batch.deadline || row.availableAt > row.createdAt) {
        batch.deadline = 0
        break
      }
      const part = inspect(row.payload)
      const combined = batch.text + '\n' + part.text.trim()
      if (part.secretBlocked || part.media.length || !part.text.trim() || !Ask.shape.question.safeParse(combined).success) {
        batch.deadline = 0
        break
      }
      batch.ids.push(row.id)
      batch.text = combined
      batch.deadline = Math.min(limit, row.createdAt + debounce)
    }
    return batch
  }

  function sealInTx(batch: ImBatch) {
    if (batch.owner.batchId) return batch.owner
    const { id } = batch.owner
    checked(db, batch.ids, `UPDATE event_inbox SET batch_id=?,batch_owner=(id=?)
      WHERE id IN (SELECT value FROM json_each(?)) AND state='pending' AND batch_id IS NULL`,
      id, id, JSON.stringify(batch.ids))
    return { ...batch.owner, batchId: id }
  }

  function claimInTx(batch: ImBatch, now: number) {
    const owner = sealInTx(batch)
    updateBatch(db, owner, "state='claimed',claimed_at=?", now)
    return { ...batch, owner: { ...owner, state: 'claimed' as const } }
  }

  function bind(batch: ImBatch, turnId: string) {
    db.transaction(() => {
      const owner = sealInTx(batch)
      updateBatch(db, owner, 'turn_id=?,turn_generation=0', turnId)
    }).immediate()
  }

  // An object identity is the local claim token. A retired sender cannot confirm a new claim.
  let active: ImRow | undefined
  function current(row: ImRow) {
    if (active !== row || !db.open) return
    return db.prepare<[string, string | null], ImRow>(`SELECT ${imColumns} FROM event_inbox i
      WHERE id=? AND batch_id=? AND state='claimed' AND ${imOwner('i')}`).get(row.id, row.batchId)
  }
  function confirm(row: ImRow, receipts: string) {
    if (active !== row || !db.open || !db.prepare(`UPDATE event_inbox SET receipts_json=?
      WHERE id=? AND batch_id=? AND batch_owner=1 AND state='claimed'`).run(receipts, row.id, row.batchId).changes)
      throw Error('回执未能提交')
  }
  function savePayload(row: ImRow, payload: unknown) {
    if (!current(row)) throw Error('领取已失效')
    db.transaction(() => checked(db, [row.id], `UPDATE event_inbox SET payload_json=?
      WHERE id=? AND batch_id=? AND batch_owner=1 AND state='claimed'`,
      JSON.stringify(payload), row.id, row.batchId)).immediate()
  }
  const finish = db.transaction((row: ImRow, now: number, failure?: { message: string; retryAt: number } | 'release') => {
    const owner = current(row)
    if (!owner) return
    if (failure === 'release') updateBatch(db, owner, "state='pending',claimed_at=NULL")
    else if (!failure) updateBatch(db, owner, "state='done',finished_at=?,retry_at=0,last_error=NULL,reply_json=NULL", now)
    else updateBatch(db, owner, `state=?,attempts=attempts+batch_owner,retry_at=?*batch_owner,
      last_error=CASE WHEN batch_owner=1 THEN ? END,claimed_at=NULL,finished_at=?,
      reply_json=CASE WHEN ? THEN reply_json END`, failure.retryAt ? 'pending' : 'failed',
      failure.retryAt, failure.message, failure.retryAt ? null : now, failure.retryAt)
  })
  return {
    next: () => next.get(), unbound: () => unbound.get(), select, claimInTx, bind,
    current, confirm, savePayload, finish: finish.immediate,
    activate(row?: ImRow) { active = row },
    get active() { return active },
  }
}

type TimerSource = 'delegation' | 'timer'
export type SchedulePointer = {
  delegation: string; nextRun: number; revision: number; scheduleVersion: number; plan: string
}
export type TimerPointer = { timerId: string; topic: number; fireAt: number }

export const scheduleKey = (p: Omit<SchedulePointer, 'plan'>) =>
  `sched:${p.delegation}:${p.nextRun}:${p.revision}:${p.scheduleVersion}`
export const timerKey = (p: TimerPointer) => `timer:${p.timerId}:${p.fireAt}`

function emitPointer(db: Db, source: TimerSource, topic: number, externalId: string, key: string,
  payload: TimerPointer | SchedulePointer, due: number, at: number) {
  const find = db.prepare<[string, string, number, string], { id: string; state: string }>(
    `SELECT id,state FROM event_inbox WHERE dedupe_key=? AND source=? AND topic=? AND external_id=? AND source_class='timer'`)
  const existing = find.get(key, source, topic, externalId)
  if (existing) {
    // Resuming a paused one-shot schedule can restore the exact same unclaimed slot.
    if (existing.state === 'cancelled' && source === 'delegation') {
      if (!db.prepare(`UPDATE event_inbox SET state='pending',finished_at=NULL
        WHERE id=? AND state='cancelled'`).run(existing.id).changes) throw Error('到期指针恢复失败')
    } else if (existing.state !== 'pending') throw Error('到期指针已消费')
    return existing.id
  }
  const id = randomUUID()
  const inserted = db.prepare(`INSERT INTO event_inbox(id,topic,source,source_class,external_id,dedupe_key,
    payload_json,state,available_at,created_at) VALUES(?,?,?,'timer',?,?,?,'pending',?,?)
    ON CONFLICT(dedupe_key) DO NOTHING`).run(id, topic, source, externalId, key, JSON.stringify(payload), due, at)
  if (inserted.changes === 1) return id
  const saved = find.get(key, source, topic, externalId)
  if (!saved) throw Error('到期指针未能入箱')
  return saved.id
}

export function emitSchedulePointerInTx(db: Db, { at, ...slot }: SchedulePointer & { at: number }) {
  return emitPointer(db, 'delegation', MAIN_TOPIC_ID, slot.delegation, scheduleKey(slot), slot, slot.nextRun, at)
}

export function emitTimerPointerInTx(db: Db, { at, ...timer }: TimerPointer & { at: number }) {
  return emitPointer(db, 'timer', timer.topic, timer.timerId, timerKey(timer), timer, timer.fireAt, at)
}

export function settleTimerPointerInTx(db: Db, id: string, state: 'done' | 'cancelled', now: number) {
  if (db.prepare(`UPDATE event_inbox SET state=?,finished_at=? WHERE id=? AND state='pending'
    AND source IN ('delegation','timer') AND source_class='timer'`).run(state, now, id).changes !== 1)
    throw Error('到期指针未结算')
}

export function cancelTimerPointersInTx(db: Db, source: TimerSource, externalId: string, now: number) {
  const where = "source=? AND external_id=? AND source_class='timer' AND state='pending'"
  db.prepare(`UPDATE event_inbox SET state='cancelled',finished_at=? WHERE ${where}`).run(now, source, externalId)
  if (db.prepare(`SELECT 1 FROM event_inbox WHERE ${where}`).get(source, externalId)) throw Error('到期指针取消失败')
}
