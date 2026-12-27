import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { ArtifactRef, isRasterImage, MAIN_TOPIC_ID, MediaRef } from '@aide/contracts'
import { singleFlight } from '../../single-flight.js'
import { assertSafeModelText, containsSecret, isSecretFailure, SECRET_TRIPWIRE, sensitiveFileName, trackSecrets } from '../../inference-guard.js'
import { collectForbiddenSecrets } from '../account/index.js'
import type { ArtifactService } from '../artifacts/index.js'
import type { AttachmentService } from '../attachments/index.js'
import { formatClarificationForChannel, type Chat, type MainDeliveryEvent } from '../chat/index.js'
import type { NotificationService } from '../notifications/index.js'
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
  channelFailure,
  defaultPromptForInboundMedia,
  saveStreamedDownloadToAttachments,
  streamResponseToTempFile,
  type ChannelInboxPayload,
  type DeliveryProgress,
  type StreamedDownloadFile,
} from './shared.js'
import { deliverTelegramContent, downloadTelegramFile } from './telegram.js'
import { openPairing } from './pairing.js'
import { openConnections } from './connections.js'
import { openOutbox } from './outbox.js'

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

type InboxPayload = ChannelInboxPayload & {
  secretBlocked?: boolean
  resolvedCount?: number
}
const blockedInbox: InboxPayload = { text: '[REDACTED_SECRET]', media: [], secretBlocked: true }
const InboxReply = z.object({
  text: z.string(), plainText: z.boolean().optional(), artifacts: ArtifactRef.array().optional(),
})

