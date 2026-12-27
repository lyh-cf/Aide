import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { ArtifactRef, MAIN_TOPIC_ID, MediaRef } from '@aide/contracts'
import { assertSafeModelText, containsSecret, isSecretFailure, SECRET_TRIPWIRE, sensitiveFileName, trackSecrets } from '../../inference-guard.js'
import { collectForbiddenSecrets } from '../account/index.js'
import type { ArtifactService } from '../artifacts/index.js'
import type { AttachmentService } from '../attachments/index.js'
import { formatClarificationForChannel, type Chat, type MainDeliveryEvent } from '../chat/index.js'
import { nextAllowedDeliveryAt, type NotificationService } from '../notifications/index.js'
import {
  createFeishuTokenProvider,
  deliverFeishuContent,
  downloadFeishuResource,
  extractFeishuMessagePayload,
  fetchFeishuWsEndpoint,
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
  defaultPromptForInboundMedia,
  saveStreamedDownloadToAttachments,
  streamResponseToTempFile,
  type ChannelInboxPayload,
  type StreamedDownloadFile,
} from './shared.js'
import { deliverTelegramContent, downloadTelegramFile } from './telegram.js'
import { openPairing } from './pairing.js'
import { openConnections } from './connections.js'

export { chunkOutboundText } from './markdown.js'
export {
  ChannelAuthError,
  ChannelUpstreamError,
  PBBP2_METHOD_CONTROL,
  PBBP2_METHOD_DATA,
  decodePbbp2Frame,
  decodePbbp2PayloadJson,
  decodePbbp2PayloadText,
  deliverFeishuContent,
  deliverTelegramContent,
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

const DeferredDeliveryItem = z.object({
  id: z.string(),
  deliverAt: z.number(),
  text: z.string(),
  artifacts: z.array(ArtifactRef),
})
type DeferredDeliveryItem = z.infer<typeof DeferredDeliveryItem>
type InboxPayload = ChannelInboxPayload & { secretBlocked?: boolean }
const blockedInbox: InboxPayload = { text: '[REDACTED_SECRET]', media: [], secretBlocked: true }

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

export function openChannels(db: Database.Database, home: string, chat: Chat, options: ChannelsOptions) {
  const nowFn = options.clock ?? Date.now
  const downloadTempDir = join(home, 'cache', 'channel-downloads')
  mkdirSync(downloadTempDir, { recursive: true, mode: 0o700 })

  let shuttingDown = false
  let drainingPromise: Promise<void> | null = null

  const pairing = openPairing(db, home, nowFn, (channel, id) => {
    runtime[channel].lastMessageAt = nowFn()
    void deliverReplyToChannel(channel, id, { text: '已完成主人配对，后续私聊消息将与桌面主对话实时同步。' }).catch(() => {})
  })
  const { readCursor, writeCursor, deleteCursor, bumpProgress } = pairing
  const {
    runtime,
    startTelegramRuntimeIfEnabled,
    stopTelegramRuntime,
    startFeishuRuntimeIfEnabled,
    stopFeishuRuntime,
    overview,
    testTelegram,
    configureTelegram,
    removeTelegram,
    testFeishu,
    configureFeishu,
    removeFeishu,
  } = openConnections(db, pairing, nowFn, () => shuttingDown, options, enqueueInbound)

  function rotatePairingCode() {
    pairing.rotatePairingCode()
    return overview()
  }

  function protectInbound(payload: InboxPayload, secrets: readonly string[] = collectForbiddenSecrets(home)): InboxPayload {
    if (payload.secretBlocked || containsSecret(payload.text, secrets)) return blockedInbox
    const imageName = payload.resolvedImageId && options.attachments.find(payload.resolvedImageId)?.name
    if ((imageName && sensitiveFileName(imageName, secrets)) ||
        payload.media.some(item => sensitiveFileName(item.fileName, secrets)) ||
        payload.resolvedFiles?.some(file => sensitiveFileName(file.name, secrets))) return blockedInbox
    return payload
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
        `INSERT OR IGNORE INTO channel_inbound_dedup(
           id, channel, externalMessageId, senderId, chatId, payload, state, turnId, createdAt
         ) VALUES(?, ?, ?, ?, ?, ?, 'queued', NULL, ?)`,
      )
      .run(randomUUID(), channel, entry.externalMessageId, entry.senderId, entry.chatId, JSON.stringify(protectInbound(entry.payload)), now)
    if (!inserted.changes) return false
    runtime[channel].lastMessageAt = now
    void drainInbox()
    return true
  }

  async function resolvePayloadMedia(payload: ChannelInboxPayload, refresh: () => readonly string[]): Promise<InboxPayload> {
    const checkName = (name: string) => assertSafeModelText(name, refresh())
    let imageId: string | undefined
    const files: MediaRef[] = []
    for (const item of payload.media) {
      let downloaded: StreamedDownloadFile
      let name = item.fileName
      if (item.kind === 'telegram_file') {
        if (!pairing.secret.telegram.botToken) {
          throw new ChannelUpstreamError('Telegram Bot Token 未配置，无法下载入站媒体')
        }
        const file = await downloadTelegramFile({
          apiBase: pairing.secret.telegram.apiBase,
          botToken: pairing.secret.telegram.botToken,
          fileId: item.fileId,
          tempDir: downloadTempDir,
          fetchImpl: options.fetchImpl,
          checkName,
        })
        if (item.asVisionImage || !name) name = file.filePath.split('/').pop() || name
        downloaded = file
      } else {
        const tokenProvider = ensureFeishuTokenProvider()
        if (!tokenProvider) throw new ChannelUpstreamError('飞书凭证未配置，无法下载入站媒体')
        downloaded = await downloadFeishuResource({
          apiBase: pairing.secret.feishu.apiBase,
          getToken: (sig) => tokenProvider.getToken(sig),
          messageId: item.messageId,
          resourceKey: item.resourceKey,
          resourceType: item.resourceType,
          tempDir: downloadTempDir,
          fetchImpl: options.fetchImpl,
        })
      }
      const saved = await saveStreamedDownloadToAttachments(
        options.attachments, downloaded, name, item.mimeHint ?? downloaded.contentType,
        item.asVisionImage ? (item.kind === 'telegram_file' ? 'image/jpeg' : 'image/png') : 'text/plain', checkName,
      )
      if (!saved) continue
      checkName(saved.name)
      if (item.asVisionImage && saved.type.startsWith('image/') && !imageId) imageId = saved.id
      else files.push(MediaRef.parse({
        id: saved.id, name: saved.name, mime: saved.type, size: saved.bytes, sha256: saved.digest,
      }))
    }
    return protectInbound({ ...payload, resolvedImageId: imageId, resolvedFiles: files }, refresh())
  }

  function ensureFeishuTokenProvider() {
    if (!pairing.secret.feishu.appId || !pairing.secret.feishu.appSecret) return null
    if (!runtime.feishu.tokenProvider) {
      runtime.feishu.tokenProvider = createFeishuTokenProvider({
        apiBase: pairing.secret.feishu.apiBase,
        appId: pairing.secret.feishu.appId,
        appSecret: pairing.secret.feishu.appSecret,
        fetchImpl: options.fetchImpl,
        clock: nowFn,
      })
    }
    return runtime.feishu.tokenProvider
  }

  async function deliverReplyToChannel(
    channel: 'telegram' | 'feishu',
    recipientId: string,
    reply: { text: string; plainText?: boolean; artifacts?: readonly ArtifactRef[] },
  ) {
    if (!reply.text.trim() && !reply.artifacts?.length) return
    const content = { ...reply, artifactService: options.artifacts, fetchImpl: options.fetchImpl }
    if (channel === 'telegram') {
      if (!pairing.secret.telegram.botToken) return
      await deliverTelegramContent({
        apiBase: pairing.secret.telegram.apiBase,
        botToken: pairing.secret.telegram.botToken,
        chatId: recipientId,
        ...content,
      })
      return
    }
    const tokenProvider = ensureFeishuTokenProvider()
    if (!tokenProvider) return
    await deliverFeishuContent({
      apiBase: pairing.secret.feishu.apiBase,
      getToken: (sig) => tokenProvider.getToken(sig),
      openId: recipientId,
      ...content,
    })
  }

  function claimNextQueuedInboxRow(): ChannelInboxRow | null {
    if (!db.open || shuttingDown) return null
    return db
      .transaction((): ChannelInboxRow | null => {
        const next = db
          .prepare("SELECT * FROM channel_inbound_dedup WHERE state='queued' ORDER BY createdAt ASC, rowid ASC LIMIT 1")
          .get() as ChannelInboxRow | undefined
        if (!next) return null
        const claimed = db
          .prepare("UPDATE channel_inbound_dedup SET state='running' WHERE id=? AND state='queued'")
          .run(next.id)
        return claimed.changes ? { ...next, state: 'running' } : null
      })
      .immediate()
  }

  async function askInbound(row: ChannelInboxRow, payload: ChannelInboxPayload) {
    const { resolvedImageId: imageId, resolvedFiles: files = [] } = payload
    const question = (payload.text.trim() || defaultPromptForInboundMedia(Boolean(imageId), files)).slice(0, 16_000)
    if (!question) {
      if (db.open) db.prepare("UPDATE channel_inbound_dedup SET state='done' WHERE id=?").run(row.id)
      return
    }
    return chat.askAndWait(
      {
        id: randomUUID(), topic: MAIN_TOPIC_ID, question,
        ...(imageId ? { image: { id: imageId, mode: 'vision' as const } } : {}),
        ...(files.length > 0 ? { files } : {}),
      },
      {
        sourceChannel: row.channel,
        unattended: true,
        onTurnInserted: (insertedId) => {
          db.prepare('UPDATE channel_inbound_dedup SET turnId=? WHERE id=?').run(insertedId, row.id)
        },
      },
    )
  }

  async function processInboxRow(row: ChannelInboxRow): Promise<void> {
    let settledTurn = row.turnId ? chat.get(row.turnId) : undefined
    let payload: InboxPayload | undefined
    try {
      payload = JSON.parse(row.payload)
    } catch {}
    if (typeof payload?.text !== 'string' || !Array.isArray(payload.media)) {
      payload = { text: '', media: [] }
      db.prepare('UPDATE channel_inbound_dedup SET payload=? WHERE id=?').run(JSON.stringify(payload), row.id)
    }
    const secrets = trackSecrets(() => collectForbiddenSecrets(home))
    try {
      payload = settledTurn?.failure?.message === SECRET_TRIPWIRE ? blockedInbox : protectInbound(payload, secrets.refresh())
      if (!settledTurn && payload.media.length && !payload.resolvedImageId && !payload.resolvedFiles?.length) {
        payload = await resolvePayloadMedia(payload, secrets.refresh)
        if (!db.open) return
        db.prepare('UPDATE channel_inbound_dedup SET payload=? WHERE id=?').run(JSON.stringify(payload), row.id)
      }
    } catch (cause) {
      if (!isSecretFailure(cause)) throw cause
      payload = blockedInbox
    }
    if (!payload.secretBlocked && settledTurn?.state !== 'done' && !settledTurn?.stopped) {
      const result = settledTurn ? await chat.retryAndWait(settledTurn.id) : await askInbound(row, payload)
      if (!result) return
      if (result.status === 422) {
        await deliverReplyToChannel(row.channel, row.chatId, {
          text: 'Aide 尚未连接主对话模型，请先在桌面端「设置 → 模型服务」完成模型配置。',
        }).catch(() => {})
        if (db.open) {
          db.prepare("UPDATE channel_inbound_dedup SET state='failed' WHERE id=?").run(row.id)
        }
        return
      }

      settledTurn = result.turn
    }

    if (payload.secretBlocked || settledTurn?.failure?.message === SECRET_TRIPWIRE) {
      db.prepare('UPDATE channel_inbound_dedup SET payload=? WHERE id=?').run(JSON.stringify(blockedInbox), row.id)
      await deliverReplyToChannel(row.channel, row.chatId, { text: SECRET_TRIPWIRE, plainText: true })
      if (db.open) db.prepare("UPDATE channel_inbound_dedup SET state='done' WHERE id=?").run(row.id)
      return
    }

    if (!settledTurn) {
      if (db.open) {
        db.prepare("UPDATE channel_inbound_dedup SET state='failed' WHERE id=?").run(row.id)
      }
      return
    }

    const card = !settledTurn.stopped && settledTurn.clarification?.status === 'pending' ? settledTurn.clarification : null
    let answerText =
      (settledTurn.stopped && '本轮回答已在工作台手动停止。') ||
      (settledTurn.state === 'done' && settledTurn.answer.trim() && settledTurn.answer) ||
      (settledTurn.artifacts.length > 0
        ? `已生成产物：${settledTurn.artifacts.map((a) => a.title).join('、')}`
        : settledTurn.failure?.message
          ? `本轮处理未完成：${settledTurn.failure.message}`
          : '')
    if (!answerText && settledTurn.state !== 'done')
      answerText = '本轮回答因输出过长或连接中断未能完整生成，请缩小范围或重试一次。'

    await deliverReplyToChannel(row.channel, row.chatId, card
      ? { text: formatClarificationForChannel(card), plainText: true }
      : { text: answerText, artifacts: settledTurn.stopped ? [] : settledTurn.artifacts })

    if (db.open) {
      db.prepare("UPDATE channel_inbound_dedup SET state='done', turnId=? WHERE id=?").run(settledTurn.id, row.id)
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
          const message = error instanceof Error ? error.message : '处理入站消息失败'
          runtime[next.channel].lastError = message
          if (db.open) {
            db.prepare("UPDATE channel_inbound_dedup SET state='failed' WHERE id=?").run(next.id)
          }
        }
      }
    })().finally(() => {
      if (drainingPromise === job) {
        drainingPromise = null
      }
      if (db.open && !shuttingDown && db.prepare("SELECT 1 FROM channel_inbound_dedup WHERE state='queued' LIMIT 1").get()) {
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

  async function broadcastProactiveToPairedChannels(text: string, artifacts: readonly ArtifactRef[]) {
    const tasks: Promise<void>[] = []

    if (
      pairing.secret.telegram.enabled &&
      pairing.secret.telegram.botToken &&
      pairing.secret.telegram.allowedChatIds.length > 0
    ) {
      for (const chatId of pairing.secret.telegram.allowedChatIds) {
        tasks.push(
          deliverTelegramContent({
            apiBase: pairing.secret.telegram.apiBase,
            botToken: pairing.secret.telegram.botToken,
            chatId,
            text,
            artifacts,
            artifactService: options.artifacts,
            fetchImpl: options.fetchImpl,
          }).catch((err) => {
            runtime.telegram.lastError = err instanceof Error ? err.message : 'Telegram 主动推送失败'
          }),
        )
      }
    }

    const feishuTokens = ensureFeishuTokenProvider()
    if (pairing.secret.feishu.enabled && feishuTokens && pairing.secret.feishu.allowedOpenIds.length > 0) {
      for (const openId of pairing.secret.feishu.allowedOpenIds) {
        tasks.push(
          deliverFeishuContent({
            apiBase: pairing.secret.feishu.apiBase,
            getToken: (sig) => feishuTokens.getToken(sig),
            openId,
            proactive: true,
            text,
            artifacts,
            artifactService: options.artifacts,
            fetchImpl: options.fetchImpl,
          }).catch((err) => {
            runtime.feishu.lastError = err instanceof Error ? err.message : '飞书主动推送失败'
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
    if (!delivery.backgroundJobId && (delivery.sourceChannel === 'telegram' || delivery.sourceChannel === 'feishu')) {
      return
    }
    if (!delivery.delegationId && !delivery.backgroundJobId) return
    const bodyText = delivery.answer.trim() ? delivery.answer : ''
    if (!bodyText && delivery.artifacts.length === 0) return
    const heading = delivery.question.trim() ? `【${delivery.question.trim()}】\n\n` : ''
    const combinedText = `${heading}${bodyText || `已生成产物：${delivery.artifacts.map((a) => a.title).join('、')}`}`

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

  const unsubscribeMainDelivery = chat.onMainDelivery((delivery) => handleMainDelivery(delivery))

  const deferredTimer = setInterval(() => {
    void flushDeferred().catch(() => {})
  }, 5_000)
  deferredTimer.unref?.()

  async function startup(): Promise<void> {
    if (shuttingDown || !db.open) return
    db.exec(`UPDATE channel_inbound_dedup SET state='queued',
      turnId=(SELECT id FROM turns WHERE id=channel_inbound_dedup.turnId) WHERE state='running'`)
    await Promise.all([startTelegramRuntimeIfEnabled(), startFeishuRuntimeIfEnabled()])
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
