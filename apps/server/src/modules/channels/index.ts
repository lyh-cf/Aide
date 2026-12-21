import type Database from 'better-sqlite3'
import { randomInt, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import {
  ArtifactRef,
  ChannelsOverview,
  ChannelTestResult,
  DEFAULT_FEISHU_API_BASE,
  DEFAULT_TELEGRAM_API_BASE,
  MAIN_TOPIC_ID,
  MediaRef,
  normalizeChannelApiBase,
  type ChannelRuntimeState,
  type FeishuChannelInput,
  type TelegramChannelInput,
} from '@aide/contracts'
import type { ArtifactService } from '../artifacts/index.js'
import type { AttachmentService } from '../attachments/index.js'
import type { Chat, MainDeliveryEvent } from '../chat/index.js'
import { nextAllowedDeliveryAt, type NotificationService } from '../notifications/index.js'
import {
  createFeishuTokenProvider,
  deliverFeishuContent,
  downloadFeishuResource,
  extractFeishuMessagePayload,
  fetchFeishuWsEndpoint,
  startFeishuLongConnection,
  validateFeishuApp,
} from './feishu.js'
import {
  PBBP2_METHOD_CONTROL,
  PBBP2_METHOD_DATA,
  decodePbbp2Frame,
  decodePbbp2PayloadJson,
  decodePbbp2PayloadText,
  encodePbbp2Frame,
  getPbbp2Header,
  type Pbbp2Frame,
  type Pbbp2Header,
} from './pbbp2.js'
import {
  ChannelAuthError,
  ChannelUpstreamError,
  chunkOutboundText,
  defaultPromptForInboundMedia,
  saveStreamedDownloadToAttachments,
  streamResponseToTempFile,
  type ChannelInboxPayload,
  type StreamedDownloadFile,
} from './shared.js'
import {
  deliverTelegramContent,
  downloadTelegramFile,
  startTelegramLongPolling,
  validateTelegramBot,
} from './telegram.js'

export {
  ChannelAuthError,
  ChannelUpstreamError,
  PBBP2_METHOD_CONTROL,
  PBBP2_METHOD_DATA,
  chunkOutboundText,
  decodePbbp2Frame,
  decodePbbp2PayloadJson,
  decodePbbp2PayloadText,
  downloadFeishuResource,
  downloadTelegramFile,
  encodePbbp2Frame,
  extractFeishuMessagePayload,
  fetchFeishuWsEndpoint,
  getPbbp2Header,
  saveStreamedDownloadToAttachments,
  streamResponseToTempFile,
  type Pbbp2Frame,
  type Pbbp2Header,
  type StreamedDownloadFile,
}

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
  pairingCode: z.string().regex(/^\d{6}$/).optional(),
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

const DeferredDeliveryItem = z.object({
  id: z.string(),
  deliverAt: z.number(),
  text: z.string(),
  artifacts: z.array(ArtifactRef),
})
type DeferredDeliveryItem = z.infer<typeof DeferredDeliveryItem>

type ChannelInboxRow = {
  id: string
  channel: 'feishu' | 'telegram'
  externalMessageId: string
  senderId: string
  chatId: string
  payload: string
  state: 'queued' | 'running' | 'done' | 'failed'
  turnId: string | null
  createdAt: number
}

export type ChannelsOptions = {
  attachments: AttachmentService
  artifacts?: ArtifactService
  notifications?: NotificationService
  fetchImpl?: typeof fetch
  createWebSocket?: (url: string) => WebSocket
  clock?: () => number
  telegramPollTimeoutSeconds?: number
  retryDelayMs?: number
}

function dedupeStrings(values: readonly string[]): string[] {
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

function generateSixDigitPairingCode(exclude?: string): string {
  for (let i = 0; i < 16; i++) {
    const candidate = String(randomInt(100_000, 1_000_000))
    if (candidate !== exclude) return candidate
  }
  return String(randomInt(100_000, 1_000_000))
}

function matchPairingCodeInText(
  rawText: string,
  code: string,
): { matched: boolean; strippedText: string } {
  const commandPattern = new RegExp(
    `^\\s*/pair(?:@[A-Za-z0-9_]+)?\\s+${code}(?:\\s+([\\s\\S]*))?$`,
    'i',
  )
  const cmdMatch = commandPattern.exec(rawText)
  if (cmdMatch) {
    return { matched: true, strippedText: (cmdMatch[1] ?? '').trim() }
  }
  const tokenPattern = new RegExp(`(?:^|\\D)${code}(?:\\D|$)`)
  if (tokenPattern.test(rawText)) {
    const trimmed = rawText.trim()
    return {
      matched: true,
      strippedText: trimmed === code ? '' : trimmed,
    }
  }
  return { matched: false, strippedText: rawText }
}

export function openChannels(
  db: Database.Database,
  home: string,
  chat: Chat,
  options: ChannelsOptions,
) {
  const nowFn = options.clock ?? Date.now
  const secretFile = join(home, 'channels.secret')
  const downloadTempDir = join(home, 'cache', 'channel-downloads')
  mkdirSync(downloadTempDir, { recursive: true, mode: 0o700 })

  function bumpProgress() {
    if (!db.open) return
    try {
      db.prepare('UPDATE progress SET version=version+1').run()
    } catch {}
  }

  function readCursor(key: string): string | null {
    if (!db.open) return null
    const row = db
      .prepare('SELECT cursor FROM channel_cursors WHERE channel=?')
      .get(key) as { cursor: string } | undefined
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
        const parsed = StoredChannelsSecret.safeParse(
          JSON.parse(readFileSync(secretFile, 'utf8')),
        )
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
    const hasAnySecret = Boolean(
      validated.telegram.botToken || validated.feishu.appId || validated.feishu.appSecret,
    )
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

  function rotatePairingCode(): ChannelsOverview {
    const nextCode = generateSixDigitPairingCode(activePairingCode())
    saveSecretToDisk({
      ...secret,
      pairingCode: nextCode,
    })
    return overview()
  }

  const runtime: {
    telegram: {
      state: ChannelRuntimeState
      lastConnectedAt: number | null
      lastMessageAt: number | null
      lastError: string | null
      handle: { stop: () => Promise<void> } | null
    }
    feishu: {
      state: ChannelRuntimeState
      lastConnectedAt: number | null
      lastMessageAt: number | null
      lastError: string | null
      handle: { stop: () => Promise<void> } | null
      tokenProvider: ReturnType<typeof createFeishuTokenProvider> | null
    }
  } = {
    telegram: {
      state: 'disabled',
      lastConnectedAt: null,
      lastMessageAt: null,
      lastError: null,
      handle: null,
    },
    feishu: {
      state: 'disabled',
      lastConnectedAt: null,
      lastMessageAt: null,
      lastError: null,
      handle: null,
      tokenProvider: null,
    },
  }

  let shuttingDown = false
  let drainingPromise: Promise<void> | null = null

  function getTelegramOffset(): number {
    const raw = readCursor('telegram')
    const parsed = raw !== null ? Number.parseInt(raw, 10) : 0
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
  }

  function setTelegramOffset(offset: number) {
    writeCursor('telegram', String(offset))
  }

  function authorizeTelegramChat(
    chatId: string,
    chatType: string,
    payload: ChannelInboxPayload,
  ): { status: 'allow'; payload: ChannelInboxPayload } | { status: 'paired_only' | 'reject' } {
    const currentAllowed = secret.telegram.allowedChatIds
    if (currentAllowed.length > 0) {
      return currentAllowed.includes(chatId)
        ? { status: 'allow', payload }
        : { status: 'reject' }
    }
    if (chatType !== 'private' || !chatId) {
      return { status: 'reject' }
    }
    const pair = matchPairingCodeInText(payload.text, activePairingCode())
    if (!pair.matched) {
      return { status: 'reject' }
    }
    saveSecretToDisk({
      ...secret,
      telegram: {
        ...secret.telegram,
        allowedChatIds: [chatId],
      },
    })
    runtime.telegram.lastMessageAt = nowFn()
    if (!pair.strippedText && payload.media.length === 0) {
      void deliverReplyToChannel(
        'telegram',
        chatId,
        '已完成主人配对，后续私聊消息将与桌面主对话实时同步。',
        [],
      ).catch(() => {})
      return { status: 'paired_only' }
    }
    return {
      status: 'allow',
      payload: {
        ...payload,
        text: pair.strippedText,
      },
    }
  }

  function authorizeFeishuSender(
    openId: string,
    chatType: string,
    payload: ChannelInboxPayload,
  ): { status: 'allow'; payload: ChannelInboxPayload } | { status: 'paired_only' | 'reject' } {
    const currentAllowed = secret.feishu.allowedOpenIds
    if (currentAllowed.length > 0) {
      return currentAllowed.includes(openId)
        ? { status: 'allow', payload }
        : { status: 'reject' }
    }
    if (chatType !== 'p2p' || !openId) {
      return { status: 'reject' }
    }
    const pair = matchPairingCodeInText(payload.text, activePairingCode())
    if (!pair.matched) {
      return { status: 'reject' }
    }
    saveSecretToDisk({
      ...secret,
      feishu: {
        ...secret.feishu,
        allowedOpenIds: [openId],
      },
    })
    runtime.feishu.lastMessageAt = nowFn()
    if (!pair.strippedText && payload.media.length === 0) {
      void deliverReplyToChannel(
        'feishu',
        openId,
        '已完成主人配对，后续私聊消息将与桌面主对话实时同步。',
        [],
      ).catch(() => {})
      return { status: 'paired_only' }
    }
    return {
      status: 'allow',
      payload: {
        ...payload,
        text: pair.strippedText,
      },
    }
  }

  function enqueueInbound(
    channel: 'telegram' | 'feishu',
    entry: {
      externalMessageId: string
      senderId: string
      chatId: string
      payload: ChannelInboxPayload
    },
  ): boolean {
    if (!db.open || shuttingDown) return false
    const now = nowFn()
    const inserted = db
      .prepare(
        `INSERT OR IGNORE INTO channel_inbox(
           id, channel, externalMessageId, senderId, chatId, payload, state, turnId, createdAt
         ) VALUES(?, ?, ?, ?, ?, ?, 'queued', NULL, ?)`,
      )
      .run(
        randomUUID(),
        channel,
        entry.externalMessageId,
        entry.senderId,
        entry.chatId,
        JSON.stringify(entry.payload),
        now,
      )
    if (!inserted.changes) return false
    runtime[channel].lastMessageAt = now
    void drainInbox()
    return true
  }

  async function resolvePayloadMedia(
    rowId: string,
    payload: ChannelInboxPayload,
  ): Promise<{ imageId: string | undefined; files: MediaRef[] }> {
    let imageId = payload.resolvedImageId
    const files: MediaRef[] = [...(payload.resolvedFiles ?? [])]

    if (
      (imageId || files.length > 0 || payload.media.length === 0) &&
      (payload.resolvedImageId !== undefined || payload.resolvedFiles !== undefined || payload.media.length === 0)
    ) {
      return { imageId, files }
    }

    for (const item of payload.media) {
      if (item.kind === 'telegram_file') {
        if (!secret.telegram.botToken) {
          throw new ChannelUpstreamError('Telegram Bot Token 未配置，无法下载入站媒体')
        }
        const downloaded = await downloadTelegramFile({
          apiBase: secret.telegram.apiBase,
          botToken: secret.telegram.botToken,
          fileId: item.fileId,
          tempDir: downloadTempDir,
          fetchImpl: options.fetchImpl,
        })
        const pathTail = downloaded.filePath.split('/').pop() || item.fileName
        const effectiveName = item.asVisionImage ? pathTail : item.fileName || pathTail
        const saved = await saveStreamedDownloadToAttachments(
          options.attachments,
          downloaded,
          effectiveName,
          item.mimeHint ?? downloaded.contentType,
          item.asVisionImage ? 'image/jpeg' : 'text/plain',
        )
        if (!saved) continue
        if (item.asVisionImage && saved.type.startsWith('image/') && !imageId) {
          imageId = saved.id
        } else {
          files.push(
            MediaRef.parse({
              id: saved.id,
              name: saved.name,
              mime: saved.type,
              size: saved.bytes,
              sha256: saved.digest,
            }),
          )
        }
      } else if (item.kind === 'feishu_resource') {
        const tokenProvider = ensureFeishuTokenProvider()
        if (!tokenProvider) {
          throw new ChannelUpstreamError('飞书凭证未配置，无法下载入站媒体')
        }
        const downloaded = await downloadFeishuResource({
          apiBase: secret.feishu.apiBase,
          getToken: (sig) => tokenProvider.getToken(sig),
          messageId: item.messageId,
          resourceKey: item.resourceKey,
          resourceType: item.resourceType,
          tempDir: downloadTempDir,
          fetchImpl: options.fetchImpl,
        })
        const saved = await saveStreamedDownloadToAttachments(
          options.attachments,
          downloaded,
          item.fileName,
          item.mimeHint ?? downloaded.contentType,
          item.asVisionImage ? 'image/png' : 'text/plain',
        )
        if (!saved) continue
        if (item.asVisionImage && saved.type.startsWith('image/') && !imageId) {
          imageId = saved.id
        } else {
          files.push(
            MediaRef.parse({
              id: saved.id,
              name: saved.name,
              mime: saved.type,
              size: saved.bytes,
              sha256: saved.digest,
            }),
          )
        }
      }
    }

    const updatedPayload: ChannelInboxPayload = {
      ...payload,
      resolvedImageId: imageId,
      resolvedFiles: files,
    }
    if (db.open) {
      db.prepare('UPDATE channel_inbox SET payload=? WHERE id=?').run(
        JSON.stringify(updatedPayload),
        rowId,
      )
    }
    return { imageId, files }
  }

  function ensureFeishuTokenProvider() {
    if (!secret.feishu.appId || !secret.feishu.appSecret) return null
    if (!runtime.feishu.tokenProvider) {
      runtime.feishu.tokenProvider = createFeishuTokenProvider({
        apiBase: secret.feishu.apiBase,
        appId: secret.feishu.appId,
        appSecret: secret.feishu.appSecret,
        fetchImpl: options.fetchImpl,
        clock: nowFn,
      })
    }
    return runtime.feishu.tokenProvider
  }

  async function deliverReplyToChannel(
    channel: 'telegram' | 'feishu',
    recipientId: string,
    text: string,
    artifacts: readonly ArtifactRef[],
  ) {
    if (!text.trim() && artifacts.length === 0) return
    if (channel === 'telegram') {
      if (!secret.telegram.botToken) return
      await deliverTelegramContent({
        apiBase: secret.telegram.apiBase,
        botToken: secret.telegram.botToken,
        chatId: recipientId,
        text,
        artifacts,
        artifactService: options.artifacts,
        fetchImpl: options.fetchImpl,
      })
      return
    }
    const tokenProvider = ensureFeishuTokenProvider()
    if (!tokenProvider) return
    await deliverFeishuContent({
      apiBase: secret.feishu.apiBase,
      getToken: (sig) => tokenProvider.getToken(sig),
      openId: recipientId,
      text,
      artifacts,
      artifactService: options.artifacts,
      fetchImpl: options.fetchImpl,
    })
  }

  function claimNextQueuedInboxRow(): ChannelInboxRow | null {
    if (!db.open || shuttingDown) return null
    return db.transaction((): ChannelInboxRow | null => {
      const next = db
        .prepare(
          "SELECT * FROM channel_inbox WHERE state='queued' ORDER BY createdAt ASC, rowid ASC LIMIT 1",
        )
        .get() as ChannelInboxRow | undefined
      if (!next) return null
      const claimed = db
        .prepare("UPDATE channel_inbox SET state='running' WHERE id=? AND state='queued'")
        .run(next.id)
      return claimed.changes ? { ...next, state: 'running' } : null
    }).immediate()
  }

  async function processInboxRow(row: ChannelInboxRow): Promise<void> {
    let payload: ChannelInboxPayload
    try {
      payload = JSON.parse(row.payload) as ChannelInboxPayload
    } catch {
      payload = { text: '', media: [] }
    }

    let settledTurn = row.turnId ? chat.get(row.turnId) : undefined
    let activeTurnId = row.turnId

    if (!settledTurn || settledTurn.state !== 'done') {
      const { imageId, files } = await resolvePayloadMedia(row.id, payload)
      const question = (
        payload.text.trim() || defaultPromptForInboundMedia(Boolean(imageId), files)
      ).slice(0, 16_000)
      if (!question) {
        if (db.open) {
          db.prepare("UPDATE channel_inbox SET state='done' WHERE id=?").run(row.id)
        }
        return
      }

      const turnId = randomUUID()
      activeTurnId = turnId
      const result = await chat.askAndWait(
        {
          id: turnId,
          topic: MAIN_TOPIC_ID,
          question,
          ...(imageId ? { image: { id: imageId, mode: 'vision' as const } } : {}),
          ...(files.length > 0 ? { files } : {}),
        },
        {
          sourceChannel: row.channel,
          unattended: true,
          onTurnInserted: (insertedId) => {
            if (db.open) {
              db.prepare('UPDATE channel_inbox SET turnId=? WHERE id=?').run(insertedId, row.id)
            }
          },
        },
      )

      if (result.status === 422) {
        await deliverReplyToChannel(
          row.channel,
          row.chatId,
          'Aide 尚未连接主对话模型，请先在桌面端「设置 → 模型服务」完成模型配置。',
          [],
        ).catch(() => {})
        if (db.open) {
          db.prepare("UPDATE channel_inbox SET state='failed' WHERE id=?").run(row.id)
        }
        return
      }

      settledTurn = result.turn
    }

    if (!settledTurn) {
      if (db.open) {
        db.prepare("UPDATE channel_inbox SET state='failed' WHERE id=?").run(row.id)
      }
      return
    }

    const answerText =
      settledTurn.answer.trim() ||
      (settledTurn.artifacts.length > 0
        ? `已生成产物：${settledTurn.artifacts.map((a) => a.title).join('、')}`
        : settledTurn.failure?.message
          ? `本轮处理未完成：${settledTurn.failure.message}`
          : '')

    await deliverReplyToChannel(
      row.channel,
      row.chatId,
      answerText,
      settledTurn.artifacts,
    )

    if (db.open) {
      db.prepare("UPDATE channel_inbox SET state='done', turnId=? WHERE id=?").run(
        activeTurnId ?? settledTurn.id,
        row.id,
      )
    }
  }

  function drainInbox(): Promise<void> {
    if (drainingPromise) return drainingPromise
    const job = (async () => {
      while (db.open && !shuttingDown) {
        const next = claimNextQueuedInboxRow()
        if (!next) break
        try {
          await processInboxRow(next)
        } catch (error) {
          const message =
            error instanceof Error ? error.message : '处理入站消息失败'
          runtime[next.channel].lastError = message
          if (db.open) {
            db.prepare("UPDATE channel_inbox SET state='failed' WHERE id=?").run(next.id)
          }
        }
      }
    })().finally(() => {
      if (drainingPromise === job) {
        drainingPromise = null
      }
      if (
        db.open &&
        !shuttingDown &&
        db.prepare("SELECT 1 FROM channel_inbox WHERE state='queued' LIMIT 1").get()
      ) {
        void drainInbox()
      }
    })
    drainingPromise = job
    return job
  }

  function readDeferredOutbox(): DeferredDeliveryItem[] {
    const raw = readCursor('outbox:deferred')
    if (!raw) return []
    try {
      const parsed = z.array(DeferredDeliveryItem).safeParse(JSON.parse(raw))
      return parsed.success ? parsed.data : []
    } catch {
      return []
    }
  }

  function writeDeferredOutbox(items: readonly DeferredDeliveryItem[]) {
    if (!items.length) {
      deleteCursor('outbox:deferred')
      return
    }
    writeCursor('outbox:deferred', JSON.stringify(items))
  }

  async function broadcastProactiveToPairedChannels(
    text: string,
    artifacts: readonly ArtifactRef[],
  ) {
    const tasks: Promise<void>[] = []

    if (
      secret.telegram.enabled &&
      secret.telegram.botToken &&
      secret.telegram.allowedChatIds.length > 0
    ) {
      for (const chatId of secret.telegram.allowedChatIds) {
        tasks.push(
          deliverTelegramContent({
            apiBase: secret.telegram.apiBase,
            botToken: secret.telegram.botToken,
            chatId,
            text,
            artifacts,
            artifactService: options.artifacts,
            fetchImpl: options.fetchImpl,
          }).catch((err) => {
            runtime.telegram.lastError =
              err instanceof Error ? err.message : 'Telegram 主动推送失败'
          }),
        )
      }
    }

    const feishuTokens = ensureFeishuTokenProvider()
    if (
      secret.feishu.enabled &&
      feishuTokens &&
      secret.feishu.allowedOpenIds.length > 0
    ) {
      for (const openId of secret.feishu.allowedOpenIds) {
        tasks.push(
          deliverFeishuContent({
            apiBase: secret.feishu.apiBase,
            getToken: (sig) => feishuTokens.getToken(sig),
            openId,
            text,
            artifacts,
            artifactService: options.artifacts,
            fetchImpl: options.fetchImpl,
          }).catch((err) => {
            runtime.feishu.lastError =
              err instanceof Error ? err.message : '飞书主动推送失败'
          }),
        )
      }
    }

    await Promise.all(tasks)
  }

  async function flushDeferred(at = nowFn()): Promise<number> {
    if (!db.open || shuttingDown) return 0
    const queued = readDeferredOutbox()
    if (!queued.length) return 0
    const due = queued.filter((item) => item.deliverAt <= at)
    if (!due.length) return 0
    const remaining = queued.filter((item) => item.deliverAt > at)
    writeDeferredOutbox(remaining)
    for (const item of due) {
      await broadcastProactiveToPairedChannels(item.text, item.artifacts)
    }
    return due.length
  }

  async function handleMainDelivery(delivery: MainDeliveryEvent) {
    if (shuttingDown || !db.open) return
    if (
      !delivery.backgroundJobId &&
      (delivery.sourceChannel === 'telegram' || delivery.sourceChannel === 'feishu')
    ) {
      return
    }
    if (!delivery.delegationId && !delivery.backgroundJobId) return
    const bodyText = delivery.answer.trim()
    if (!bodyText && delivery.artifacts.length === 0) return
    const heading = delivery.question.trim() ? `【${delivery.question.trim()}】\n\n` : ''
    const combinedText = `${heading}${
      bodyText || `已生成产物：${delivery.artifacts.map((a) => a.title).join('、')}`
    }`.trim()

    const refAt = delivery.at ?? nowFn()
    if (delivery.recurring && !delivery.manual && options.notifications) {
      const allowedAt = nextAllowedDeliveryAt(refAt, options.notifications.preferences())
      if (allowedAt > refAt) {
        const current = readDeferredOutbox()
        current.push({
          id: randomUUID(),
          deliverAt: allowedAt,
          text: combinedText,
          artifacts: [...delivery.artifacts],
        })
        writeDeferredOutbox(current)
        return
      }
    }

    await broadcastProactiveToPairedChannels(combinedText, delivery.artifacts)
  }

  const unsubscribeMainDelivery = chat.onMainDelivery((delivery) =>
    handleMainDelivery(delivery),
  )

  const deferredTimer = setInterval(() => {
    void flushDeferred().catch(() => {})
  }, 5_000)
  deferredTimer.unref?.()

  async function stopTelegramRuntime() {
    const prev = runtime.telegram.handle
    runtime.telegram.handle = null
    if (prev) {
      await prev.stop()
    }
    runtime.telegram.state = 'disabled'
  }

  async function startTelegramRuntimeIfEnabled() {
    await stopTelegramRuntime()
    if (shuttingDown || !secret.telegram.enabled || !secret.telegram.botToken) {
      runtime.telegram.state = 'disabled'
      bumpProgress()
      return
    }
    runtime.telegram.state = 'connecting'
    runtime.telegram.lastError = null
    bumpProgress()
    runtime.telegram.handle = startTelegramLongPolling({
      apiBase: secret.telegram.apiBase,
      botToken: secret.telegram.botToken,
      pollTimeoutSeconds: options.telegramPollTimeoutSeconds,
      retryDelayMs: options.retryDelayMs,
      fetchImpl: options.fetchImpl,
      getOffset: getTelegramOffset,
      setOffset: setTelegramOffset,
      authorizeChat: authorizeTelegramChat,
      onVerified: (username) => {
        if (secret.telegram.botUsername !== username) {
          saveSecretToDisk({
            ...secret,
            telegram: {
              ...secret.telegram,
              botUsername: username,
            },
          })
        }
      },
      onState: (nextState, err) => {
        const changed =
          runtime.telegram.state !== nextState || runtime.telegram.lastError !== err
        runtime.telegram.state = nextState
        runtime.telegram.lastError = err
        if (nextState === 'online') {
          runtime.telegram.lastConnectedAt = nowFn()
        }
        if (changed) bumpProgress()
      },
      onInbound: (entry) => {
        enqueueInbound('telegram', entry)
      },
    })
  }

  async function stopFeishuRuntime() {
    const prev = runtime.feishu.handle
    runtime.feishu.handle = null
    runtime.feishu.tokenProvider = null
    if (prev) {
      await prev.stop()
    }
    runtime.feishu.state = 'disabled'
  }

  async function startFeishuRuntimeIfEnabled() {
    await stopFeishuRuntime()
    if (
      shuttingDown ||
      !secret.feishu.enabled ||
      !secret.feishu.appId ||
      !secret.feishu.appSecret
    ) {
      runtime.feishu.state = 'disabled'
      bumpProgress()
      return
    }
    runtime.feishu.tokenProvider = createFeishuTokenProvider({
      apiBase: secret.feishu.apiBase,
      appId: secret.feishu.appId,
      appSecret: secret.feishu.appSecret,
      fetchImpl: options.fetchImpl,
      clock: nowFn,
    })
    runtime.feishu.state = 'connecting'
    runtime.feishu.lastError = null
    bumpProgress()
    runtime.feishu.handle = startFeishuLongConnection({
      apiBase: secret.feishu.apiBase,
      appId: secret.feishu.appId,
      appSecret: secret.feishu.appSecret,
      fetchImpl: options.fetchImpl,
      createWebSocket: options.createWebSocket,
      retryDelayMs: options.retryDelayMs,
      authorizeSender: authorizeFeishuSender,
      onState: (nextState, err) => {
        const changed =
          runtime.feishu.state !== nextState || runtime.feishu.lastError !== err
        runtime.feishu.state = nextState
        runtime.feishu.lastError = err
        if (nextState === 'online') {
          runtime.feishu.lastConnectedAt = nowFn()
        }
        if (changed) bumpProgress()
      },
      onInbound: (entry) => {
        enqueueInbound('feishu', entry)
      },
    })
  }

  function overview(): ChannelsOverview {
    const queuedCount = db.open
      ? Number(
          db
            .prepare(
              "SELECT COUNT(*) FROM channel_inbox WHERE state IN ('queued','running')",
            )
            .pluck()
            .get() ?? 0,
        )
      : 0

    const tgConfigured = Boolean(secret.telegram.botToken)
    const fsConfigured = Boolean(secret.feishu.appId && secret.feishu.appSecret)

    return ChannelsOverview.parse({
      telegram: {
        enabled: secret.telegram.enabled && tgConfigured,
        configured: tgConfigured,
        apiBase: secret.telegram.apiBase,
        botUsername: secret.telegram.botUsername,
        allowedChatIds: secret.telegram.allowedChatIds,
        autoPairPending:
          secret.telegram.enabled &&
          tgConfigured &&
          secret.telegram.allowedChatIds.length === 0,
        state: secret.telegram.enabled && tgConfigured ? runtime.telegram.state : 'disabled',
        lastConnectedAt: runtime.telegram.lastConnectedAt,
        lastMessageAt: runtime.telegram.lastMessageAt,
        lastError: runtime.telegram.lastError,
      },
      feishu: {
        enabled: secret.feishu.enabled && fsConfigured,
        configured: fsConfigured,
        appId: secret.feishu.appId,
        apiBase: secret.feishu.apiBase,
        allowedOpenIds: secret.feishu.allowedOpenIds,
        autoPairPending:
          secret.feishu.enabled &&
          fsConfigured &&
          secret.feishu.allowedOpenIds.length === 0,
        state: secret.feishu.enabled && fsConfigured ? runtime.feishu.state : 'disabled',
        lastConnectedAt: runtime.feishu.lastConnectedAt,
        lastMessageAt: runtime.feishu.lastMessageAt,
        lastError: runtime.feishu.lastError,
      },
      pairingCode: activePairingCode(),
      queuedCount,
    })
  }

  async function testTelegram(
    input: TelegramChannelInput,
  ): Promise<{ status: 200 | 400 | 403 | 422 | 502; result: ChannelTestResult }> {
    const rawBase = input.apiBase?.trim() || secret.telegram.apiBase || DEFAULT_TELEGRAM_API_BASE
    const apiBase = normalizeChannelApiBase(rawBase)
    if (!apiBase) {
      return {
        status: 422,
        result: ChannelTestResult.parse({
          ok: false,
          identity: null,
          message: 'Telegram 服务地址无效，请填写 https:// 地址或本机 127.0.0.1 / localhost 测试地址',
        }),
      }
    }
    const canReuse = Boolean(secret.telegram.botToken) && apiBase === secret.telegram.apiBase
    const botToken = input.botToken?.trim() || (canReuse ? secret.telegram.botToken : '')
    if (!botToken) {
      return {
        status: 400,
        result: ChannelTestResult.parse({
          ok: false,
          identity: null,
          message: '请填写 Telegram Bot Token',
        }),
      }
    }
    try {
      const me = await validateTelegramBot({
        apiBase,
        botToken,
        fetchImpl: options.fetchImpl,
      })
      return {
        status: 200,
        result: ChannelTestResult.parse({
          ok: true,
          identity: me.username,
          message: `Telegram 连通验证成功（${me.username}）`,
        }),
      }
    } catch (error) {
      const isAuth = error instanceof ChannelAuthError
      return {
        status: isAuth ? 403 : 502,
        result: ChannelTestResult.parse({
          ok: false,
          identity: null,
          message: error instanceof Error ? error.message : 'Telegram 验证失败',
        }),
      }
    }
  }

  async function configureTelegram(
    input: TelegramChannelInput,
  ): Promise<
    | { status: 200; overview: ChannelsOverview }
    | { status: 400 | 403 | 422 | 502; message: string }
  > {
    const rawBase = input.apiBase?.trim() || secret.telegram.apiBase || DEFAULT_TELEGRAM_API_BASE
    const apiBase = normalizeChannelApiBase(rawBase)
    if (!apiBase) {
      return {
        status: 422,
        message: 'Telegram 服务地址无效，请填写 https:// 地址或本机 127.0.0.1 / localhost 测试地址',
      }
    }
    const canReuse = Boolean(secret.telegram.botToken) && apiBase === secret.telegram.apiBase
    const botToken = input.botToken?.trim() || (canReuse ? secret.telegram.botToken : '')
    const allowedChatIds =
      input.allowedChatIds !== undefined
        ? dedupeStrings(input.allowedChatIds)
        : secret.telegram.allowedChatIds

    if (!input.enabled) {
      await stopTelegramRuntime()
      runtime.telegram.lastError = null
      saveSecretToDisk({
        ...secret,
        telegram: {
          ...secret.telegram,
          enabled: false,
          apiBase,
          botToken,
          allowedChatIds,
        },
      })
      return { status: 200, overview: overview() }
    }

    if (!botToken) {
      return { status: 400, message: '首次启用或更换服务地址时必须填写 Telegram Bot Token' }
    }

    let verifiedUsername = secret.telegram.botUsername
    try {
      const me = await validateTelegramBot({
        apiBase,
        botToken,
        fetchImpl: options.fetchImpl,
      })
      verifiedUsername = me.username
    } catch (error) {
      return {
        status: error instanceof ChannelAuthError ? 403 : 502,
        message: error instanceof Error ? error.message : '验证 Telegram Bot Token 失败',
      }
    }

    saveSecretToDisk({
      ...secret,
      telegram: {
        enabled: true,
        apiBase,
        botToken,
        allowedChatIds,
        botUsername: verifiedUsername,
      },
    })
    await startTelegramRuntimeIfEnabled()
    return { status: 200, overview: overview() }
  }

  async function removeTelegram(): Promise<void> {
    await stopTelegramRuntime()
    runtime.telegram.lastConnectedAt = null
    runtime.telegram.lastMessageAt = null
    runtime.telegram.lastError = null
    deleteCursor('telegram')
    deleteCursor('telegram:paired')
    saveSecretToDisk({
      ...secret,
      telegram: {
        enabled: false,
        botToken: '',
        apiBase: DEFAULT_TELEGRAM_API_BASE,
        allowedChatIds: [],
        botUsername: null,
      },
    })
  }

  async function testFeishu(
    input: FeishuChannelInput,
  ): Promise<{ status: 200 | 400 | 403 | 422 | 502; result: ChannelTestResult }> {
    const rawBase = input.apiBase?.trim() || secret.feishu.apiBase || DEFAULT_FEISHU_API_BASE
    const apiBase = normalizeChannelApiBase(rawBase)
    if (!apiBase) {
      return {
        status: 422,
        result: ChannelTestResult.parse({
          ok: false,
          identity: null,
          message: '飞书服务地址无效，请填写 https:// 地址或本机 127.0.0.1 / localhost 测试地址',
        }),
      }
    }
    const appId = input.appId?.trim() || secret.feishu.appId
    const canReuse =
      Boolean(secret.feishu.appSecret) &&
      appId === secret.feishu.appId &&
      apiBase === secret.feishu.apiBase
    const appSecret = input.appSecret?.trim() || (canReuse ? secret.feishu.appSecret : '')
    if (!appId || !appSecret) {
      return {
        status: 400,
        result: ChannelTestResult.parse({
          ok: false,
          identity: null,
          message: '请填写飞书 App ID 与 App Secret',
        }),
      }
    }
    try {
      await validateFeishuApp({
        apiBase,
        appId,
        appSecret,
        fetchImpl: options.fetchImpl,
      })
      return {
        status: 200,
        result: ChannelTestResult.parse({
          ok: true,
          identity: appId,
          message: `飞书应用鉴权验证成功（${appId}）`,
        }),
      }
    } catch (error) {
      const isAuth = error instanceof ChannelAuthError
      return {
        status: isAuth ? 403 : 502,
        result: ChannelTestResult.parse({
          ok: false,
          identity: null,
          message: error instanceof Error ? error.message : '飞书连接验证失败',
        }),
      }
    }
  }

  async function configureFeishu(
    input: FeishuChannelInput,
  ): Promise<
    | { status: 200; overview: ChannelsOverview }
    | { status: 400 | 403 | 422 | 502; message: string }
  > {
    const rawBase = input.apiBase?.trim() || secret.feishu.apiBase || DEFAULT_FEISHU_API_BASE
    const apiBase = normalizeChannelApiBase(rawBase)
    if (!apiBase) {
      return {
        status: 422,
        message: '飞书服务地址无效，请填写 https:// 地址或本机 127.0.0.1 / localhost 测试地址',
      }
    }
    const appId = input.appId?.trim() ?? secret.feishu.appId
    const canReuse =
      Boolean(secret.feishu.appSecret) &&
      appId === secret.feishu.appId &&
      apiBase === secret.feishu.apiBase
    const appSecret = input.appSecret?.trim() || (canReuse ? secret.feishu.appSecret : '')
    const allowedOpenIds =
      input.allowedOpenIds !== undefined
        ? dedupeStrings(input.allowedOpenIds)
        : secret.feishu.allowedOpenIds

    if (!input.enabled) {
      await stopFeishuRuntime()
      runtime.feishu.lastError = null
      saveSecretToDisk({
        ...secret,
        feishu: {
          ...secret.feishu,
          enabled: false,
          apiBase,
          appId,
          appSecret,
          allowedOpenIds,
        },
      })
      return { status: 200, overview: overview() }
    }

    if (!appId || !appSecret) {
      return {
        status: 400,
        message: '启用飞书长连接时必须填写 App ID 与 App Secret',
      }
    }

    try {
      await validateFeishuApp({
        apiBase,
        appId,
        appSecret,
        fetchImpl: options.fetchImpl,
      })
    } catch (error) {
      return {
        status: error instanceof ChannelAuthError ? 403 : 502,
        message: error instanceof Error ? error.message : '飞书应用凭证验证失败',
      }
    }

    saveSecretToDisk({
      ...secret,
      feishu: {
        enabled: true,
        apiBase,
        appId,
        appSecret,
        allowedOpenIds,
      },
    })
    await startFeishuRuntimeIfEnabled()
    return { status: 200, overview: overview() }
  }

  async function removeFeishu(): Promise<void> {
    await stopFeishuRuntime()
    runtime.feishu.lastConnectedAt = null
    runtime.feishu.lastMessageAt = null
    runtime.feishu.lastError = null
    deleteCursor('feishu:paired')
    saveSecretToDisk({
      ...secret,
      feishu: {
        enabled: false,
        appId: '',
        appSecret: '',
        apiBase: DEFAULT_FEISHU_API_BASE,
        allowedOpenIds: [],
      },
    })
  }

  async function startup(): Promise<void> {
    if (shuttingDown || !db.open) return
    const orphaned = db
      .prepare("SELECT id, turnId FROM channel_inbox WHERE state='running'")
      .all() as { id: string; turnId: string | null }[]
    for (const item of orphaned) {
      const turnDone = Boolean(item.turnId && chat.get(item.turnId)?.state === 'done')
      db.prepare('UPDATE channel_inbox SET state=?, turnId=? WHERE id=?').run(
        'queued',
        turnDone ? item.turnId : null,
        item.id,
      )
    }
    await Promise.all([
      startTelegramRuntimeIfEnabled(),
      startFeishuRuntimeIfEnabled(),
    ])
    await drainInbox()
    await flushDeferred()
  }

  async function waitForIdle(): Promise<void> {
    if (drainingPromise) {
      await drainingPromise
    }
  }

  async function shutdown(): Promise<void> {
    shuttingDown = true
    clearInterval(deferredTimer)
    unsubscribeMainDelivery()
    await Promise.allSettled([stopTelegramRuntime(), stopFeishuRuntime()])
    if (drainingPromise) {
      await drainingPromise.catch(() => {})
    }
  }

  return {
    overview,
    rotatePairingCode,
    testTelegram,
    configureTelegram,
    removeTelegram,
    testFeishu,
    configureFeishu,
    removeFeishu,
    enqueueInbound,
    drainInbox,
    flushDeferred,
    waitForIdle,
    startup,
    shutdown,
  }
}

export type ChannelService = ReturnType<typeof openChannels>
