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
type Channel = 'telegram' | 'feishu'
type Target = { channel: Channel; recipientId: string }
type Claim = Target & {
  id: string; deliveryId: string | null; text: string; artifactsJson: string; attempts: number; receiptsJson: string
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
  let activeId: string | null = null
  let flushing: Promise<number> | null = null

  function targets(): Target[] {
    return (['telegram', 'feishu'] as const).flatMap(channel =>
      (pairing.recipients(channel) ?? []).map(recipientId => ({ channel, recipientId })))
  }

  const insert = db.prepare(`INSERT INTO channel_outbox(
      id,deliveryId,channel,recipientId,text,artifactsJson,state,onTime,deliverAt,createdAt,updatedAt
    ) VALUES(?,?,?,?,?,?,'pending',?,?,?,?) ON CONFLICT(deliveryId,channel,recipientId) DO NOTHING`)
  function enqueue(items: z.infer<typeof DeferredDelivery>[], recipients: Target[], now: number) {
    for (const item of items) {
      const artifacts = JSON.stringify(item.artifacts)
      for (const { channel, recipientId } of recipients)
        insert.run(randomUUID(), item.id, channel, recipientId, item.text, artifacts, Number(item.onTime), item.deliverAt, now, now)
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

  const claim = db.prepare(`UPDATE channel_outbox SET state='sending',updatedAt=@at
    WHERE id=(SELECT id FROM channel_outbox WHERE state IN ('pending','retry') AND deliverAt<=@at
      AND (onTime=1 OR @regular)
      AND ((channel='telegram' AND @telegram) OR (channel='feishu' AND @feishu))
      ORDER BY deliverAt,rowid LIMIT 1)
    RETURNING id,deliveryId,channel,recipientId,text,artifactsJson,attempts,receiptsJson`)
  const confirm = db.prepare("UPDATE channel_outbox SET receiptsJson=?,updatedAt=? WHERE id=? AND state='sending'")
  const sent = db.prepare(`UPDATE channel_outbox SET state='sent',lastError=NULL,updatedAt=?
    WHERE id=? AND state='sending' AND json_array_length(receiptsJson)>0`)
  const failed = db.prepare(`UPDATE channel_outbox SET state=?,attempts=?,lastError=?,deliverAt=?,updatedAt=?
    WHERE id=? AND state='sending'`)

  async function flush(at: number) {
    const delivered = new Set<string>()
    while (db.open && !options.closed()) {
      at = Math.max(at, clock())
      if (awaitingPairing && targets().length) awaitingPairing = migrate.immediate()
      const row = claim.get({
        at, regular: Number(allowedAt(at) <= at),
        telegram: Number(!!pairing.recipients('telegram')), feishu: Number(!!pairing.recipients('feishu')),
      }) as Claim | undefined
      if (!row) break
      activeId = row.id
      try {
        if (!pairing.recipients(row.channel)?.includes(row.recipientId)) {
          failed.run('failed', row.attempts, '收件人已解除配对', at, at, row.id)
          continue
        }
        await options.deliver(row.channel, row.recipientId, {
          text: row.text, artifacts: ArtifactRef.array().parse(JSON.parse(row.artifactsJson)), proactive: true,
          progress: { receiptsJson: row.receiptsJson, confirm: keys => {
            if (db.open && activeId === row.id) confirm.run(keys, clock(), row.id)
          } },
        })
        if (!db.open || activeId !== row.id) break
        if (!sent.run(clock(), row.id).changes) throw Error('没有收到投递回执')
        delivered.add(row.deliveryId ?? row.id)
      } catch (error) {
        if (!db.open || activeId !== row.id) break
        const { retryable, message } = channelFailure(error)
        const attempts = row.attempts + 1
        const retry = retryable && attempts < 6
        const now = Math.max(at, clock())
        const delay = retry ? Math.min(30_000 * 2 ** (attempts - 1), 300_000) : 0
        failed.run(retry ? 'retry' : 'failed', attempts, message, now + delay, now, row.id)
        options.onError(row.channel, message)
      } finally {
        activeId = null
      }
    }
    return delivered.size
  }

  function flushDeferred(at = clock()): Promise<number> {
    if (!db.open || options.closed()) return Promise.resolve(0)
    const job = (flushing ?? Promise.resolve()).then(() => flush(at))
    flushing = job
    const clear = () => { if (flushing === job) flushing = null }
    void job.then(clear, clear)
    return job
  }

  function recover() {
    const now = clock()
    db.prepare(`UPDATE channel_outbox SET state='retry',deliverAt=?,updatedAt=?
      WHERE state='sending' AND id IS NOT ?`).run(now, now, activeId)
    awaitingPairing = migrate.immediate()
  }

  function interrupt() {
    // The local deadline is not a failed delivery. Fence late callbacks from this transport.
    if (!activeId || !db.open) return
    const at = clock()
    db.prepare("UPDATE channel_outbox SET state='retry',deliverAt=?,updatedAt=? WHERE id=? AND state='sending'")
      .run(at, at, activeId)
    activeId = null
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
    while (flushing) await flushing
  }

  return { enqueueInTx, broadcast, flushDeferred, recover, interrupt, revoke, waitForIdle }
}