type ChannelInboxRow = {
  id: string
  channel: 'feishu' | 'telegram'
  externalMessageId: string
  senderId: string
  chatId: string
  payload: string
  replyJson: string | null
  receiptsJson: string
  state: 'queued' | 'running' | 'done' | 'failed'
  turnId: string | null
  createdAt: number
  attempts: number
  retryAt: number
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

// The producer outlives network shutdown. Chat facades share the runtime's
// registration function, so rebinding also retires the old pairing snapshot.
const deliveryBindings = new WeakMap<Chat['onMainDeliveryInTx'], () => void>()

export function openChannels(db: Database.Database, home: string, chat: Chat, options: ChannelsOptions) {
  const nowFn = options.clock ?? Date.now
  const downloadTempDir = join(home, 'cache', 'channel-downloads')
  mkdirSync(downloadTempDir, { recursive: true, mode: 0o700 })

  let shuttingDown = false
  let drainingPromise: Promise<void> | null = null
  let activeInboxId: string | null = null
  let cancelRetry: (() => void) | undefined

  const pairing = openPairing(db, home, nowFn, (channel, id) => {
    runtime[channel].lastMessageAt = nowFn()
    void deliverReplyToChannel(channel, id, { text: '已完成主人配对，后续私聊消息将与桌面主对话实时同步。' }).catch(() => {})
  })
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

  async function resolvePayloadMedia(id: string, payload: InboxPayload, refresh: () => readonly string[]): Promise<InboxPayload> {
    const checkName = (name: string) => assertSafeModelText(name, refresh())
    let imageId = payload.resolvedImageId
    const files = [...(payload.resolvedFiles ?? [])]
    const start = payload.resolvedCount ?? (imageId || files.length ? payload.media.length : 0)
    for (let index = start; index < payload.media.length; index++) {
      const item = payload.media[index]!
      let downloaded: StreamedDownloadFile
      let name = item.fileName
      if (item.kind === 'telegram_file') {
        if (!pairing.secret.telegram.botToken) {
          throw new ChannelAuthError('Telegram Bot Token 未配置，无法下载入站媒体')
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
        if (!tokenProvider) throw new ChannelAuthError('飞书凭证未配置，无法下载入站媒体')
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
      if (saved) {
        checkName(saved.name)
        if (item.asVisionImage && isRasterImage(saved.type) && !imageId) imageId = saved.id
        else files.push(MediaRef.parse({
          id: saved.id, name: saved.name, mime: saved.type, size: saved.bytes, sha256: saved.digest,
        }))
      }
      payload = protectInbound({ ...payload, resolvedImageId: imageId, resolvedFiles: files, resolvedCount: index + 1 }, refresh())
      if (!db.open) break
      db.prepare('UPDATE channel_inbound_dedup SET payload=? WHERE id=?').run(JSON.stringify(payload), id)
      if (payload.secretBlocked) break
    }
    return payload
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

  function requireRecipient(channel: ChannelInboxRow['channel'], recipientId: string) {
    if (!pairing.recipients(channel)?.includes(recipientId)) throw new ChannelAuthError('通道已停用或收件人未获授权')
  }

  async function deliverReplyToChannel(
    channel: 'telegram' | 'feishu',
    recipientId: string,
    reply: { text: string; plainText?: boolean; proactive?: boolean; artifacts?: readonly ArtifactRef[]; progress?: DeliveryProgress },
  ) {
    if (!reply.text.trim() && !reply.artifacts?.length) return
    requireRecipient(channel, recipientId)
    const fetchImpl: typeof fetch = async (url, init) => {
      requireRecipient(channel, recipientId)
      return (options.fetchImpl ?? fetch)(url, init)
    }
    const content = { ...reply, artifactService: options.artifacts, fetchImpl }
    if (channel === 'telegram') {
      if (!pairing.secret.telegram.botToken) throw new ChannelAuthError('Telegram 未配置')
      await deliverTelegramContent({
        apiBase: pairing.secret.telegram.apiBase,
        botToken: pairing.secret.telegram.botToken,
        chatId: recipientId,
        ...content,
      })
      return
    }
    const tokenProvider = ensureFeishuTokenProvider()
    if (!tokenProvider) throw new ChannelAuthError('飞书未配置')
    await deliverFeishuContent({
      apiBase: pairing.secret.feishu.apiBase,
      getToken: (sig) => tokenProvider.getToken(sig),
      openId: recipientId,
      ...content,
    })
  }

  function claimNextQueuedInboxRow(woken?: string): ChannelInboxRow | null {
    if (!db.open || shuttingDown) return null
    return db
      .transaction((): ChannelInboxRow | null => {
        const next = db
          .prepare("SELECT * FROM channel_inbound_dedup WHERE state='queued' ORDER BY createdAt ASC, rowid ASC LIMIT 1")
          .get() as ChannelInboxRow | undefined
        if (!next) return null
        if (next.retryAt > nowFn() && next.id !== woken) return next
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

  async function deliverInboxReply(row: ChannelInboxRow, recipient: string, reply: z.infer<typeof InboxReply>) {
    await deliverReplyToChannel(row.channel, recipient, {
      ...reply,
      progress: {
        receiptsJson: row.receiptsJson,
        confirm: keys => db.prepare('UPDATE channel_inbound_dedup SET receiptsJson=? WHERE id=?').run(keys, row.id),
      },
    })
    if (db.open) db.prepare(`UPDATE channel_inbound_dedup SET state='done',retryAt=0,lastError=NULL,replyJson=NULL
      WHERE id=?`).run(row.id)
  }

  async function processInboxRow(row: ChannelInboxRow): Promise<void> {
    const recipient = row.channel === 'telegram' ? row.chatId : row.senderId
    requireRecipient(row.channel, recipient)
    if (row.replyJson) {
      if (!row.turnId || !db.prepare('SELECT 1 FROM turns WHERE id=?').get(row.turnId)) throw Error('入站消息关联的对话已删除')
      return deliverInboxReply(row, recipient, InboxReply.parse(JSON.parse(row.replyJson)))
    }
    let settledTurn = row.turnId ? chat.get(row.turnId) : undefined
    if (row.turnId && !settledTurn) throw Error('入站消息关联的对话已删除')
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
      if (!settledTurn && payload.media.length) {
        payload = await resolvePayloadMedia(row.id, payload, secrets.refresh)
        if (!db.open) return
      }
    } catch (cause) {
      if (!isSecretFailure(cause)) throw cause
      payload = blockedInbox
    }
    if (!payload.secretBlocked && settledTurn?.state !== 'done' && !settledTurn?.stopped) {
      requireRecipient(row.channel, recipient)
      const result = settledTurn ? await chat.retryAndWait(settledTurn.id) : await askInbound(row, payload)
      if (!result) return
      if (result.status === 422) {
        await deliverReplyToChannel(row.channel, recipient, {
          text: 'Aide 尚未连接主对话模型，请先在桌面端「设置 → 模型服务」完成模型配置。',
        }).catch(() => {})
        throw Error('主对话模型未配置')
      }

      settledTurn = result.turn
    }

    if (payload.secretBlocked || settledTurn?.failure?.message === SECRET_TRIPWIRE) {
      db.prepare('UPDATE channel_inbound_dedup SET payload=? WHERE id=?').run(JSON.stringify(blockedInbox), row.id)
      await deliverReplyToChannel(row.channel, recipient, { text: SECRET_TRIPWIRE, plainText: true })
      if (db.open) db.prepare("UPDATE channel_inbound_dedup SET state='done',retryAt=0,lastError=NULL WHERE id=?").run(row.id)
      return
    }

    if (!settledTurn) throw Error('入站消息未完成')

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

    const reply = card ? { text: formatClarificationForChannel(card), plainText: true }
      : { text: answerText, artifacts: settledTurn.stopped ? [] : settledTurn.artifacts }
    db.prepare('UPDATE channel_inbound_dedup SET turnId=?,replyJson=? WHERE id=?')
      .run(settledTurn.id, JSON.stringify(reply), row.id)
    await deliverInboxReply(row, recipient, reply)
  }

  function drainInbox(): Promise<void> {
    if (drainingPromise) return drainingPromise
    const job = Promise.resolve().then(async () => {
      let woken: string | undefined
      while (db.open && !shuttingDown) {
        const next = claimNextQueuedInboxRow(woken)
        if (!next) break
        if (next.state === 'queued') {
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, next.retryAt - nowFn())
            cancelRetry = () => { clearTimeout(timer); resolve() }
          })
          cancelRetry = undefined
          woken = next.id
          continue
        }
        woken = undefined
        activeInboxId = next.id
        try {
          await processInboxRow(next)
        } catch (error) {
          if (!db.open) break
          const { retryable, message } = channelFailure(error)
          const attempts = next.attempts + 1
          const retry = retryable && attempts < 3
          const retryAt = retry ? nowFn() + 150 * 2 ** (attempts - 1) : 0
          db.prepare(`UPDATE channel_inbound_dedup SET state=?,attempts=?,retryAt=?,lastError=?,
            replyJson=CASE WHEN ? THEN replyJson END
            WHERE id=? AND state='running'`).run(retry ? 'queued' : 'failed', attempts, retryAt, message, Number(retry), next.id)
          runtime[next.channel].lastError = message
        } finally {
          activeInboxId = null
        }
      }
    }).finally(() => {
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

  const outbox = openOutbox(db, pairing, {
    clock: nowFn,
    closed: () => shuttingDown,
    notifications: options.notifications,
    deliver: deliverReplyToChannel,
    onError: (channel, message) => { runtime[channel].lastError = message },
  })
  const { flushDeferred } = outbox

  function queueMainDelivery(delivery: MainDeliveryEvent) {
    if (!db.open) return
    if (!delivery.backgroundJobId && (delivery.sourceChannel === 'telegram' || delivery.sourceChannel === 'feishu')) {
      return
    }
    if (!delivery.delegationId && !delivery.backgroundJobId) return
    const bodyText = delivery.answer.trim() ? delivery.answer : ''
    if (!bodyText && delivery.artifacts.length === 0) return
    const heading = delivery.question.trim() ? `【${delivery.question.trim()}】\n\n` : ''
    const combinedText = `${heading}${bodyText || `已生成产物：${delivery.artifacts.map((a) => a.title).join('、')}`}`

    const onTime = !delivery.recurring && (delivery.onTime ?? delivery.recurring === false)
    if (!outbox.enqueueInTx(delivery.turnId, combinedText, delivery.artifacts, onTime))
      throw Error('通道消息入队失败')
  }

  deliveryBindings.get(chat.onMainDeliveryInTx)?.()
  const unbindDelivery = chat.onMainDeliveryInTx(queueMainDelivery)
  const unbindAlert = chat.onHealthAlertInTx(({ dedupeKey, title, body }) => {
    if (!outbox.enqueueInTx(dedupeKey, `【${title}】\n\n${body}`, [], false)) throw Error('巡检告警入队失败')
    return () => { void flushDeferred().catch(() => {}) }
  })
  deliveryBindings.set(chat.onMainDeliveryInTx, () => { unbindDelivery(); unbindAlert() })
  const unsubscribeMainDelivery = chat.onMainDelivery(async () => { await flushDeferred() })

  const deferredTimer = setInterval(() => {
    void flushDeferred().catch(() => {})
  }, 5_000)
  deferredTimer.unref?.()

  const startup = singleFlight(async () => {
    if (shuttingDown || !db.open) return
    outbox.recover()
    db.prepare("UPDATE channel_inbound_dedup SET state='queued' WHERE state='running' AND id IS NOT ?").run(activeInboxId)
    await Promise.all([startTelegramRuntimeIfEnabled(), startFeishuRuntimeIfEnabled()])
    await Promise.all([drainInbox(), flushDeferred()])
  })

  async function waitForIdle(): Promise<void> {
    while (drainingPromise) await drainingPromise
    await outbox.waitForIdle()
  }

  async function shutdown(): Promise<void> {
    shuttingDown = true
    cancelRetry?.()
    clearInterval(deferredTimer)
    unsubscribeMainDelivery()
    await Promise.allSettled([stopTelegramRuntime(), stopFeishuRuntime(), outbox.waitForIdle()])
    if (drainingPromise) {
      await drainingPromise.catch(() => {})
    }
  }

  return {
    overview,
    rotatePairingCode,
    testTelegram,
    configureTelegram,
    async removeTelegram() {
      await removeTelegram()
      outbox.revoke('telegram')
    },
    testFeishu,
    configureFeishu,
    async removeFeishu() {
      await removeFeishu()
      outbox.revoke('feishu')
    },
    enqueueInbound,
    drainInbox,
    flushDeferred,
    waitForIdle,
    startup,
    shutdown,
  }
}

export type ChannelService = ReturnType<typeof openChannels>
