import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_ATTACHMENT_BYTES, type ArtifactRef, type ChannelRuntimeState } from '@aide/contracts'
import type { ArtifactService } from '../artifacts/index.js'
import {
  ChannelAuthError,
  ChannelUpstreamError,
  ChannelFormatError,
  channelFetch,
  channelTransportError,
  deliverParts,
  numericCode,
  streamResponseToTempFile,
  type ChannelInboxPayload,
  type DeliveryProgress,
  type InboundMediaDescriptor,
  type StreamedDownloadFile,
} from './shared.js'

import { telegramMessages } from './markdown.js'

type TelegramApiEnvelope<T> = {
  ok?: boolean
  result?: T
  error_code?: number
  description?: string
}

type TelegramPhotoSize = {
  file_id: string
  width?: number
  height?: number
  file_size?: number
}

type TelegramMessageObject = {
  message_id?: number | string
  text?: string
  caption?: string
  from?: {
    id?: number | string
    is_bot?: boolean
    username?: string
  }
  chat?: {
    id?: number | string
    type?: string
  }
  photo?: TelegramPhotoSize[]
  document?: {
    file_id?: string
    file_name?: string
    mime_type?: string
  }
  video?: {
    file_id?: string
    file_name?: string
    mime_type?: string
  }
  audio?: {
    file_id?: string
    file_name?: string
    mime_type?: string
  }
  voice?: {
    file_id?: string
    mime_type?: string
  }
}

