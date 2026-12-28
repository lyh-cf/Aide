import type Database from 'better-sqlite3'
import { z } from 'zod'
import { ArtifactRef } from '@aide/contracts'
import { openImDispatcher } from '../outbox/index.js'
import type { NotificationService } from '../notifications/index.js'
import type { openPairing } from './pairing.js'
import { channelFailure } from './shared.js'

const DeferredDelivery = z.object({
  id: z.string(), deliverAt: z.number(), text: z.string(), artifacts: z.array(ArtifactRef),
  onTime: z.boolean().default(false),
})

export function openOutbox(db: Database.Database, pairing: ReturnType<typeof openPairing>,
  options: Omit<Parameters<typeof openImDispatcher>[1], 'failure' | 'recipients'> & { notifications?: NotificationService }) {
  const engine = openImDispatcher(db, { ...options, recipients: pairing.recipients, failure: channelFailure })
  // Import the old cursor only once actual recipients are available.
  const migrate = db.transaction(() => {
    const raw = pairing.readCursor('outbox:deferred')
    if (!raw || !['telegram','feishu'].some(c => pairing.recipients(c as 'telegram' | 'feishu')?.length)) return
    let items: z.infer<typeof DeferredDelivery>[]
    try { items = DeferredDelivery.array().parse(JSON.parse(raw)) } catch { return }
    for (const item of items)
      if (!engine.enqueueInTx(item.id, item.text, item.artifacts, item.onTime)) throw Error('旧投递记录未提交')
    pairing.deleteCursor('outbox:deferred')
  })
  function recover() {
    if (engine.owns()) migrate.immediate()
    engine.recover()
  }
  async function flushDeferred(at = options.clock()) {
    if (engine.owns() && !options.closed() && pairing.readCursor('outbox:deferred')) migrate.immediate()
    return engine.flushIm(at)
  }
  return { ...engine, recover, flushDeferred }
}
