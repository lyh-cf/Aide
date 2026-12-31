import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { ArtifactRef, MAIN_TOPIC_ID, NotificationPreferences } from '@aide/contracts'
import { computeDeliverAt, nextAllowedDeliveryAt } from './schedule.js'

export { computeDeliverAt, nextAllowedDeliveryAt }
export * from './quiet-gate.js'
type Db = Database.Database
type Preferences = typeof NotificationPreferences._output
const channels = ['telegram', 'feishu'] as const
type Channel = typeof channels[number]
type Surface = Channel | 'web'
type Owner = {
  delegation?: string | null; timerId?: string | null; topic?: number; kind: string
  significance?: number | null; memoryDisabled?: boolean; plainText?: boolean
}
type Message = Owner & {
  title?: string; dedupeKey: string; body: string; plainText?: boolean; action?: string | null; digestGroup?: string | null
  onTime?: boolean; artifacts?: readonly ArtifactRef[]; important?: boolean
}

export function preferencesFor(db: Db) {
  return NotificationPreferences.parse(db.prepare(
    'SELECT timezone,dndStart,dndEnd,digestMinutes,quietThreshold FROM notification_preferences WHERE id=1').get())
}

export function maskedPreview(kind: string) {
  const title = kind === 'timer' ? '无痕跟进' : kind === 'task' ? '无痕委托' : '无痕后台任务'
  return { title, body: title + '有新进展，点击查看', artifacts: [], significance: undefined }
}

function insert(db: Db, surface: Surface, recipient: string, input: Message, at: number, prefs: Preferences) {
  const topic = input.topic ?? MAIN_TOPIC_ID
  if (surface !== 'web' && (topic !== MAIN_TOPIC_ID || input.memoryDisabled)) return null
  if (surface === 'web' && input.kind === 'im_reply') throw Error('前台回信不能投递到站内')
  if ((input.delegation && input.timerId) || (input.kind === 'timer' && !input.timerId) ||
    (input.kind === 'task' && !input.delegation)) throw Error('通知归属不正确')
  const id = randomUUID()
  const preview = input.memoryDisabled ? maskedPreview(input.kind) : input
  const saved = db.prepare(`INSERT INTO outbox(id,delivery_id,surface,recipient_id,topic,delegation_id,timer_id,
    kind,title,text,plain_text,artifacts_json,action,digest_group,on_time,significance,deliver_at,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(delivery_id,surface,recipient_id) DO NOTHING`)
    .run(id, input.dedupeKey, surface, recipient, topic, input.delegation ?? null, input.timerId ?? null, input.kind,
      preview.title ?? '', preview.body, Number(!!input.plainText), JSON.stringify(preview.artifacts ?? []), input.action ?? null,
      input.memoryDisabled ? null : input.digestGroup ?? null, Number(!!input.onTime), preview.significance ?? null,
      computeDeliverAt(at, surface, !!input.onTime, prefs), at, at)
  if (!saved.changes && !db.prepare('SELECT 1 FROM outbox WHERE delivery_id=? AND surface=? AND recipient_id=?')
    .get(input.dedupeKey, surface, recipient)) throw Error('通知未入队')
  return saved.changes ? id : null
}

export function enqueueWeb(db: Db, input: Message, at = Date.now()) {
  if (input.important === false) return null
  return insert(db, 'web', 'web', input, at, preferencesFor(db))
}

export function enqueueDirectedInTx(db: Db, channel: Channel, recipientId: string, input: Message, now: number) {
  if (!db.inTransaction) throw Error('定向投递必须与结算同事务')
  return insert(db, channel, recipientId, input, now, preferencesFor(db))
}

export function cancelByDeliveryPrefix(db: Db, prefix: string, now: number) {
  if (!prefix) throw Error('缺少投递标识')
  return db.prepare(`UPDATE outbox SET state='cancelled',claim_token=NULL,updated_at=?
    WHERE substr(delivery_id,1,length(?))=? AND state IN ('pending','retry','sending')`).run(now, prefix, prefix).changes
}

export function cancelPendingByDelivery(db: Db, delivery: string, now: number) {
  return db.prepare(`UPDATE outbox SET state='cancelled',claim_token=NULL,updated_at=?
    WHERE delivery_id=? AND state IN ('pending','retry','sending')`).run(now, delivery).changes
}