type TelegramUpdate = {
  update_id: number
  message?: TelegramMessageObject
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function callTelegramJson<T>(input: {
  apiBase: string
  botToken: string
  method: string
  body?: Record<string, unknown>
  fetchImpl?: typeof fetch
  signal?: AbortSignal
  timeoutMs?: number
}): Promise<T> {
  const fetchFn = input.fetchImpl ?? fetch
  const timeout = AbortSignal.timeout(input.timeoutMs ?? 25_000)
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout
  let response: Response
  try {
    response = await fetchFn(`${input.apiBase}/bot${input.botToken}/${input.method}`, {
      method: input.body ? 'POST' : 'GET',
      signal,
      headers: input.body ? { 'Content-Type': 'application/json' } : undefined,
      body: input.body ? JSON.stringify(input.body) : undefined,
    })
  } catch (error) {
    if (input.signal?.aborted) throw error
    throw channelTransportError(error, timeout.aborted ? '连接 Telegram 服务超时' : '无法连接 Telegram 服务，请检查网络或代理配置')
  }
  const text = await response.text().catch(() => { throw new ChannelUpstreamError('Telegram 响应中断') })
  let parsed: TelegramApiEnvelope<T> | null = null
  try {
    parsed = JSON.parse(text) as TelegramApiEnvelope<T>
  } catch {
    parsed = null
  }
  if (
    response.status === 401 ||
    response.status === 404 ||
    parsed?.error_code === 401 ||
    parsed?.error_code === 404
  ) {
    throw new ChannelAuthError(parsed?.description || 'Telegram Bot Token 无效或被拒绝')
  }
  if (response.status === 400 && /can(?:not|'t) parse (?:message )?entit|invalid (?:message )?entit|entity (?:offset|length|bounds|ends)|can't find end of the entity/i.test(parsed?.description ?? '')) {
    throw new ChannelFormatError(parsed?.description)
  }
  if (response.status !== 200 || parsed?.ok !== true || parsed.result == null) {
    throw new ChannelUpstreamError(
      parsed?.description || `Telegram 接口 ${input.method} 返回 HTTP ${response.status}`,
      response.status === 200 ? numericCode(parsed?.error_code) : response.status,
    )
  }
  return parsed.result
}

export async function validateTelegramBot(input: {
  apiBase: string
  botToken: string
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}): Promise<{ botId: string; username: string }> {
  const me = await callTelegramJson<{
    id: number | string
    is_bot?: boolean
    username?: string
    first_name?: string
  }>({
    apiBase: input.apiBase,
    botToken: input.botToken,
    method: 'getMe',
    fetchImpl: input.fetchImpl,
    signal: input.signal,
    timeoutMs: 12_000,
  })
  const rawName = (me.username ?? '').trim().replace(/^@/, '')
  const username = rawName ? `@${rawName}` : (me.first_name?.trim() || `bot_${me.id}`)
  return {
    botId: String(me.id),
    username,
  }
}

export async function downloadTelegramFile(input: {
  apiBase: string
  botToken: string
  fileId: string
  checkName?: (name: string) => void
  tempDir?: string
  maxBytes?: number
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}): Promise<StreamedDownloadFile & { filePath: string }> {
  const fetchFn = channelFetch(input.fetchImpl)
  const fileInfo = await callTelegramJson<{ file_path?: string; file_size?: number }>({
    apiBase: input.apiBase,
    botToken: input.botToken,
    method: 'getFile',
    body: { file_id: input.fileId },
    fetchImpl: fetchFn,
    signal: input.signal,
    timeoutMs: 15_000,
  })
  if (typeof fileInfo.file_size === 'number' && fileInfo.file_size > (input.maxBytes ?? MAX_ATTACHMENT_BYTES)) {
    throw new ChannelUpstreamError('Telegram 附件超过 256 MiB 上限', 413)
  }
  const filePath = (fileInfo.file_path ?? '').trim().replace(/^\/+/, '')
  if (!filePath) {
    throw new ChannelUpstreamError('Telegram getFile 未返回有效文件路径')
  }
  input.checkName?.(filePath)
  const timeout = AbortSignal.timeout(60_000)
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout
  const response = await fetchFn(`${input.apiBase}/file/bot${input.botToken}/${filePath}`, {
    method: 'GET',
    signal,
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new ChannelUpstreamError(`下载 Telegram 媒体失败（HTTP ${response.status}）`, response.status)
  }
  const streamed = await streamResponseToTempFile({
    response,
    tempDir: input.tempDir ?? join(tmpdir(), 'aide-channel-downloads'),
    maxBytes: input.maxBytes ?? MAX_ATTACHMENT_BYTES,
    overLimitMessage: 'Telegram 附件超过 256 MiB 上限',
    signal,
  })
  return {
    ...streamed,
    filePath,
  }
}

export async function deliverTelegramContent(input: {
  apiBase: string
  botToken: string
  chatId: string
  text: string
  plainText?: boolean
  artifacts?: readonly ArtifactRef[]
  artifactService?: ArtifactService
  progress?: DeliveryProgress
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}): Promise<void> {
  const fetchFn = channelFetch(input.fetchImpl)
  const render = (text: string) => telegramMessages(text, input.plainText)
  return deliverParts(input, 50, render, async ({ text, entities, fallback }) => {
    const send = (rich: boolean) => callTelegramJson({
      apiBase: input.apiBase,
      botToken: input.botToken,
      method: 'sendMessage',
      body: { chat_id: input.chatId, ...(rich ? { text, entities } : { text: fallback }) },
      fetchImpl: fetchFn,
      signal: input.signal,
      timeoutMs: 20_000,
    })
    try {
      await send(entities.length > 0)
    } catch (error) {
      if (!entities.length || !(error instanceof ChannelFormatError)) throw error
      input.progress?.beforePart?.()
      await send(false)
    }
  }, async (ref, payload, bytes) => {
    const baseMime =
      payload.mimeType.split(';')[0]!.trim().toLowerCase() || 'application/octet-stream'
    const isImage = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(baseMime)
    const method = isImage ? 'sendPhoto' : 'sendDocument'
    const fieldName = isImage ? 'photo' : 'document'
    const caption = isImage
      ? `${ref.title}${ref.summary ? `\n${ref.summary}` : ''}`.slice(0, 900)
      : `${ref.title} (v${ref.version})${ref.summary ? `\n${ref.summary}` : ''}`.slice(0, 900)

    const form = new FormData()
    form.set('chat_id', input.chatId)
    form.set('caption', caption)
    form.set(fieldName, new Blob([bytes], { type: baseMime }), payload.filename)

    const timeout = AbortSignal.timeout(45_000)
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout
    const response = await fetchFn(`${input.apiBase}/bot${input.botToken}/${method}`, {
      method: 'POST',
      signal,
      body: form,
    })
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {})
      throw new ChannelUpstreamError(`Telegram ${method} 投递产物失败（HTTP ${response.status}）`, response.status)
    }
    const parsed = (await response.json().catch(() => null)) as TelegramApiEnvelope<unknown> | null
    if (parsed?.ok !== true || parsed.result == null) {
      throw new ChannelUpstreamError(parsed?.description || `Telegram ${method} 投递产物被拒绝`, numericCode(parsed?.error_code))
    }
  })
}

function pickLargestPhoto(photos: readonly TelegramPhotoSize[]): TelegramPhotoSize | null {
  if (!photos.length) return null
  let best = photos[0]!
  let bestScore = best.file_size ?? (best.width ?? 0) * (best.height ?? 0)
  for (let i = 1; i < photos.length; i++) {
    const candidate = photos[i]!
    const score = candidate.file_size ?? (candidate.width ?? 0) * (candidate.height ?? 0)
    if (score >= bestScore) {
      best = candidate
      bestScore = score
    }
  }
  return best
}

function extractTelegramMedia(msg: TelegramMessageObject): InboundMediaDescriptor[] {
  const media: InboundMediaDescriptor[] = []
  const msgTag = String(msg.message_id ?? Date.now())
  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    const largest = pickLargestPhoto(msg.photo)
    if (largest?.file_id) {
      media.push({
        kind: 'telegram_file',
        fileId: String(largest.file_id),
        fileName: `telegram-photo-${msgTag}.jpg`,
        mimeHint: 'image/jpeg',
        asVisionImage: true,
      })
    }
  }
  if (msg.document?.file_id) {
    const rawName = (msg.document.file_name ?? '').trim() || `telegram-document-${msgTag}.txt`
    media.push({
      kind: 'telegram_file',
      fileId: String(msg.document.file_id),
      fileName: rawName,
      mimeHint: msg.document.mime_type ?? null,
      asVisionImage: false,
    })
  }
  if (msg.video?.file_id) {
    const rawName = (msg.video.file_name ?? '').trim() || `telegram-video-${msgTag}.mp4`
    media.push({
      kind: 'telegram_file',
      fileId: String(msg.video.file_id),
      fileName: rawName,
      mimeHint: msg.video.mime_type ?? 'video/mp4',
      asVisionImage: false,
    })
  }
  if (msg.audio?.file_id) {
    const rawName = (msg.audio.file_name ?? '').trim() || `telegram-audio-${msgTag}.mp3`
    media.push({
      kind: 'telegram_file',
      fileId: String(msg.audio.file_id),
      fileName: rawName,
      mimeHint: msg.audio.mime_type ?? 'audio/mpeg',
      asVisionImage: false,
    })
  }
  if (msg.voice?.file_id) {
    media.push({
      kind: 'telegram_file',
      fileId: String(msg.voice.file_id),
      fileName: `telegram-voice-${msgTag}.ogg`,
      mimeHint: msg.voice.mime_type ?? 'audio/ogg',
      asVisionImage: false,
    })
  }
  return media
}

