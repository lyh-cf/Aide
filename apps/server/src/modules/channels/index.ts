import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { ArtifactRef, isRasterImage, MAIN_TOPIC_ID, MediaRef } from '@aide/contracts'
import { drainWithin } from '../../drain.js'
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

function replyForTurn(turn: NonNullable<ReturnType<Chat['get']>>): z.infer<typeof InboxReply> {
  if (turn.stopped) return { text: '本轮回答已在工作台手动停止。', artifacts: [] }
  if (turn.failure?.message === SECRET_TRIPWIRE) return { text: SECRET_TRIPWIRE, plainText: true }
  if (turn.state === 'done' && turn.clarification?.status === 'pending')
    return { text: formatClarificationForChannel(turn.clarification), plainText: true }
  const artifacts = turn.artifacts
  const titles = artifacts.length ? '已生成产物：' + artifacts.map(a => a.title).join('、') : ''
  if (turn.state === 'done') return { text: turn.answer.trim() ? turn.answer : titles, artifacts }
  const notice = turn.failure?.message ? '本轮处理未完成：' + turn.failure.message
    : '本轮回答因输出过长或连接中断未能完整生成，请缩小范围或重试一次。'
  return { text: titles ? '本轮回答中断。' + (turn.failure?.message ?? '') + '\n' + titles : notice, artifacts }
}