export function cancelUnsentPromptInTx(db: Db, delivery: string, now: number) {
  const rows = db.prepare<[number, string], { receipts_json: string }>(
    `UPDATE outbox SET state='cancelled',claim_token=NULL,updated_at=?
     WHERE delivery_id=? AND state IN ('pending','retry','sending') RETURNING receipts_json`,
  ).all(now, delivery)
  return { cancelled: rows.length, unsent: rows.some(r => r.receipts_json === '[]') }
}

export function reschedulePending(db: Db, web: boolean, prefs: Preferences, now: number) {
  const rows = db.prepare<[], { id: string; surface: Surface; created_at: number; deliver_at: number }>(
    `SELECT id,surface,created_at,deliver_at FROM outbox WHERE ${web ? "surface='web'" : "surface IN ('telegram','feishu')"}
      AND state='pending' AND attempts=0 AND on_time=0`).all()
  const update = db.prepare("UPDATE outbox SET deliver_at=?,updated_at=? WHERE id=? AND state='pending'")
  for (const row of rows) {
    const due = computeDeliverAt(row.created_at, row.surface, false, prefs)
    if (due !== row.deliver_at && !update.run(due, now, row.id).changes) throw Error('投递时间调整失败')
  }
}
const reschedule = reschedulePending

type Queued = {
  id: string; delegation: string | null; timerId: string | null; topic: number
  kind: string; title: string; body: string; digestGroup: string | null; action: string | null; on_time: number
}

export function dispatchWeb(db: Db, now: number, immediate = false) {
  return db.transaction(() => {
    const prefs = preferencesFor(db)
    reschedule(db, true, prefs, now)
    const rows = db.prepare<[number, number, number], Queued>(
      `SELECT id,delegation_id AS delegation,timer_id AS timerId,topic,kind,title,text AS body,digest_group AS digestGroup,action,on_time
       FROM outbox WHERE surface='web' AND state IN ('pending','retry')
       AND (? OR (deliver_at<=? AND (on_time=1 OR ?))) ORDER BY created_at,rowid`,
    ).all(Number(immediate), now, Number(nextAllowedDeliveryAt(now, prefs) <= now))
    const groups = new Map<string, Queued[]>()
    for (const row of rows) {
      const owner = row.delegation ? 'd:' + row.delegation : row.timerId ? 't:' + row.timerId : 'solo:' + row.id
      const key = row.action != null || row.on_time || (!immediate && !prefs.digestMinutes)
        ? row.id : JSON.stringify([row.topic, owner, immediate ? null : row.digestGroup])
      const group = groups.get(key) ?? []
      group.push(row)
      groups.set(key, group)
    }
    let delivered = 0
    for (const [group, items] of groups) {
      const first = items[0]!
      const ids = items.map(item => item.id)
      const dedupeKey = immediate ? 'summary:' + ids.sort().join(',') : 'inbox:' + group + ':' + ids.join(',')
      const single = items.length === 1
      const title = single ? first.title : items.length + (immediate ? ' 条待发送通知摘要' : ' 条更新摘要')
      const body = single ? first.body : items.map(item => `${item.title}：${item.body}`).join('\n')
      const inserted = db.prepare(
        `INSERT INTO inbox_notifications(id,delegation,timer_id,topic,kind,title,body,dedupeKey,created,action)
         VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(dedupeKey) DO NOTHING`,
      ).run(randomUUID(), first.delegation, first.timerId, first.topic,
        single ? first.kind : immediate ? 'summary' : 'digest', title, body, dedupeKey, now, single ? first.action : null)
      if (inserted.changes === 1) delivered++
      else if (!db.prepare('SELECT 1 FROM inbox_notifications WHERE dedupeKey=?').get(dedupeKey))
        throw Error('站内通知未送达')
      const marked = db.prepare(`UPDATE outbox SET state='sent',sent_at=?,updated_at=?
        WHERE surface='web' AND state IN ('pending','retry') AND id IN (SELECT value FROM json_each(?))`).run(now, now, JSON.stringify(ids))
      if (marked.changes !== ids.length) throw Error('通知投递状态未完整提交')
    }
    return delivered
  }).immediate()
}