export function startTelegramLongPolling(options: {
  apiBase: string
  botToken: string
  pollTimeoutSeconds?: number
  retryDelayMs?: number
  fetchImpl?: typeof fetch
  getOffset: () => number
  setOffset: (offset: number) => void | Promise<void>
  authorizeChat: (
    chatId: string,
    chatType: string,
    payload: ChannelInboxPayload,
  ) => { status: 'allow'; payload: ChannelInboxPayload } | { status: 'paired_only' | 'reject' }
  onVerified: (username: string) => void
  onState: (state: ChannelRuntimeState, error: string | null) => void
  onInbound: (entry: {
    externalMessageId: string
    senderId: string
    chatId: string
    payload: ChannelInboxPayload
  }) => void | Promise<void>
}) {
  const controller = new AbortController()
  const pollTimeoutSeconds = options.pollTimeoutSeconds ?? 15
  const retryDelayMs = options.retryDelayMs ?? 1_500

  const loopPromise = (async () => {
    options.onState('connecting', null)
    let nextOffset = options.getOffset()
    let verified = false

    while (!controller.signal.aborted) {
      try {
        if (!verified) {
          const me = await validateTelegramBot({
            apiBase: options.apiBase,
            botToken: options.botToken,
            fetchImpl: options.fetchImpl,
            signal: controller.signal,
          })
          if (controller.signal.aborted) break
          verified = true
          options.onVerified(me.username)
          options.onState('online', null)
        }

        const updates = await callTelegramJson<TelegramUpdate[]>({
          apiBase: options.apiBase,
          botToken: options.botToken,
          method: 'getUpdates',
          body: {
            offset: nextOffset,
            timeout: pollTimeoutSeconds,
            allowed_updates: ['message'],
          },
          fetchImpl: options.fetchImpl,
          signal: controller.signal,
          timeoutMs: (pollTimeoutSeconds + 15) * 1_000,
        })
        if (controller.signal.aborted) break
        options.onState('online', null)

        for (const update of updates) {
          if (!update || typeof update.update_id !== 'number') continue
          const msg = update.message
          if (msg && !msg.from?.is_bot && msg.chat?.id !== undefined) {
            const chatId = String(msg.chat.id)
            const chatType = String(msg.chat.type ?? '')
            const senderId = String(msg.from?.id ?? chatId)
            const text = String(msg.text ?? msg.caption ?? '').trim()
            const media = extractTelegramMedia(msg)
            if (text || media.length > 0) {
              const auth = options.authorizeChat(chatId, chatType, { text, media })
              if (auth.status === 'allow') {
                const externalMessageId =
                  msg.message_id !== undefined
                    ? `${chatId}:${msg.message_id}`
                    : `update:${update.update_id}`
                await options.onInbound({
                  externalMessageId,
                  senderId,
                  chatId,
                  payload: auth.payload,
                })
              }
            }
          }
          if (update.update_id + 1 > nextOffset) {
            await options.setOffset(update.update_id + 1)
            nextOffset = update.update_id + 1
          }
        }
      } catch (error) {
        if (controller.signal.aborted) break
        const message =
          error instanceof Error ? error.message : 'Telegram 长轮询连接异常'
        options.onState('error', message)
        if (error instanceof ChannelAuthError) {
          verified = false
        }
        await abortableSleep(retryDelayMs, controller.signal)
      }
    }
  })()

  return {
    async stop() {
      controller.abort()
      await loopPromise.catch(() => {})
    },
  }
}