type ChannelInboxRow = {
  id: string
  arrival: number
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

  let started = false
  const lastAdmission = db.prepare('SELECT COALESCE(MAX(rowid),0) FROM channel_inbound_dedup').pluck()
  let restoredThrough = Number(lastAdmission.get())
  let shuttingDown = false
  const deadline = new AbortController()
  const channelFetch: typeof fetch = async (url, init) => {
    const signal = init?.signal ? AbortSignal.any([init.signal, deadline.signal]) : deadline.signal
    signal.throwIfAborted()
    const response = await (options.fetchImpl ?? fetch)(url, { ...init, signal })
    deadline.signal.throwIfAborted()
    return response
  }
  let drainingPromise: Promise<void> | null = null
  let activeInboxId: string | null = null
  let wakeRequested = false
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
    configureTelegram: saveTelegram,
    removeTelegram,
    testFeishu,
    configureFeishu: saveFeishu,
    removeFeishu,
  } = openConnections(db, pairing, nowFn, () => shuttingDown, options,
    (channel, entry) => admitInbound(channel, entry) !== 'closed')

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

  function admitInbound(
    channel: 'telegram' | 'feishu',
    entry: {
      externalMessageId: string
      senderId: string
      chatId: string
      payload: ChannelInboxPayload
    },
  ): 'closed' | 'duplicate' | 'inserted' {
    if (!db.open || shuttingDown || !chat.accepting()) return 'closed'
    const now = nowFn()
    const id = randomUUID()
    const payload = protectInbound(entry.payload)
    const inserted = db
      .prepare(
        `INSERT INTO channel_inbound_dedup(
           id, channel, externalMessageId, senderId, chatId, payload, state, turnId, createdAt
         ) VALUES(?, ?, ?, ?, ?, ?, 'queued', NULL, ?)
         ON CONFLICT(channel,externalMessageId) DO NOTHING`,
      )
      .run(id, channel, entry.externalMessageId, entry.senderId, entry.chatId, JSON.stringify(payload), now)
    if (!inserted.changes) {
      const state = db.prepare('SELECT state FROM channel_inbound_dedup WHERE channel=? AND externalMessageId=?')
        .pluck().get(channel, entry.externalMessageId)
      if (!state) throw Error('通道消息未写入收件箱')
      if (state === 'queued') wakeInbox(channel)
      return 'duplicate'
    }
    runtime[channel].lastMessageAt = now
    if (drainingPromise && !payload.media.length) promoteReadyText()
    wakeInbox(channel)
    return 'inserted'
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
          fetchImpl: channelFetch,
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
          fetchImpl: channelFetch,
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
      if (!db.open || deadline.signal.aborted) break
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
        fetchImpl: channelFetch,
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
      return channelFetch(url, init)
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

  const binding = db.prepare<[string], Pick<ChannelInboxRow, 'channel' | 'senderId' | 'chatId' | 'replyJson'> & { turnGeneration: number }>(
    `SELECT channel,senderId,chatId,replyJson,turnGeneration FROM channel_inbound_dedup i
      WHERE turnId=? AND state IN ('queued','running')
        AND turnGeneration=COALESCE((SELECT generation FROM turn_output WHERE turn_id=i.turnId),0)`)
  function access(id: string) {
    const row = binding.get(id)
    if (!row || row.replyJson !== null) return 'allow' as const
    if (pairing.missingCredentials(row.channel)) return 'defer' as const
    const recipient = row.channel === 'telegram' ? row.chatId : row.senderId
    return pairing.recipients(row.channel)?.includes(recipient) ? 'allow' as const : 'deny' as const
  }

  chat.bindInbox({
    access,
    rejectInTx(id) {
      db.prepare(`UPDATE channel_inbound_dedup SET state='failed',lastError='通道已停用或收件人未获授权',retryAt=0
        WHERE turnId=? AND state IN ('queued','running') AND replyJson IS NULL`).run(id)
    },
    snapshotInTx(id) {
      const row = binding.get(id)
      if (!row || row.replyJson !== null) return
      const turn = chat.get(id)
      if (!turn || turn.state === 'writing' || row.turnGeneration !== turn.generation) return
      const saved = db.prepare(`UPDATE channel_inbound_dedup SET replyJson=? WHERE turnId=? AND replyJson IS NULL
        AND state IN ('queued','running') AND turnGeneration=?`).run(JSON.stringify(replyForTurn(turn)), id, turn.generation)
      if (!saved.changes) throw Error('入站回信快照未提交')
    },
    recover(id) {
      if (access(id) !== 'allow' || chat.get(id)?.failure?.message === SECRET_TRIPWIRE) return
      // retryAndWait reserves the original slot synchronously, even if registration needs backoff.
      void chat.retryAndWait(id).catch(() => console.error('通道对话恢复失败'))
    },
    wake() {
      if (started && !shuttingDown && !activeInboxId) void drainInbox().catch(() => console.error('收件箱处理失败'))
    },
  })

  function claimNextQueuedInboxRow(woken?: string): ChannelInboxRow | null {
    if (!db.open || deadline.signal.aborted) return null
    return db
      .transaction((): ChannelInboxRow | null => {
        const next = db
          .prepare("SELECT rowid AS arrival,* FROM channel_inbound_dedup WHERE state='queued' ORDER BY createdAt ASC, rowid ASC LIMIT 1")
          .get() as ChannelInboxRow | undefined
        if (!next || pairing.missingCredentials(next.channel)) return null
        if (!next.turnId && next.arrival <= restoredThrough && !chat.modelConfigured()) return null
        if (next.turnId && !next.replyJson && chat.awaitingConfiguration(next.turnId)) return null
        // During the grace period only finish replies to previously admitted turns. Do not start a retry.
        if ((shuttingDown || !chat.accepting()) && (!next.turnId || next.retryAt > 0)) return null
        if (next.retryAt > nowFn() && next.id !== woken) return next
        const claimed = db
          .prepare("UPDATE channel_inbound_dedup SET state='running' WHERE id=? AND state='queued'")
          .run(next.id)
        if (!claimed.changes) throw Error('收件箱领取未提交')
        return { ...next, state: 'running' }
      })
      .immediate()
  }

  function inboundRequest(row: Pick<ChannelInboxRow, 'id' | 'channel'>, payload: ChannelInboxPayload) {
    const { resolvedImageId: imageId, resolvedFiles: files = [] } = payload
    const question = (payload.text.trim() || defaultPromptForInboundMedia(Boolean(imageId), files)).slice(0, 16_000)
    if (!question) return
    return [
      {
        id: randomUUID(), topic: MAIN_TOPIC_ID, question,
        ...(imageId ? { image: { id: imageId, mode: 'vision' as const } } : {}),
        ...(files.length > 0 ? { files } : {}),
      },
      {
        sourceChannel: row.channel,
        unattended: true,
        onTurnInserted: (insertedId: string) => {
          const linked = db.prepare(`UPDATE channel_inbound_dedup SET turnId=?,turnGeneration=0
            WHERE id=? AND state IN ('queued','running') AND turnId IS NULL`).run(insertedId, row.id)
          if (!linked.changes) throw Error('入站消息未绑定对话')
        },
      },
    ] as const
  }

  // Only a contiguous prefix can join the topic. Stop at the first download or authorization boundary.
  const firstUnbound = db.prepare<[], ChannelInboxRow>(`SELECT rowid AS arrival,* FROM channel_inbound_dedup
    WHERE turnId IS NULL AND state IN ('queued','running') ORDER BY createdAt,rowid LIMIT 1`)
  function promoteReadyText() {
    if (!chat.accepting() || shuttingDown || !chat.modelConfigured()) return
    try {
      for (;;) {
        const row = firstUnbound.get()
        if (!row || row.state !== 'queued' || row.retryAt > nowFn()) return
        const payload = protectInbound(JSON.parse(row.payload))
        if (payload.secretBlocked || payload.media.length) return
        requireRecipient(row.channel, row.channel === 'telegram' ? row.chatId : row.senderId)
        const request = inboundRequest(row, payload)
        if (!request || chat.ask(...request) !== 202) return
      }
    } catch {
      // The durable row remains unbound. The normal serial worker owns errors and retries.
    }
  }

  async function deliverInboxReply(row: ChannelInboxRow, recipient: string, reply: z.infer<typeof InboxReply>) {
    await deliverReplyToChannel(row.channel, recipient, {
      ...reply,
      progress: {
        receiptsJson: row.receiptsJson,
        confirm: keys => {
          deadline.signal.throwIfAborted()
          db.prepare('UPDATE channel_inbound_dedup SET receiptsJson=? WHERE id=?').run(keys, row.id)
        },
      },
    })
    if (db.open && !deadline.signal.aborted) db.prepare(`UPDATE channel_inbound_dedup SET state='done',retryAt=0,lastError=NULL,replyJson=NULL
      WHERE id=?`).run(row.id)
  }

  async function processInboxRow(row: ChannelInboxRow): Promise<void | 'deferred'> {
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
    // Startup has already registered any recovery attempt. Delivery never starts a second one.
    if (settledTurn?.state === 'writing' || settledTurn?.state === 'interrupted')
      settledTurn = await chat.waitForTurn(settledTurn.id)
    if (!db.open || deadline.signal.aborted) return
    if (settledTurn?.state === 'writing' || (!row.turnId && shuttingDown)) {
      if (chat.accepting() && !shuttingDown && row.turnId && !chat.awaitingConfiguration(row.turnId))
        throw new ChannelUpstreamError('关联对话尚未结算')
      requeue(row.id)
      return 'deferred'
    }
    if (!payload.secretBlocked && !row.turnId) {
      requireRecipient(row.channel, recipient)
      const request = inboundRequest(row, payload)
      if (!request) {
        db.prepare("UPDATE channel_inbound_dedup SET state='done' WHERE id=?").run(row.id)
        return
      }
      // askAndWait commits the binding synchronously. Promote waiting text before yielding to Web.
      const answer = chat.askAndWait(...request)
      promoteReadyText()
      const result = await answer
      if (!db.open || deadline.signal.aborted) return
      if (result.status === 503) {
        if (chat.accepting() && !shuttingDown && !chat.awaitingConfiguration(request[0].id))
          throw new ChannelUpstreamError('对话暂时不可用')
        requeue(row.id)
        return 'deferred'
      }
      if (result.status === 422) {
        if (row.arrival <= restoredThrough && !chat.modelConfigured()) {
          requeue(row.id)
          return 'deferred'
        }
        await deliverReplyToChannel(row.channel, recipient, {
          text: 'Aide 尚未连接主对话模型，请先在桌面端「设置 → 模型服务」完成模型配置。',
        }).catch(() => {})
        throw Error('主对话模型未配置')
      }

      settledTurn = result.turn
    }

    // The chat deadline can expire first. A forced interruption has no committed reply
    // and must stay bound for startup recovery, even while the transport is still live.
    if (!chat.accepting() && settledTurn?.state === 'interrupted' && !settledTurn.stopped &&
        !binding.get(settledTurn.id)?.replyJson) {
      requeue(row.id)
      return 'deferred'
    }

    if (payload.secretBlocked || settledTurn?.failure?.message === SECRET_TRIPWIRE) {
      db.prepare('UPDATE channel_inbound_dedup SET payload=? WHERE id=?').run(JSON.stringify(blockedInbox), row.id)
      await deliverReplyToChannel(row.channel, recipient, { text: SECRET_TRIPWIRE, plainText: true })
      if (db.open) db.prepare("UPDATE channel_inbound_dedup SET state='done',retryAt=0,lastError=NULL WHERE id=?").run(row.id)
      return
    }

    if (!settledTurn) throw Error('入站消息未完成')

    requireRecipient(row.channel, recipient)
    const snapshot = db.prepare(`UPDATE channel_inbound_dedup SET replyJson=COALESCE(replyJson,?)
      WHERE id=? AND state='running' AND turnId=? AND (replyJson IS NOT NULL OR turnGeneration=?) RETURNING replyJson`).pluck()
      .get(JSON.stringify(replyForTurn(settledTurn)), row.id, settledTurn.id, settledTurn.generation) as string | undefined
    if (snapshot) await deliverInboxReply(row, recipient, InboxReply.parse(JSON.parse(snapshot)))
    else if (db.prepare("SELECT 1 FROM channel_inbound_dedup WHERE id=? AND state='running'").get(row.id))
      throw Error('入站消息关联的对话代次已改变')
  }

  function requeue(id: string) {
    db.prepare("UPDATE channel_inbound_dedup SET state='queued' WHERE id=? AND state='running'").run(id)
  }

  function wakeInbox(channel: ChannelInboxRow['channel']) {
    void drainInbox().catch(() => { runtime[channel].lastError = '收件箱处理失败' })
  }

  async function waitBeforeRetry(ms: number) {
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, ms)
      cancelRetry = () => { clearTimeout(timer); resolve() }
    })
    cancelRetry = undefined
  }

  function drainInbox(): Promise<void> {
    if (drainingPromise) {
      wakeRequested = true
      return drainingPromise
    }
    if (shuttingDown || !db.open) return Promise.resolve()
    // Admit ready text before yielding to a subsequent Web request. Media still waits for durable pointers.
    const job = (async () => {
      let woken: string | undefined
      let claimBackoff = 50
      while (db.open && !deadline.signal.aborted) {
        wakeRequested = false
        let next: ChannelInboxRow | null
        try {
          next = claimNextQueuedInboxRow(woken)
          claimBackoff = 50
        } catch {
          if (shuttingDown || !db.open) break
          await waitBeforeRetry(claimBackoff)
          if (shuttingDown) break
          claimBackoff = Math.min(2000, claimBackoff * 2)
          continue
        }
        if (!next) break
        if (next.state === 'queued') {
          await waitBeforeRetry(next.retryAt - nowFn())
          if (shuttingDown) break
          woken = next.id
          continue
        }
        woken = undefined
        activeInboxId = next.id
        try {
          if (await processInboxRow(next) === 'deferred') break
        } catch (error) {
          if (!db.open || deadline.signal.aborted) break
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
    })().finally(() => {
      drainingPromise = null
      // Close the gap between the last empty claim and cleanup without spinning on database errors.
      if (wakeRequested && db.open && !shuttingDown && chat.accepting())
        void drainInbox().catch(() => console.error('收件箱处理失败'))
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
    if (!started) restoredThrough = Number(lastAdmission.get())
    outbox.recover()
    db.prepare("UPDATE channel_inbound_dedup SET state='queued' WHERE state='running' AND id IS NOT ?").run(activeInboxId)
    chat.resumeQueued()
    started = true
    await Promise.all([startTelegramRuntimeIfEnabled(), startFeishuRuntimeIfEnabled()])
    await Promise.all([drainInbox(), flushDeferred()])
  })

  async function waitForIdle(): Promise<void> {
    do {
      if (drainingPromise) await drainingPromise
      await outbox.waitForIdle()
    } while (drainingPromise)
  }

  async function shutdown(timeoutMs = 3000): Promise<void> {
    shuttingDown = true
    cancelRetry?.()
    clearInterval(deferredTimer)
    unsubscribeMainDelivery()
    const tasks = [stopTelegramRuntime(), stopFeishuRuntime(), waitForIdle()]
    if (!await drainWithin(tasks, timeoutMs)) {
      deadline.abort()
      outbox.interrupt()
      if (db.open && activeInboxId) requeue(activeInboxId)
    }
  }

  return {
    overview,
    rotatePairingCode,
    testTelegram,
    async configureTelegram(input: Parameters<typeof saveTelegram>[0]) {
      const result = await saveTelegram(input)
      if (result.status === 200 && started && !shuttingDown) chat.resumeQueued()
      return result
    },
    async removeTelegram() {
      await removeTelegram()
      outbox.revoke('telegram')
      if (started && !shuttingDown) chat.resumeQueued()
    },
    testFeishu,
    async configureFeishu(input: Parameters<typeof saveFeishu>[0]) {
      const result = await saveFeishu(input)
      if (result.status === 200 && started && !shuttingDown) chat.resumeQueued()
      return result
    },
    async removeFeishu() {
      await removeFeishu()
      outbox.revoke('feishu')
      if (started && !shuttingDown) chat.resumeQueued()
    },
    enqueueInbound(...args: Parameters<typeof admitInbound>) {
      return admitInbound(...args) === 'inserted'
    },
    drainInbox,
    flushDeferred,
    waitForIdle,
    startup,
    shutdown,
  }
}

export type ChannelService = ReturnType<typeof openChannels>
