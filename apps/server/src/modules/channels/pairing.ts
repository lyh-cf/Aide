import type Database from 'better-sqlite3'
import { createHash, randomInt, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { DEFAULT_TELEGRAM_API_BASE, DEFAULT_FEISHU_API_BASE } from '@aide/contracts'
import type { ChannelInboxPayload } from './shared.js'

const StoredTelegramSecret = z.object({
  enabled: z.boolean().default(false),
  botToken: z.string().default(''),
  apiBase: z.string().default(DEFAULT_TELEGRAM_API_BASE),
  allowedChatIds: z.array(z.string()).default([]),
  botUsername: z.string().nullable().default(null),
})

const StoredFeishuSecret = z.object({
  enabled: z.boolean().default(false),
  appId: z.string().default(''),
  appSecret: z.string().default(''),
  apiBase: z.string().default(DEFAULT_FEISHU_API_BASE),
  allowedOpenIds: z.array(z.string()).default([]),
})

const StoredChannelsSecret = z.object({
  pairingCode: z
    .string()
    .regex(/^\d{6}$/)
    .optional(),
  telegram: StoredTelegramSecret.default({
    enabled: false,
    botToken: '',
    apiBase: DEFAULT_TELEGRAM_API_BASE,
    allowedChatIds: [],
    botUsername: null,
  }),
  feishu: StoredFeishuSecret.default({
    enabled: false,
    appId: '',
    appSecret: '',
    apiBase: DEFAULT_FEISHU_API_BASE,
    allowedOpenIds: [],
  }),
})

type StoredSecret = z.infer<typeof StoredChannelsSecret>

const PAIRING_WINDOW = 15 * 60_000
const SENDER_LIMIT = 5
const GLOBAL_LIMIT = 25
const GLOBAL_FAILURES = 'pairing:failures:all'

function generateSixDigitPairingCode(exclude?: string): string {
  for (let i = 0; i < 16; i++) {
    const candidate = String(randomInt(100_000, 1_000_000))
    if (candidate !== exclude) return candidate
  }
  return String(randomInt(100_000, 1_000_000))
}

function matchPairingCodeInText(rawText: string, code: string): { matched: boolean; strippedText: string } {
  const cmd = /^\s*\/pair(?:@[A-Za-z0-9_]+)?\s+(\d{6})(?:\s+([\s\S]*))?$/i.exec(rawText)
  const question = cmd?.[2]?.trim() ?? ''
  if (cmd?.[1] === code && !/(?<!\d)\d{6}(?!\d)/.test(question))
    return { matched: true, strippedText: question }
  if (/^\s*(\d{6})\s*$/.exec(rawText)?.[1] === code) return { matched: true, strippedText: '' }
  return { matched: false, strippedText: rawText }
}

export function openPairing(
  db: Database.Database,
  home: string,
  nowFn: () => number,
  onPaired: (channel: 'telegram' | 'feishu', id: string) => void,
) {
  const secretFile = join(home, 'channels.secret')
  function bumpProgress() {
    if (!db.open) return
    try {
      db.prepare('UPDATE progress SET version=version+1, channels=channels+1').run()
    } catch {}
  }

  function readCursor(key: string): string | null {
    if (!db.open) return null
    const row = db.prepare('SELECT cursor FROM channel_cursors WHERE channel=?').get(key) as { cursor: string } | undefined
    return row?.cursor ?? null
  }

  function writeCursor(key: string, cursor: string) {
    if (!db.open) throw Error('游标未持久化')
    const saved = db.prepare(
      `INSERT INTO channel_cursors(channel, cursor, updatedAt)
       VALUES(?, ?, ?)
       ON CONFLICT(channel) DO UPDATE SET cursor=excluded.cursor, updatedAt=excluded.updatedAt`,
    ).run(key, cursor, nowFn())
    if (!saved.changes) throw Error('游标未持久化')
  }

  function deleteCursor(key: string) {
    if (!db.open) return
    db.prepare('DELETE FROM channel_cursors WHERE channel=?').run(key)
  }

  function readPairedCursor(key: string): string[] {
    const raw = readCursor(key)
    if (!raw) return []
    try {
      const parsed = z.array(z.string()).safeParse(JSON.parse(raw))
      return parsed.success ? dedupeStrings(parsed.data) : []
    } catch {
      return []
    }
  }

  function loadSecretFromDisk(): StoredSecret {
    let base = StoredChannelsSecret.parse({})
    if (existsSync(secretFile)) {
      try {
        const parsed = StoredChannelsSecret.safeParse(JSON.parse(readFileSync(secretFile, 'utf8')))
        if (parsed.success) base = parsed.data
      } catch {}
    } else {
      base.telegram.allowedChatIds = readPairedCursor('telegram:paired')
      base.feishu.allowedOpenIds = readPairedCursor('feishu:paired')
    }
    const storedCode = readCursor('pairing:code')
    if (!base.pairingCode) {
      if (storedCode && /^\d{6}$/.test(storedCode)) {
        base.pairingCode = storedCode
      } else {
        const fresh = generateSixDigitPairingCode()
        base.pairingCode = fresh
        writeCursor('pairing:code', fresh)
      }
    } else if (storedCode !== base.pairingCode) {
      writeCursor('pairing:code', base.pairingCode)
    }
    return base
  }

  let secret: StoredSecret = loadSecretFromDisk()

  function activePairingCode(): string {
    if (secret.pairingCode && /^\d{6}$/.test(secret.pairingCode)) {
      return secret.pairingCode
    }
    const fresh = generateSixDigitPairingCode()
    secret = { ...secret, pairingCode: fresh }
    writeCursor('pairing:code', fresh)
    return fresh
  }

  function saveSecretToDisk(next: StoredSecret) {
    const validated = StoredChannelsSecret.parse({
      ...next,
      pairingCode: next.pairingCode ?? activePairingCode(),
    })
    secret = validated
    const hasAnySecret = Boolean(validated.telegram.botToken || validated.feishu.appId || validated.feishu.appSecret)
    if (!hasAnySecret) {
      rmSync(secretFile, { force: true })
    } else {
      const tmp = `${secretFile}.${randomUUID()}.part`
      writeFileSync(tmp, JSON.stringify(validated, null, 2) + '\n', {
        mode: 0o600,
        flag: 'wx',
        flush: true,
      })
      renameSync(tmp, secretFile)
    }
    if (validated.pairingCode) {
      writeCursor('pairing:code', validated.pairingCode)
    }
    writeCursor('telegram:paired', JSON.stringify(validated.telegram.allowedChatIds))
    writeCursor('feishu:paired', JSON.stringify(validated.feishu.allowedOpenIds))
    bumpProgress()
  }

  function rotatePairingCode() {
    const nextCode = generateSixDigitPairingCode(activePairingCode())
    saveSecretToDisk({
      ...secret,
      pairingCode: nextCode,
    })
    deleteCursor(GLOBAL_FAILURES)
  }

  let nextCleanup = 0
  function allowAttempt(channel: string, id: string, matched: boolean) {
    if (!db.open) return false
    const now = nowFn()
    const cutoff = now - PAIRING_WINDOW
    if (now >= nextCleanup) {
      db.prepare("DELETE FROM channel_cursors WHERE channel GLOB 'pairing:failures:*' AND updatedAt<=?").run(cutoff)
      nextCleanup = now + PAIRING_WINDOW
    }
    const key = `pairing:failures:${channel}:${createHash('sha256').update(id).digest('hex')}`
    const failures = (name: string) => z.array(z.number()).parse(JSON.parse(readCursor(name) ?? '[]'))
    const previous = failures(key)
    if (previous.length >= SENDER_LIMIT && previous.at(-1)! > cutoff) return false
    if (matched) {
      deleteCursor(key)
      return true
    }
    const sender = [...previous.filter(at => at > cutoff), now]
    const total = [...failures(GLOBAL_FAILURES).filter(at => at > cutoff), now]
    writeCursor(key, JSON.stringify(sender))
    if (sender.length >= SENDER_LIMIT || total.length >= GLOBAL_LIMIT) rotatePairingCode()
    else writeCursor(GLOBAL_FAILURES, JSON.stringify(total))
    return false
  }

  function recipients(channel: 'telegram' | 'feishu') {
    const { telegram, feishu } = secret
    if (channel === 'telegram') return telegram.enabled && telegram.botToken ? telegram.allowedChatIds : undefined
    return feishu.enabled && feishu.appId && feishu.appSecret ? feishu.allowedOpenIds : undefined
  }

  function missingCredentials(channel: 'telegram' | 'feishu') {
    const { telegram, feishu } = secret
    const configured = channel === 'telegram' ? telegram.botToken : feishu.appId && feishu.appSecret
    if (configured) return false
    // A backup omits the credential file. An explicit removal also clears the paired identities.
    const key = channel + ':paired'
    return readCursor(key) === null || readPairedCursor(key).length > 0
  }

  function authorize(
    channel: 'telegram' | 'feishu',
    id: string,
    chatType: string,
    payload: ChannelInboxPayload,
  ): { status: 'allow'; payload: ChannelInboxPayload } | { status: 'paired_only' | 'reject' } {
    const telegram = channel === 'telegram'
    const allowed = telegram ? secret.telegram.allowedChatIds : secret.feishu.allowedOpenIds
    if (!id || chatType !== (telegram ? 'private' : 'p2p')) return { status: 'reject' }
    if (allowed.length && !allowed.includes(id)) return { status: 'reject' }
    const code = activePairingCode()
    const pair = matchPairingCodeInText(payload.text, code)
    if (!allowed.length) {
      if (!allowAttempt(channel, id, pair.matched)) return { status: 'reject' }
      saveSecretToDisk(
        telegram
          ? { ...secret, telegram: { ...secret.telegram, allowedChatIds: [id] } }
          : { ...secret, feishu: { ...secret.feishu, allowedOpenIds: [id] } },
      )
    }
    if (pair.matched && !pair.strippedText && !payload.media.length) {
      onPaired(channel, id)
      return { status: 'paired_only' }
    }
    const message = pair.matched ? pair.strippedText : payload.text.replace(/^\s*\/pair(?:@[A-Za-z0-9_]+)?(?:\s+|$)/i, '')
    return { status: 'allow', payload: { ...payload, text: message.replaceAll(code, '[已隐藏配对码]') } }
  }

  return {
    get secret() {
      return secret
    },
    authorize,
    recipients,
    missingCredentials,
    bumpProgress,
    readCursor,
    writeCursor,
    deleteCursor,
    activePairingCode,
    saveSecretToDisk,
    rotatePairingCode,
  }
}

export function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of values) {
    const item = raw.trim()
    if (!item || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}