export function verifyOutboxInBackup(db: Db) {
  if (db.prepare(`SELECT 1 FROM outbox WHERE state='sending' OR claim_token IS NOT NULL
    OR plain_text NOT IN (0,1) OR (kind='im_reply' AND surface='web')
    OR NOT json_valid(artifacts_json) OR json_type(artifacts_json)!='array'
    OR NOT json_valid(receipts_json) OR json_type(receipts_json)!='array'
    OR (state='sent' AND (sent_at IS NULL OR (surface!='web' AND json_array_length(receipts_json)=0)))`).get())
    throw Error('备份投递状态或回执不完整')
  for (const [table, owner] of [['outbox','delegation_id'], ['inbox_notifications','delegation']]) {
    if (db.prepare(`SELECT 1 FROM ${table} n WHERE
      NOT EXISTS(SELECT 1 FROM chat_topics WHERE id=n.topic)
      OR (n.${owner} IS NOT NULL AND n.timer_id IS NOT NULL)
      OR (n.kind IN ('task','tracking-impact') AND n.${owner} IS NULL)
      OR (n.kind='timer' AND n.timer_id IS NULL)
      OR (n.kind IN ('im_reply','sandbox','system','deferred') AND (n.${owner} IS NOT NULL OR n.timer_id IS NOT NULL))
      OR (n.timer_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM timers WHERE id=n.timer_id AND topic=n.topic))
      OR (n.${owner} IS NOT NULL AND NOT EXISTS(SELECT 1 FROM delegations WHERE id=n.${owner}))`).get())
      throw Error('备份通知归属或话题不一致')
  }
}

export type DeliveryProgress = { receiptsJson: string; confirm: (keys: string) => void; beforePart?: () => void }
type Claim = {
  id: string; channel: Channel; recipientId: string; token: string; deliveryId: string
  kind: string; plainText: number
  text: string; artifactsJson: string; receiptsJson: string; attempts: number
}
type Settlement = {
  mode: 'finish'; row: Claim; state: 'sent' | 'retry' | 'failed'; attempts: number
  error: string | null; deliverAt: number | null; at: number
}
type LocalWrite = Settlement | { mode: 'confirm'; row: Claim; keys: string }
const owners = new WeakMap<Db, symbol>()
const localWrites = new WeakMap<Db, Map<string, LocalWrite>>()
const lanesPerChannel = 4

