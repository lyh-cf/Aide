import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { ArtifactRef } from '@aide/contracts'
import { nextAllowedDeliveryAt, type NotificationService } from '../notifications/index.js'
import type { openPairing } from './pairing.js'
import { channelFailure, type DeliveryProgress } from './shared.js'

const DeferredDelivery = z.object({
  id: z.string(), deliverAt: z.number(), text: z.string(), artifacts: z.array(ArtifactRef),
  onTime: z.boolean().default(false),
})
const channels = ['telegram', 'feishu'] as const
// Reserve capacity on both networks even when every recipient on one of them stalls.
const lanesPerChannel = 4
type Channel = typeof channels[number]
type Target = { channel: Channel; recipientId: string }
type Claim = Target & {
  id: string; deliveryId: string | null; text: string; artifactsJson: string; attempts: number; receiptsJson: string
}
type Settlement = Pick<Claim, 'id' | 'channel' | 'deliveryId' | 'attempts'> & {
  state: 'sent' | 'retry' | 'failed'; error: string | null; deliverAt: number | null; at: number
}

export function openOutbox(db: Database.Database, pairing: ReturnType<typeof openPairing>, options: {
  clock: () => number
  closed: () => boolean
  notifications?: NotificationService
  deliver: (channel: Channel, recipientId: string, reply: {
    text: string; artifacts: ArtifactRef[]; proactive: true; progress: DeliveryProgress
  }) => Promise<void>
  onError: (channel: Channel, message: string) => void
}) {
  const { clock, notifications } = options
  const allowedAt = (at: number) => notifications ? nextAllowedDeliveryAt(at, notifications.preferences()) : at
  const active = { telegram: new Map<string, Claim>(), feishu: new Map<string, Claim>() }
  const workers = new Set<Promise<void>>()
  const unsettled = new Map<string, Settlement>()

  function targets(): Target[] {
    return channels.flatMap(channel =>
      (pairing.recipients(channel) ?? []).map(recipientId => ({ channel, recipientId })))
  }

  const insert = db.prepare(`INSERT INTO channel_outbox(
      id,deliveryId,channel,recipientId,text,artifactsJson,state,onTime,deliverAt,createdAt,updatedAt
    ) VALUES(?,?,?,?,?,?,'pending',?,?,?,?) ON CONFLICT(deliveryId,channel,recipientId) DO NOTHING`)
  const queued = db.prepare('SELECT 1 FROM channel_outbox WHERE deliveryId=? AND channel=? AND recipientId=?')
  function enqueue(items: z.infer<typeof DeferredDelivery>[], recipients: Target[], now: number) {
    for (const item of items) {
      const artifacts = JSON.stringify(item.artifacts)
      for (const { channel, recipientId } of recipients) {
        const saved = insert.run(randomUUID(), item.id, channel, recipientId, item.text, artifacts,
          Number(item.onTime), item.deliverAt, now, now)
        if (!saved.changes && !queued.get(item.id, channel, recipientId)) throw Error('收件人投递记录未提交')
      }
    }
  }

  // A turn ID or a health alert's dedupe key preserves per-recipient receipts across retries.
  // The caller owns the transaction and must abort settlement if any recipient cannot be queued.
  function enqueueInTx(id: string, text: string, artifacts: ArtifactRef[], onTime: boolean) {
    try {
      if (!db.inTransaction) return false
      const now = clock()
      const recipients = targets()
      if (!recipients.length) return true
      const deliverAt = onTime ? now : allowedAt(now)
      enqueue([{ id, text, artifacts, onTime, deliverAt }], recipients, now)
      return true
    } catch {
      return false
    }
  }

  const migrate = db.transaction(() => {
    const raw = pairing.readCursor('outbox:deferred')
    if (!raw) return false
    const recipients = targets()
    if (!recipients.length) return true
    let items: z.infer<typeof DeferredDelivery>[]
    try {
      items = DeferredDelivery.array().parse(JSON.parse(raw))
    } catch {
      return false
    }
    enqueue(items, recipients, clock())
    pairing.deleteCursor('outbox:deferred')
    return false
  })
  let awaitingPairing = migrate.immediate()

  // The same statement checks the lane and claims its head. Only a timed reminder
  // may pass an earlier regular message held back by quiet hours.
  const claim = db.prepare(`UPDATE channel_outbox SET state='sending',updatedAt=@at
    WHERE id=(SELECT o.id FROM channel_outbox o
      WHERE o.channel=@channel AND o.state IN ('pending','retry') AND o.deliverAt<=@at
        AND (o.onTime=1 OR @regular)
        AND o.recipientId NOT IN (SELECT value FROM json_each(@busy))
        AND NOT EXISTS (
          SELECT 1 FROM channel_outbox p
          WHERE p.channel=o.channel AND p.recipientId=o.recipientId
            AND p.state IN ('pending','retry','sending')
            AND (p.state='sending' OR (p.rowid<o.rowid AND (@regular OR p.onTime=1)))
        )
      ORDER BY o.deliverAt,o.rowid LIMIT 1)
    RETURNING id,deliveryId,channel,recipientId,text,artifactsJson,attempts,receiptsJson`)
  const confirm = db.prepare("UPDATE channel_outbox SET receiptsJson=?,updatedAt=? WHERE id=? AND state='sending'")
  const finish = db.prepare(`UPDATE channel_outbox SET state=@state,attempts=@attempts,lastError=@error,
    deliverAt=COALESCE(@deliverAt,deliverAt),updatedAt=@at WHERE id=@id AND state='sending'
    AND (@state!='sent' OR json_array_length(receiptsJson)>0)`)
  const sending = db.prepare("SELECT 1 FROM channel_outbox WHERE id=? AND state='sending'")
  // Only unattempted ordinary messages get a future deadline from DND.
  const reschedule = db.prepare(`UPDATE channel_outbox SET deliverAt=@allowed,updatedAt=@at
    WHERE state='pending' AND attempts=0 AND onTime=0 AND deliverAt>@at AND deliverAt<>@allowed`)

  // Keep the durable lane locked and replay only the local write on wake,
  // preserving the original retry deadline even if SQLite ignored the update.
  function settle(result: Settlement, delivered: Set<string>) {
    try {
      const { changes } = finish.run(result)
      if (changes || !sending.get(result.id)) {
        unsettled.delete(result.id)
        if (changes && result.state === 'sent') delivered.add(result.deliveryId ?? result.id)
        return
      }
    } catch {
      // A transient SQLite failure leaves the same sending claim outstanding.
    }
    unsettled.set(result.id, result)
    options.onError(result.channel, '投递状态写入失败，将在下次唤醒时重试')
  }

  function take(channel: Channel, at: number) {
    const lanes = active[channel]
    if (!db.open || options.closed() || lanes.size >= lanesPerChannel || !pairing.recipients(channel)) return
    const row = claim.get({
      channel, at, regular: Number(allowedAt(at) <= at), busy: JSON.stringify([...lanes.keys()]),
    }) as Claim | undefined
    if (row) lanes.set(row.recipientId, row)
    return row
  }

  async function send(row: Claim, at: number, delivered: Set<string>) {
    const { id, channel, deliveryId } = row
    const target = { id, channel, deliveryId, attempts: row.attempts }
    const current = () => db.open && active[row.channel].get(row.recipientId) === row
    if (!current()) return
    if (!pairing.recipients(row.channel)?.includes(row.recipientId)) {
      settle({ ...target, state: 'failed', error: '收件人已解除配对', at, deliverAt: at }, delivered)
      return
    }
    let receipts = row.receiptsJson
    try {
      await options.deliver(row.channel, row.recipientId, {
        text: row.text, artifacts: ArtifactRef.array().parse(JSON.parse(row.artifactsJson)), proactive: true,
        progress: { receiptsJson: receipts, confirm: keys => {
          if (!current()) return
          if (!confirm.run(keys, clock(), id).changes) throw Error('投递回执写入失败')
          receipts = keys
        } },
      })
      if (!current()) return
      if (receipts === '[]') throw Error('没有收到投递回执')
    } catch (error) {
      if (!current()) return
      const { retryable, message } = channelFailure(error)
      const attempts = row.attempts + 1
      const retry = retryable && attempts < 6
      const now = Math.max(at, clock())
      const delay = retry ? Math.min(30_000 * 2 ** (attempts - 1), 300_000) : 0
      options.onError(row.channel, message)
      settle({ ...target, state: retry ? 'retry' : 'failed', attempts, error: message, deliverAt: now + delay, at: now }, delivered)
      return
    }
    settle({ ...target, state: 'sent', error: null, deliverAt: null, at: clock() }, delivered)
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

  async function flushDeferred(at = clock()): Promise<number> {
    if (!db.open || options.closed()) return 0
    if (awaitingPairing && targets().length) awaitingPairing = migrate.immediate()
    at = Math.max(at, clock())
    const delivered = new Set<string>()
    for (const result of unsettled.values()) settle(result, delivered)
    reschedule.run({ at, allowed: allowedAt(at) })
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

  function activeIds() {
    return JSON.stringify(channels.flatMap(channel => [...active[channel].values()].map(row => row.id)))
  }

  function recover() {
    const now = clock()
    db.prepare(`UPDATE channel_outbox SET state='retry',deliverAt=?,updatedAt=?
      WHERE state='sending' AND id NOT IN (SELECT value FROM json_each(?))
        AND id NOT IN (SELECT value FROM json_each(?))`).run(now, now, activeIds(), JSON.stringify([...unsettled.keys()]))
    awaitingPairing = migrate.immediate()
  }

  function interrupt() {
    // Preserve confirmed parts and fence late callbacks without charging a retry.
    if (db.open) {
      const at = clock()
      db.prepare(`UPDATE channel_outbox SET state='retry',deliverAt=?,updatedAt=?
        WHERE state='sending' AND id IN (SELECT value FROM json_each(?))`).run(at, at, activeIds())
    }
    for (const channel of channels) active[channel].clear()
  }

  function revoke(channel: Channel) {
    db.prepare(`UPDATE channel_outbox SET state='failed',lastError='已解除配对',updatedAt=?
      WHERE channel=? AND state IN ('pending','retry')`).run(clock(), channel)
  }

  async function broadcast(id: string, text: string, artifacts: ArtifactRef[], onTime: boolean) {
    db.transaction(() => {
      if (!enqueueInTx(id, text, artifacts, onTime)) throw Error('通道消息入队失败')
    }).immediate()
    await flushDeferred()
  }

  async function waitForIdle() {
    while (workers.size) await Promise.allSettled(workers)
  }

  return { enqueueInTx, broadcast, flushDeferred, recover, interrupt, revoke, waitForIdle }
}
