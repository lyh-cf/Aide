import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Ask, ArtifactRef, isRasterImage, MAIN_TOPIC_ID, MediaRef } from '@aide/contracts'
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
import {
  admitIm, completeBatchInTx, InboxWriteError, openImInbox, pendingOwner, rejectInTx, requeueClaimedInTx,
  type ImBatch, type ImRow as ChannelInboxRow,
} from '../inbox/index.js'
import { enqueueDirectedInTx } from '../outbox/index.js'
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
type OutboundReply = { text: string; plainText?: boolean; artifacts?: readonly ArtifactRef[] }

function replyForTurn(turn: NonNullable<ReturnType<Chat['get']>>): OutboundReply {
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

export type ChannelsOptions = {
  attachments: AttachmentService
  artifacts?: ArtifactService
  notifications?: NotificationService
  fetchImpl?: typeof fetch
  createWebSocket?: (url: string) => WebSocket
  clock?: () => number
  imDebounceMs?: number
  imMaxDebounceMs?: number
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
  const lastAdmission = db.prepare('SELECT COALESCE(MAX(seq),0) FROM event_inbox').pluck()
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
  const debounce = options.imDebounceMs ?? (options.clock ? 0 : 700)
  const inbox = openImInbox(db, {
    debounce,
    max: options.imMaxDebounceMs ?? 1400,
    inspect: raw => protectInbound(parsePayload(raw)),
  })
  let dispatched: Promise<void> | undefined
  let dispatchInserted = false
  let cancelDebounce: (() => void) | undefined
  let wakeRequested = false
  let cancelRetry: (() => void) | undefined
  let startingOutbox: Set<Promise<unknown>> | undefined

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
    (channel, entry) => admitInbound(channel, entry, true) !== 'closed')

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

  function parsePayload(raw: string): InboxPayload {
    const value = JSON.parse(raw)
    return typeof value?.text === 'string' && Array.isArray(value.media) ? value : { text: '', media: [] }
  }

  function admitInbound(
    channel: 'telegram' | 'feishu',
    entry: {
      externalMessageId: string
      senderId: string
      chatId: string
      payload: ChannelInboxPayload
    },
    protocol = false,
  ): 'closed' | 'duplicate' | 'inserted' {
    if (!db.open || shuttingDown || !chat.accepting()) return 'closed'
    const now = nowFn()
    const payload = protectInbound(entry.payload)
    const inserted = db.transaction(()=>{
      if(!admitIm(db,channel,entry,JSON.stringify(payload),now)) return false
      if(!payload.media.length && chat.correlateDeferred({channel,senderId:entry.senderId,chatId:entry.chatId},payload.text))
        db.prepare("UPDATE event_inbox SET state='done',finished_at=? WHERE dedupe_key=?").run(now,channel+':'+entry.externalMessageId)
      return true
    }).immediate()
    if (inserted) runtime[channel].lastMessageAt = now
    const wake = (added: boolean) => {
      if (!db.open || shuttingDown) return
      if (added) cancelDebounce?.()
      if (drainingPromise && !debounce) tryPromote()
      wakeInbox(channel)
    }
    if (protocol) {
      // Let the protocol finish the ACK / durable cursor before starting any consumer work.
      dispatchInserted ||= inserted
      dispatched ??= new Promise<void>(resolve => setImmediate(() => {
        dispatched = undefined
        const added = dispatchInserted
        dispatchInserted = false
        try { wake(added) } finally { resolve() }
      }))
    } else wake(inserted)
    return inserted ? 'inserted' : 'duplicate'
  }

  class MediaSaveError extends ChannelUpstreamError {}

  async function resolvePayloadMedia(row: ChannelInboxRow, payload: InboxPayload, refresh: () => readonly string[]): Promise<InboxPayload> {
    const checkName = (name: string) => assertSafeModelText(name, refresh())
    let imageId = payload.resolvedImageId
    const files = [...(payload.resolvedFiles ?? [])]
    const start = payload.resolvedCount ?? 0
    const image = imageId && options.attachments.find(imageId)
    if (start > payload.media.length || start !== files.length + Number(Boolean(imageId)) ||
        (imageId && (!image || !isRasterImage(image.type))) ||
        files.some(file => !file.sha256 || options.attachments.find(file.id)?.digest !== file.sha256)) throw new MediaSaveError()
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
      ).catch(cause => { if (isSecretFailure(cause)) throw cause; throw new MediaSaveError() })
      deadline.signal.throwIfAborted()
      requireRecipient(row.channel, row.channel === 'telegram' ? row.chatId : row.senderId)
      if (!saved || options.attachments.find(saved.id)?.digest !== saved.digest) throw new MediaSaveError()
      {
        checkName(saved.name)
        if (item.asVisionImage && isRasterImage(saved.type) && !imageId) imageId = saved.id
        else files.push(MediaRef.parse({
          id: saved.id, name: saved.name, mime: saved.type, size: saved.bytes, sha256: saved.digest,
        }))
      }
      payload = protectInbound({ ...payload, resolvedImageId: imageId, resolvedFiles: files, resolvedCount: index + 1 }, refresh())
      if (!db.open || deadline.signal.aborted) break
      inbox.savePayload(row, payload)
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
      reply.progress?.beforePart?.()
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

  function access(id: string) {
    const row = pendingOwner(db, id)
    if (!row) return 'allow' as const
    if (pairing.missingCredentials(row.channel)) return 'defer' as const
    const recipient = row.channel === 'telegram' ? row.chatId : row.senderId
    return pairing.recipients(row.channel)?.includes(recipient) ? 'allow' as const : 'deny' as const
  }

  function commitImReplyInTx(owner: ChannelInboxRow, reply: OutboundReply, deliveryId: string) {
    const now = nowFn()
    if (reply.text.trim() || reply.artifacts?.length) {
      const recipient = owner.channel === 'telegram' ? owner.chatId : owner.senderId
      enqueueDirectedInTx(db, owner.channel, recipient, {
        kind: 'im_reply', dedupeKey: deliveryId, body: reply.text,
        plainText: reply.plainText, artifacts: reply.artifacts, onTime: true,
      }, now)
    }
    completeBatchInTx(db, owner, now)
  }

  function wakeOutbox() {
    if (!db.open || deadline.signal.aborted) return
    const job = flushDeferred().catch(() => {})
    startingOutbox?.add(job)
  }

  chat.bindInbox({
    access,
    flushReadyImBeforeWeb() {
      promoteReadyText()
      cancelDebounce?.()
    },
    rejectInTx(id) { rejectInTx(db, id, nowFn()) },
    enqueueReplyInTx(id) {
      const row = pendingOwner(db, id)
      if (!row) return
      const turn = chat.get(id)
      if (!turn || turn.state === 'writing' || row.turnGeneration !== turn.generation) return
      commitImReplyInTx(row, replyForTurn(turn), `im_reply:${id}:${turn.generation}`)
      if (inbox.active?.turnId !== id) queueMicrotask(wakeOutbox)
    },
    enqueueBroadcastInTx(deliveryId, text, onTime, meta) {
      return outbox.enqueueInTx(deliveryId, text, [], onTime, meta ?? { kind: 'system' })
    },
    wakeOutbox,
    recover(id) {
      if (access(id) !== 'allow' || chat.get(id)?.failure?.message === SECRET_TRIPWIRE) return
      void chat.retryAndWait(id).catch(() => console.error('通道对话恢复失败'))
    },
    wake() {
      if (started && !shuttingDown && !inbox.active) void drainInbox().catch(() => console.error('收件箱处理失败'))
    },
  })

  const claimNext = db.transaction((woken?: string) => {
    const next = inbox.next()
    if (!next || pairing.missingCredentials(next.channel)) return
    if (!next.turnId && next.arrival <= restoredThrough && !chat.modelConfigured()) return
    if (next.turnId && chat.awaitingConfiguration(next.turnId)) return
    if ((shuttingDown || !chat.accepting()) && (!next.turnId || next.retryAt > 0)) return
    const now = nowFn()
    const readyAt = Math.max(next.retryAt, next.availableAt > next.createdAt ? next.availableAt : 0)
    if (readyAt > now && next.id !== woken)
      return { wait: readyAt - now, key: next.id, debounce: false }
    const batch = inbox.select(next)
    const key = 'window:' + batch.ids.at(-1)
    if (!next.batchId && batch.deadline > now && key !== woken)
      return { wait: Math.min(debounce, batch.deadline - now), key, debounce: true }
    return inbox.claimInTx(batch, now)
  })

  function inboundRequest(batch: ImBatch, payload: ChannelInboxPayload) {
    const { resolvedImageId: imageId, resolvedFiles: files = [] } = payload
    const question = batch.text || defaultPromptForInboundMedia(Boolean(imageId), files)
    if (!question) return
    const input = Ask.parse({
      id: randomUUID(), topic: MAIN_TOPIC_ID, question,
      ...(imageId ? { image: { id: imageId, mode: 'vision' } } : {}),
      ...(files.length > 0 ? { files } : {}),
    })
    return [input, {
      sourceChannel: batch.owner.channel, unattended: true,
      onTurnInserted: (turnId: string) => inbox.bind(batch, turnId),
    }] as const
  }

  // A busy transport can pre-admit text. On a write fault the durable head remains first.
  // Web uses the throwing path so its own admission cannot pass a failed binding.
  function tryPromote() {
    try { promoteReadyText() } catch { wakeRequested = true }
  }
  function promoteReadyText() {
    if (!chat.accepting() || shuttingDown || !chat.modelConfigured()) return
    for (;;) {
      const row = inbox.unbound()
      if (!row || row.retryAt > nowFn() || pairing.missingCredentials(row.channel) ||
          (row.availableAt > row.createdAt && row.availableAt > nowFn())) return
      const recipient = row.channel === 'telegram' ? row.chatId : row.senderId
      if (!pairing.recipients(row.channel)?.includes(recipient)) return
      const batch = inbox.select(row)
      if (batch.blocked || batch.media || !batch.text) return
      if (row.state !== 'pending') throw new InboxWriteError('前一批消息尚未准入')
      if (!Ask.shape.question.safeParse(batch.text).success) return
      const request = inboundRequest(batch, parsePayload(row.payload))
      if (!request || chat.ask(...request) !== 202) return
    }
  }

  // Retry only the local commit. Never return to the network after a successful send.
  async function finishClaim(...args: Parameters<typeof inbox.finish>) {
    for (let ms = 50; db.open && !deadline.signal.aborted; ms = Math.min(2000, ms * 2)) {
      try {
        inbox.finish(...args)
        return
      } catch (cause) {
        if (!(cause instanceof InboxWriteError) || shuttingDown) throw cause
        await waitBeforeRetry(ms)
      }
    }
  }

  async function processInboxRow(batch: ImBatch): Promise<void | 'deferred'> {
    const row = batch.owner
    const recipient = row.channel === 'telegram' ? row.chatId : row.senderId
    requireRecipient(row.channel, recipient)
    let settledTurn = row.turnId ? chat.get(row.turnId) : undefined
    if (row.turnId && !settledTurn) throw Error('入站消息关联的对话已删除')
    let payload = parsePayload(row.payload)
    const secrets = trackSecrets(() => collectForbiddenSecrets(home))
    try {
      payload = batch.blocked || settledTurn?.failure?.message === SECRET_TRIPWIRE
        ? blockedInbox : protectInbound(payload, secrets.refresh())
      if (!settledTurn && payload.media.length) {
        payload = await resolvePayloadMedia(row, payload, secrets.refresh)
        if (!inbox.current(row)) return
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
      await finishClaim(row, nowFn(), 'release')
      return 'deferred'
    }
    if (!payload.secretBlocked && !row.turnId) {
      requireRecipient(row.channel, recipient)
      const request = inboundRequest(batch, payload)
      if (!request) {
        await finishClaim(row, nowFn())
        return
      }
      // askAndWait commits the binding synchronously. Promote waiting text before yielding to Web.
      const answer = chat.askAndWait(...request)
      if (batch.media) tryPromote()
      const result = await answer
      if (!db.open || deadline.signal.aborted) return
      if (result.status === 503) {
        if (chat.accepting() && !shuttingDown && !chat.awaitingConfiguration(request[0].id))
          throw new ChannelUpstreamError('对话暂时不可用')
        await finishClaim(row, nowFn(), 'release')
        return 'deferred'
      }
      if (result.status === 422) {
        if (row.arrival <= restoredThrough && !chat.modelConfigured()) {
          await finishClaim(row, nowFn(), 'release')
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
        inbox.current(row)) {
      await finishClaim(row, nowFn(), 'release')
      return 'deferred'
    }

    if (payload.secretBlocked || settledTurn?.failure?.message === SECRET_TRIPWIRE) {
      if (inbox.current(row)) inbox.savePayload(row, blockedInbox)
      const key = settledTurn ? `im_reply:${settledTurn.id}:${settledTurn.generation}` : `im_reply:inbox:${row.id}`
      db.transaction(() => {
        const owner = inbox.current(row)
        if (!owner) return
        commitImReplyInTx(owner, { text: SECRET_TRIPWIRE, plainText: true }, key)
      }).immediate()
      await flushDeferred().catch(() => {})
      return
    }
    if (!settledTurn) throw Error('入站消息未完成')
    requireRecipient(row.channel, recipient)
    const turn = settledTurn
    db.transaction(() => {
      const owner = inbox.current(row)
      if (!owner) return
      if (owner.turnId !== turn.id || owner.turnGeneration !== turn.generation) throw Error('入站消息关联的对话代次已改变')
      commitImReplyInTx(owner, replyForTurn(turn), `im_reply:${turn.id}:${turn.generation}`)
    }).immediate()
    await flushDeferred().catch(() => {})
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

  async function waitForWindow(ms: number) {
    return new Promise<boolean>(resolve => {
      const timer = setTimeout(() => { cancelDebounce = undefined; resolve(true) }, ms)
      cancelDebounce = () => {
        clearTimeout(timer)
        cancelDebounce = undefined
        resolve(false)
      }
    })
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
      let writeBackoff = 50
      while (db.open && !deadline.signal.aborted) {
        wakeRequested = false
        let next: ReturnType<typeof claimNext>
        try {
          next = claimNext.immediate(woken)
          claimBackoff = 50
        } catch {
          if (shuttingDown || !db.open) break
          await waitBeforeRetry(claimBackoff)
          if (shuttingDown) break
          claimBackoff = Math.min(2000, claimBackoff * 2)
          continue
        }
        if (!next) break
        if ('wait' in next) {
          if (next.debounce) woken = await waitForWindow(next.wait) ? next.key : undefined
          else {
            await waitBeforeRetry(next.wait)
            woken = next.key
          }
          if (shuttingDown) break
          continue
        }
        woken = undefined
        const row = next.owner
        inbox.activate(row)
        try {
          if (await processInboxRow(next) === 'deferred') break
          writeBackoff = 50
        } catch (error) {
          if (!db.open || deadline.signal.aborted) break
          if (error instanceof InboxWriteError) {
            await finishClaim(row, nowFn(), 'release')
            if (shuttingDown) break
            await waitBeforeRetry(writeBackoff)
            if (shuttingDown) break
            writeBackoff = Math.min(2000, writeBackoff * 2)
            continue
          }
          const { retryable, message } = channelFailure(error)
          const attempts = row.attempts + 1
          if (error instanceof MediaSaveError && attempts >= 3) {
            await finishClaim(row, nowFn(), 'release')
            wakeRequested = false
            break
          }
          const retryAt = retryable && attempts < 3 ? nowFn() + 150 * 2 ** (attempts - 1) : 0
          await finishClaim(row, nowFn(), { message, retryAt })
          runtime[row.channel].lastError = message
        } finally {
          inbox.activate()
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
    closed: () => deadline.signal.aborted,
    notifications: options.notifications,
    deliver: deliverReplyToChannel,
    onError: (channel, message) => { runtime[channel].lastError = message },
  })
  const { flushDeferred } = outbox

  function queueMainDelivery(delivery: MainDeliveryEvent) {
    if (!db.open || delivery.memoryDisabled || (delivery.topic ?? MAIN_TOPIC_ID) !== MAIN_TOPIC_ID) return
    if (!delivery.backgroundJobId && (delivery.sourceChannel === 'telegram' || delivery.sourceChannel === 'feishu')) {
      return
    }
    if (!delivery.delegationId && !delivery.backgroundJobId && !delivery.timerId) return
    const bodyText = delivery.answer.trim() ? delivery.answer : ''
    if (!bodyText && delivery.artifacts.length === 0) return
    const heading = delivery.question.trim() ? `【${delivery.question.trim()}】\n\n` : ''
    const combinedText = `${heading}${bodyText || `已生成产物：${delivery.artifacts.map((a) => a.title).join('、')}`}`

    const onTime = !delivery.recurring && (delivery.onTime ?? delivery.recurring === false)
    if (!outbox.enqueueInTx(delivery.turnId, combinedText, delivery.artifacts, onTime, {
      kind: delivery.backgroundJobId ? 'sandbox' : delivery.timerId ? 'timer' : 'task',
      delegation: delivery.backgroundJobId ? null : delivery.delegationId, timerId: delivery.timerId,
      topic: delivery.topic, memoryDisabled: delivery.memoryDisabled, significance: delivery.significance,
    }))
      throw Error('通道消息入队失败')
  }

  deliveryBindings.get(chat.onMainDeliveryInTx)?.()
  const unbindDelivery = chat.onMainDeliveryInTx(queueMainDelivery)
  const unbindAlert = chat.onHealthAlertInTx(({ dedupeKey, title, body, delegation }) => {
    if (!outbox.enqueueInTx(dedupeKey, `【${title}】\n\n${body}`, [], false, { kind: 'alert', delegation })) throw Error('巡检告警入队失败')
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
    db.transaction(() => requeueClaimedInTx(db, inbox.active?.id)).immediate()
    const starting = new Set<Promise<unknown>>()
    startingOutbox = starting
    try {
      chat.resumeQueued()
      started = true
      await Promise.all([startTelegramRuntimeIfEnabled(), startFeishuRuntimeIfEnabled()])
      await Promise.all([drainInbox(), flushDeferred()])
      if (starting.size) await Promise.all([...starting])
    } finally {
      if (startingOutbox === starting) startingOutbox = undefined
    }
  })

  async function waitForIdle(): Promise<void> {
    do {
      if (dispatched) await dispatched
      if (drainingPromise) await drainingPromise
      await outbox.waitForIdle()
    } while (drainingPromise || dispatched)
  }

  async function shutdown(timeoutMs = 3000): Promise<void> {
    shuttingDown = true
    cancelDebounce?.()
    cancelRetry?.()
    clearInterval(deferredTimer)
    unsubscribeMainDelivery()
    const tasks = [stopTelegramRuntime(), stopFeishuRuntime(), waitForIdle()]
    if (!await drainWithin(tasks, timeoutMs)) {
      deadline.abort()
      if (db.open && inbox.active) inbox.finish(inbox.active, nowFn(), 'release')
      inbox.activate()
    }
    outbox.interrupt()
  }

  return {
    overview,
    rotatePairingCode,
    testTelegram,
    async configureTelegram(input: Parameters<typeof saveTelegram>[0]) {
      const result = await saveTelegram(input)
      if (result.status === 200 && (input.allowedChatIds !== undefined || input.enabled === false))
        outbox.revoke('telegram', pairing.recipients('telegram') ?? [])
      if (result.status === 200 && started && !shuttingDown) {
        chat.resumeQueued()
        await flushDeferred().catch(() => {})
      }
      return result
    },
    async removeTelegram() {
      outbox.revoke('telegram')
      await removeTelegram()
      outbox.revoke('telegram')
      if (started && !shuttingDown) chat.resumeQueued()
    },
    testFeishu,
    async configureFeishu(input: Parameters<typeof saveFeishu>[0]) {
      const result = await saveFeishu(input)
      if (result.status === 200 && (input.allowedOpenIds !== undefined || input.enabled === false))
        outbox.revoke('feishu', pairing.recipients('feishu') ?? [])
      if (result.status === 200 && started && !shuttingDown) {
        chat.resumeQueued()
        await flushDeferred().catch(() => {})
      }
      return result
    },
    async removeFeishu() {
      outbox.revoke('feishu')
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