export function openImDispatcher(db: Db, options: {
  clock: () => number
  closed: () => boolean
  recipients: (channel: Channel) => readonly string[] | undefined
  failure: (error: unknown) => { message: string; retryable: boolean }
  deliver: (channel: Channel, recipientId: string, reply: {
    text: string; plainText?: boolean; artifacts: ArtifactRef[]; proactive: boolean; progress: DeliveryProgress
  }) => Promise<void>
  onError: (channel: Channel, message: string) => void
}) {
  const { clock, recipients } = options
  const owner = Symbol()
  if (!owners.has(db)) owners.set(db, owner)
  const owns = () => db.open && owners.get(db) === owner
  const active = { telegram: new Map<string, Claim>(), feishu: new Map<string, Claim>() }
  const workers = new Set<Promise<void>>()
  const unsettled = localWrites.get(db) ?? new Map<string, LocalWrite>()
  localWrites.set(db, unsettled)

  function enqueueInTx(id: string, text: string, artifacts: ArtifactRef[], onTime: boolean, meta: Owner = { kind: 'system' }) {
    if (!db.inTransaction) return false
    try {
      const now = clock()
      const prefs = preferencesFor(db)
      db.transaction(() => {
        for (const channel of channels) for (const recipient of recipients(channel) ?? [])
          insert(db, channel, recipient, { ...meta, dedupeKey: id, body: text, artifacts, onTime }, now, prefs)
      })()
      return true
    } catch {
      return false
    }
  }

  const claim = db.prepare(`UPDATE outbox SET state='sending',claim_token=@token,updated_at=@at
    WHERE id=(SELECT o.id FROM outbox o
      WHERE o.surface=@channel AND o.state IN ('pending','retry')
        AND (o.deliver_at<=@at OR (o.kind='im_reply' AND o.state='pending' AND o.attempts=0))
        AND (o.on_time=1 OR @regular)
        AND o.recipient_id NOT IN (SELECT value FROM json_each(@busy))
        AND NOT EXISTS (
          SELECT 1 FROM outbox p WHERE p.surface=o.surface AND p.recipient_id=o.recipient_id
            AND p.state IN ('pending','retry','sending')
            AND (p.state='sending' OR (p.rowid<o.rowid AND (@regular OR p.on_time=1)))
        )
      ORDER BY o.deliver_at,o.rowid LIMIT 1)
    RETURNING id,delivery_id AS deliveryId,surface AS channel,recipient_id AS recipientId,kind,plain_text AS plainText,text,
      artifacts_json AS artifactsJson,attempts,receipts_json AS receiptsJson,claim_token AS token`)
  const fence = " WHERE id=? AND state='sending' AND claim_token=?"
  const sending = db.prepare('SELECT 1 FROM outbox' + fence)
  const confirm = db.prepare('UPDATE outbox SET receipts_json=?,updated_at=?' + fence)
  const release = db.prepare("UPDATE outbox SET state='retry',claim_token=NULL,deliver_at=?,updated_at=?" + fence)
  const finish = db.prepare(`UPDATE outbox SET state=?,attempts=?,last_error=?,deliver_at=COALESCE(?,deliver_at),
    updated_at=?,sent_at=?,claim_token=NULL` + fence + " AND (?!='sent' OR json_array_length(receipts_json)>0)")
  const held = (row: Claim) => owns() && !!sending.get(row.id, row.token)

  // Never translate local I/O failures into remote retries. The sending row
  // blocks its recipient until the exact outstanding write commits or is fenced.
  function commit(write: LocalWrite, delivered: Set<string>, replay = false) {
    const { row } = write
    if (!owns()) return false
    try {
      if (!held(row)) {
        unsettled.delete(row.token)
        return false
      }
      if (write.mode === 'confirm') {
        const at = clock()
        db.transaction(() => {
          if (!confirm.run(write.keys, at, row.id, row.token).changes) throw Error('分段回执未提交')
          if (replay && !release.run(at, at, row.id, row.token).changes) throw Error('领取未释放')
        }).immediate()
        row.receiptsJson = write.keys
      } else {
        const { state, attempts, error, deliverAt, at } = write
        if (!finish.run(state, attempts, error, deliverAt, at, state === 'sent' ? at : null,
          row.id, row.token, state).changes) throw Error('结算未提交')
        if (state === 'sent') delivered.add(row.deliveryId)
      }
      unsettled.delete(row.token)
      return true
    } catch {
      unsettled.set(row.token, write)
      options.onError(row.channel, '投递状态写入失败，将在下次唤醒时重试')
      return false
    }
  }

  function take(channel: Channel, at: number) {
    const lanes = active[channel]
    if (!owns() || options.closed() || lanes.size >= lanesPerChannel || !recipients(channel)) return
    const row = claim.get({
      token: randomUUID(), channel, at, regular: Number(nextAllowedDeliveryAt(at, preferencesFor(db)) <= at),
      busy: JSON.stringify([...lanes.keys()]),
    }) as Claim | undefined
    if (row) lanes.set(row.recipientId, row)
    return row
  }

  async function send(row: Claim, at: number, delivered: Set<string>) {
    const { channel, recipientId, token } = row
    const current = () => active[channel].get(recipientId) === row && held(row)
    const beforePart = () => {
      if (!current() || unsettled.has(token) || !recipients(channel)?.includes(recipientId))
        throw Error('收件人或投递领取已失效')
      // A deadline can pass between the periodic sweep and this request.
      const prefix = 'defer_prompt:'
      if (row.deliveryId.startsWith(prefix)) {
        const now = Math.max(at, clock())
        if (!db.prepare(`SELECT 1 FROM deferred_calls WHERE id=? AND status='pending'
          AND (expires_at IS NULL OR expires_at>?)`).get(row.deliveryId.slice(prefix.length), now)) {
          cancelPendingByDelivery(db, row.deliveryId, now)
          throw Error('确认已过期')
        }
      }
    }
    if (!current()) return
    const target = { mode: 'finish' as const, row, attempts: row.attempts }
    if (!recipients(channel)?.includes(recipientId)) {
      commit({ ...target, state: 'failed', error: '收件人已解除配对', at, deliverAt: at }, delivered)
      return
    }
    try {
      beforePart()
      await options.deliver(channel, recipientId, {
        text: row.text, plainText: Boolean(row.plainText),
        artifacts: ArtifactRef.array().parse(JSON.parse(row.artifactsJson)),
        proactive: row.kind !== 'im_reply',
        progress: { receiptsJson: row.receiptsJson, beforePart, confirm: keys => {
          if (!owns() || unsettled.has(token) || !commit({ mode: 'confirm', row, keys }, delivered))
            throw Error('投递回执未提交')
        } },
      })
      if (row.receiptsJson === '[]') throw Error('没有收到投递回执')
    } catch (error) {
      if (!owns() || unsettled.has(token) || !current()) return
      const paired = recipients(channel)
      if (paired && !paired.includes(recipientId)) {
        revoke(channel, paired)
        return
      }
      const { retryable, message } = options.failure(error)
      const attempts = row.attempts + 1
      const retry = retryable && attempts < 6
      const now = Math.max(at, clock())
      const delay = retry ? Math.min(30_000 * 2 ** (attempts - 1), 300_000) : 0
      options.onError(channel, message)
      commit({ ...target, state: retry ? 'retry' : 'failed', attempts, error: message, deliverAt: now + delay, at: now }, delivered)
      return
    }
    if (!unsettled.has(token)) commit({ ...target, state: 'sent', error: null, deliverAt: null, at: clock() }, delivered)
  }
  async function drain(first: Claim, at: number, delivered: Set<string>) {
    const lanes = active[first.channel]
    let row: Claim | undefined = first
    while (row) {
      try {
        await send(row, at, delivered)
      } finally {
        if (lanes.get(row.recipientId) === row) lanes.delete(row.recipientId)
      }
      at = Math.max(at, clock())
      row = take(first.channel, at)
    }
  }

  async function flushIm(at = clock()): Promise<number> {
    if (!owns() || options.closed()) return 0
    at = Math.max(at, clock())
    const delivered = new Set<string>()
    for (const result of unsettled.values()) commit(result, delivered, true)
    db.transaction(() => reschedule(db, false, preferencesFor(db), at)).immediate()
    const started: Promise<void>[] = []
    for (const channel of channels) {
      for (;;) {
        const row = take(channel, at)
        if (!row) break
        const job = Promise.resolve().then(() => drain(row, at, delivered)).finally(() => workers.delete(job))
        workers.add(job)
        started.push(job)
      }
    }
    // A new wake never joins an unrelated send already in progress.
    await Promise.all(started)
    return delivered.size
  }

  function recover() {
    if (!owns()) return
    const live = new Set([...unsettled.keys(), ...channels.flatMap(c => [...active[c].values()].map(r => r.token))])
    const now = clock()
    db.transaction(() => {
      const rows = db.prepare<[], { id: string; claim_token: string }>(
        "SELECT id,claim_token FROM outbox WHERE surface!='web' AND state='sending'").all()
      for (const row of rows) if (!live.has(row.claim_token)) {
        if (row.claim_token == null)
          db.prepare(`UPDATE outbox SET state='retry',deliver_at=?,updated_at=?
            WHERE id=? AND state='sending' AND claim_token IS NULL`).run(now, now, row.id)
        else release.run(now, now, row.id, row.claim_token)
      }
    }).immediate()
  }

  function interrupt() {
    if (!owns()) return
    const at = clock()
    for (const write of unsettled.values()) commit(write, new Set(), true)
    for (const channel of channels) {
      for (const row of active[channel].values()) if (!unsettled.has(row.token)) release.run(at, at, row.id, row.token)
      active[channel].clear()
    }
    owners.delete(db)
  }

  function revoke(channel: Channel, keep: readonly string[] = []) {
    if (!owns()) return
    const target = ` WHERE surface=? AND state IN ('pending','retry','sending')
      AND recipient_id NOT IN (SELECT value FROM json_each(?))`
    const allowed = JSON.stringify(keep)
    db.transaction(() => {
      db.prepare(`UPDATE outbox SET state='failed',last_error='已解除配对',claim_token=NULL,updated_at=?` + target)
        .run(clock(), channel, allowed)
      if (db.prepare('SELECT 1 FROM outbox' + target).get(channel, allowed)) throw Error('投递撤销未提交')
    }).immediate()
    for (const [key, { row }] of unsettled)
      if (row.channel === channel && !keep.includes(row.recipientId)) unsettled.delete(key)
    for (const id of active[channel].keys()) if (!keep.includes(id)) active[channel].delete(id)
  }

  function takeover() {
    if (!db.open || options.closed()) return
    owners.set(db, owner)
    recover()
  }

  async function broadcast(id: string, text: string, artifacts: ArtifactRef[], onTime: boolean) {
    db.transaction(() => {
      if (!enqueueInTx(id, text, artifacts, onTime)) throw Error('通道消息入队失败')
    }).immediate()
    await flushIm()
  }

  async function waitForIdle() {
    while (workers.size) await Promise.allSettled(workers)
  }

  return { enqueueInTx, broadcast, flushIm, recover, interrupt, revoke, waitForIdle, takeover, owns }
}
