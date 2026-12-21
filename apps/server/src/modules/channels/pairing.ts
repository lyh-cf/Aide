import type Database from 'better-sqlite3'
import { randomInt, randomUUID } from 'node:crypto'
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

function generateSixDigitPairingCode(exclude?: string): string {
  for (let i = 0; i < 16; i++) {
    const candidate = String(randomInt(100_000, 1_000_000))
    if (candidate !== exclude) return candidate
  }
  return String(randomInt(100_000, 1_000_000))
}

function matchPairingCodeInText(rawText: string, code: string): { matched: boolean; strippedText: string } {
  const commandPattern = new RegExp(`^\\s*/pair(?:@[A-Za-z0-9_]+)?\\s+${code}(?:\\s+([\\s\\S]*))?$`, 'i')
  const cmdMatch = commandPattern.exec(rawText)
  if (cmdMatch) {
    return { matched: true, strippedText: (cmdMatch[1] ?? '').replaceAll(code, '').trim() }
  }
  const tokenPattern = new RegExp(`(?:^|\\D)${code}(?:\\D|$)`)
  if (tokenPattern.test(rawText)) {
    const trimmed = rawText.trim()
    return {
      matched: true,
      strippedText: trimmed.replaceAll(code, '').trim(),
    }
  }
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
      db.prepare('UPDATE progress SET version=version+1').run()
    } catch {}
  }

  function readCursor(key: string): string | null {
    if (!db.open) return null
    const row = db.prepare('SELECT cursor FROM channel_cursors WHERE channel=?').get(key) as { cursor: string } | undefined
    return row?.cursor ?? null
  }

  function writeCursor(key: string, cursor: string) {
    if (!db.open) return
    db.prepare(
      `INSERT INTO channel_cursors(channel, cursor, updatedAt)
       VALUES(?, ?, ?)
       ON CONFLICT(channel) DO UPDATE SET cursor=excluded.cursor, updatedAt=excluded.updatedAt`,
    ).run(key, cursor, nowFn())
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
    }
    if (!base.telegram.allowedChatIds.length) {
      const paired = readPairedCursor('telegram:paired')
      if (paired.length) base.telegram.allowedChatIds = paired
    }
    if (!base.feishu.allowedOpenIds.length) {
      const paired = readPairedCursor('feishu:paired')
      if (paired.length) base.feishu.allowedOpenIds = paired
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
    const pair = matchPairingCodeInText(payload.text, activePairingCode())
    if (!allowed.length) {
      if (!pair.matched) return { status: 'reject' }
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
    return { status: 'allow', payload: { ...payload, text: pair.strippedText } }
  }

  return {
    get secret() {
      return secret
    },
    authorize,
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
