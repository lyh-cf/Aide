import type Database from 'better-sqlite3'
import { openImDispatcher } from '../outbox/index.js'
import type { NotificationService } from '../notifications/index.js'
import type { openPairing } from './pairing.js'
import { channelFailure } from './shared.js'

export function openOutbox(db: Database.Database, pairing: ReturnType<typeof openPairing>,
  options: Omit<Parameters<typeof openImDispatcher>[1], 'failure' | 'recipients'> & { notifications?: NotificationService }) {
  const engine = openImDispatcher(db, { ...options, recipients: pairing.recipients, failure: channelFailure })
  return { ...engine, flushDeferred: engine.flushIm }
}
