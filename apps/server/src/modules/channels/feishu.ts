import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import {
  MAX_ATTACHMENT_BYTES,
  type ArtifactRef,
  type ChannelRuntimeState,
} from '@aide/contracts'
import type { ArtifactService } from '../artifacts/index.js'
import {
  PBBP2_METHOD_CONTROL,
  PBBP2_METHOD_DATA,
  decodePbbp2Frame,
  decodePbbp2PayloadJson,
  encodePbbp2Frame,
  getPbbp2Header,
  type Pbbp2Frame,
} from './pbbp2.js'
import {
  ChannelAuthError,
  ChannelUpstreamError,
  chunkOutboundText,
  readArtifactPayloadBytes,
  streamResponseToTempFile,
  type ChannelInboxPayload,
  type InboundMediaDescriptor,
  type StreamedDownloadFile,
} from './shared.js'

type FeishuTokenResponse = {
  code?: number
  msg?: string
  tenant_access_token?: string
  expire?: number
}

type FeishuWsEndpointResponse = {
  code?: number
  msg?: string
  data?: {
    URL?: string
    ClientConfig?: {
      ReconnectCount?: number
      ReconnectInterval?: number
      ReconnectNonce?: number
      PingInterval?: number
    }
  }
}

type FeishuMessageEventEnvelope = {
  schema?: string
  header?: {
    event_id?: string
    event_type?: string
  }
  event?: {
    type?: string
    sender?: {
      sender_type?: string
      sender_id?: {
        open_id?: string
        user_id?: string
        union_id?: string
      }
    }
    message?: {
      message_id?: string
      chat_id?: string
      chat_type?: string
      message_type?: string
      msg_type?: string
      content?: string
    }
  }
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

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

async function toUint8Array(data: unknown): Promise<Uint8Array | null> {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    return new Uint8Array(await data.arrayBuffer())
  }
  return null
}

export async function validateFeishuApp(input: {
  apiBase: string
  appId: string
  appSecret: string
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}): Promise<{ tenantAccessToken: string; expireSeconds: number }> {
  const fetchFn = input.fetchImpl ?? fetch
  const timeout = AbortSignal.timeout(12_000)
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout
  let response: Response
  try {
    response = await fetchFn(
      `${input.apiBase}/open-apis/auth/v3/tenant_access_token/internal`,
      {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          app_id: input.appId,
          app_secret: input.appSecret,
        }),
      },
    )
  } catch (error) {
    if (input.signal?.aborted) throw error
    if (timeout.aborted) throw new ChannelUpstreamError('连接飞书开放平台超时')
    throw new ChannelUpstreamError('无法连接飞书开放平台，请检查网络或代理配置')
  }
  const parsed = (await response.json().catch(() => null)) as FeishuTokenResponse | null
  if (response.status === 401 || response.status === 403) {
    throw new ChannelAuthError(parsed?.msg || '飞书 App ID 或 App Secret 认证失败')
  }
  if (!response.ok) {
    throw new ChannelUpstreamError(
      parsed?.msg || `飞书鉴权接口返回 HTTP ${response.status}`,
    )
  }
  if (!parsed || parsed.code !== 0 || !parsed.tenant_access_token) {
    throw new ChannelAuthError(parsed?.msg || '飞书 App ID 或 App Secret 无效')
  }
  return {
    tenantAccessToken: parsed.tenant_access_token,
    expireSeconds: typeof parsed.expire === 'number' && parsed.expire > 0 ? parsed.expire : 7200,
  }
}

export function createFeishuTokenProvider(input: {
  apiBase: string
  appId: string
  appSecret: string
  fetchImpl?: typeof fetch
  clock?: () => number
}) {
  const nowFn = input.clock ?? Date.now
  let cached: { token: string; expiresAt: number } | null = null
  let inFlight: Promise<string> | null = null

  return {
    invalidate() {
      cached = null
    },
    async getToken(signal?: AbortSignal): Promise<string> {
      const now = nowFn()
      if (cached && cached.expiresAt > now) {
        return cached.token
      }
      if (inFlight) return inFlight
      const task = validateFeishuApp({
        apiBase: input.apiBase,
        appId: input.appId,
        appSecret: input.appSecret,
        fetchImpl: input.fetchImpl,
        signal,
      })
        .then((res) => {
          const ttlMs = Math.max(30, res.expireSeconds - 120) * 1_000
          cached = {
            token: res.tenantAccessToken,
            expiresAt: nowFn() + ttlMs,
          }
          return res.tenantAccessToken
        })
        .finally(() => {
          if (inFlight === task) inFlight = null
        })
      inFlight = task
      return task
    },
  }
}

export async function fetchFeishuWsEndpoint(input: {
  apiBase: string
  appId: string
  appSecret: string
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}): Promise<{
  wsUrl: string
  pingIntervalSeconds: number
  reconnectIntervalSeconds: number
}> {
  const fetchFn = input.fetchImpl ?? fetch
  const timeout = AbortSignal.timeout(15_000)
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout
  const requestInit: RequestInit = {
    method: 'POST',
    signal,
    headers: {
      'Content-Type': 'application/json',
      locale: 'zh',
    },
    body: JSON.stringify({
      AppID: input.appId,
      AppSecret: input.appSecret,
    }),
  }
  let response: Response
  try {
    response = await fetchFn(`${input.apiBase}/callback/ws/endpoint`, requestInit)
    if (response.status === 404) {
      await response.body?.cancel().catch(() => {})
      response = await fetchFn(`${input.apiBase}/open-apis/callback/ws/endpoint`, requestInit)
    }
  } catch (error) {
    if (input.signal?.aborted) throw error
    throw new ChannelUpstreamError('无法获取飞书长连接节点地址')
  }
  const parsed = (await response.json().catch(() => null)) as FeishuWsEndpointResponse | null
  if (!response.ok || !parsed || parsed.code !== 0 || !parsed.data?.URL) {
    const msg = parsed?.msg || `获取飞书长连接地址失败（HTTP ${response.status}）`
    if (parsed && parsed.code && [10003, 10014, 99991663, 401, 403].includes(parsed.code)) {
      throw new ChannelAuthError(msg)
    }
    throw new ChannelUpstreamError(msg)
  }
  const cfg = parsed.data.ClientConfig
  return {
    wsUrl: parsed.data.URL,
    pingIntervalSeconds:
      typeof cfg?.PingInterval === 'number' && cfg.PingInterval > 0 ? cfg.PingInterval : 120,
    reconnectIntervalSeconds:
      typeof cfg?.ReconnectInterval === 'number' && cfg.ReconnectInterval > 0
        ? cfg.ReconnectInterval
        : 2,
  }
}

export async function downloadFeishuResource(input: {
  apiBase: string
  getToken: (signal?: AbortSignal) => Promise<string>
  messageId: string
  resourceKey: string
  resourceType: 'image' | 'file'
  tempDir?: string
  maxBytes?: number
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}): Promise<StreamedDownloadFile> {
  const fetchFn = input.fetchImpl ?? fetch
  const token = await input.getToken(input.signal)
  const timeout = AbortSignal.timeout(60_000)
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout
  const url = `${input.apiBase}/open-apis/im/v1/messages/${encodeURIComponent(input.messageId)}/resources/${encodeURIComponent(input.resourceKey)}?type=${input.resourceType}`
  const response = await fetchFn(url, {
    method: 'GET',
    signal,
    headers: {
      Authorization: `Bearer ${token}`,
    },
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new ChannelUpstreamError(`下载飞书消息资源失败（HTTP ${response.status}）`)
  }
  return streamResponseToTempFile({
    response,
    tempDir: input.tempDir ?? join(tmpdir(), 'aide-channel-downloads'),
    maxBytes: input.maxBytes ?? MAX_ATTACHMENT_BYTES,
    overLimitMessage: '飞书附件超过 256 MiB 上限',
    signal,
  })
}

function feishuUploadFileType(filename: string): string {
  const ext = /\.([a-zA-Z0-9]{1,10})$/.exec(filename)?.[1]?.toLowerCase() ?? ''
  if (ext === 'pdf') return 'pdf'
  if (ext === 'doc' || ext === 'docx') return 'doc'
  if (ext === 'xls' || ext === 'xlsx') return 'xls'
  if (ext === 'ppt' || ext === 'pptx') return 'ppt'
  if (ext === 'mp4') return 'mp4'
  if (ext === 'opus' || ext === 'ogg') return 'opus'
  return 'stream'
}

export async function deliverFeishuContent(input: {
  apiBase: string
  getToken: (signal?: AbortSignal) => Promise<string>
  openId: string
  text: string
  artifacts?: readonly ArtifactRef[]
  artifactService?: ArtifactService
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}): Promise<void> {
  const fetchFn = input.fetchImpl ?? fetch
  const token = await input.getToken(input.signal)

  async function sendImMessage(msgType: string, contentObj: Record<string, unknown>) {
    const timeout = AbortSignal.timeout(20_000)
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout
    const response = await fetchFn(
      `${input.apiBase}/open-apis/im/v1/messages?receive_id_type=open_id`,
      {
        method: 'POST',
        signal,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          receive_id: input.openId,
          msg_type: msgType,
          content: JSON.stringify(contentObj),
        }),
      },
    )
    const parsed = (await response.json().catch(() => null)) as {
      code?: number
      msg?: string
    } | null
    if (!response.ok || !parsed || parsed.code !== 0) {
      throw new ChannelUpstreamError(
        parsed?.msg || `飞书发送消息失败（HTTP ${response.status}）`,
      )
    }
  }

  const textChunks = chunkOutboundText(input.text, 4000)
  for (const chunk of textChunks) {
    await sendImMessage('text', { text: chunk })
  }

  if (!input.artifacts?.length || !input.artifactService) return

  for (const ref of input.artifacts) {
    const payload = await input.artifactService.download(ref.id, ref.version)
    if (!payload) continue
    const bytes = await readArtifactPayloadBytes(payload)
    const baseMime =
      payload.mimeType.split(';')[0]!.trim().toLowerCase() || 'application/octet-stream'

    const form = new FormData()
    form.set('file_type', feishuUploadFileType(payload.filename))
    form.set('file_name', payload.filename)
    form.set('file', new Blob([bytes], { type: baseMime }), payload.filename)

    const timeout = AbortSignal.timeout(45_000)
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout
    const uploadRes = await fetchFn(`${input.apiBase}/open-apis/im/v1/files`, {
      method: 'POST',
      signal,
      headers: {
        Authorization: `Bearer ${token}`,
      },
      body: form,
    })
    const uploadJson = (await uploadRes.json().catch(() => null)) as {
      code?: number
      msg?: string
      data?: { file_key?: string }
    } | null
    const fileKey = uploadJson?.data?.file_key
    if (!uploadRes.ok || !uploadJson || uploadJson.code !== 0 || !fileKey) {
      throw new ChannelUpstreamError(
        uploadJson?.msg || `飞书上传产物文件失败（HTTP ${uploadRes.status}）`,
      )
    }

    await sendImMessage('file', { file_key: fileKey })
  }
}

function parseFeishuPostObject(raw: Record<string, unknown>, messageId: string): {
  text: string
  media: InboundMediaDescriptor[]
} {
  let postBlock: Record<string, unknown> = raw
  if (!Array.isArray(raw.content)) {
    for (const val of Object.values(raw)) {
      if (val && typeof val === 'object' && Array.isArray((val as { content?: unknown }).content)) {
        postBlock = val as Record<string, unknown>
        break
      }
    }
  }
  const lines: string[] = []
  const media: InboundMediaDescriptor[] = []
  if (typeof postBlock.title === 'string' && postBlock.title.trim()) {
    lines.push(postBlock.title.trim())
  }
  const paragraphs = Array.isArray(postBlock.content) ? postBlock.content : []
  for (const para of paragraphs) {
    if (!Array.isArray(para)) continue
    let line = ''
    for (const node of para) {
      if (!node || typeof node !== 'object') continue
      const item = node as Record<string, unknown>
      const tag = String(item.tag ?? '')
      if ((tag === 'text' || tag === 'a') && typeof item.text === 'string') {
        line += item.text
      } else if (tag === 'img' && typeof item.image_key === 'string' && item.image_key.trim()) {
        media.push({
          kind: 'feishu_resource',
          messageId,
          resourceKey: item.image_key.trim(),
          resourceType: 'image',
          fileName: `feishu-image-${messageId}-${media.length + 1}.png`,
          mimeHint: 'image/png',
          asVisionImage: !media.some((m) => m.asVisionImage),
        })
      } else if (
        (tag === 'media' || tag === 'file') &&
        typeof item.file_key === 'string' &&
        item.file_key.trim()
      ) {
        const name =
          typeof item.file_name === 'string' && item.file_name.trim()
            ? item.file_name.trim()
            : `feishu-media-${messageId}-${media.length + 1}.mp4`
        media.push({
          kind: 'feishu_resource',
          messageId,
          resourceKey: item.file_key.trim(),
          resourceType: 'file',
          fileName: name,
          mimeHint: null,
          asVisionImage: false,
        })
      }
    }
    const cleaned = line.replace(/@_user_\d+\s*/g, '').trim()
    if (cleaned) lines.push(cleaned)
  }
  return {
    text: lines.join('\n').trim(),
    media,
  }
}

export function extractFeishuMessagePayload(
  messageId: string,
  messageType: string,
  rawContent: string,
): ChannelInboxPayload | null {
  let contentObj: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(rawContent)
    if (parsed && typeof parsed === 'object') {
      contentObj = parsed as Record<string, unknown>
    }
  } catch {
    contentObj = {}
  }

  const normalizedType = messageType.trim().toLowerCase()
  if (normalizedType === 'text') {
    const text = String(contentObj.text ?? '')
      .replace(/@_user_\d+\s*/g, '')
      .trim()
    return text ? { text, media: [] } : null
  }

  if (normalizedType === 'post') {
    const parsedPost = parseFeishuPostObject(contentObj, messageId)
    return parsedPost.text || parsedPost.media.length > 0 ? parsedPost : null
  }

  if (normalizedType === 'image') {
    const imageKey = String(contentObj.image_key ?? '').trim()
    if (!imageKey) return null
    return {
      text: '',
      media: [
        {
          kind: 'feishu_resource',
          messageId,
          resourceKey: imageKey,
          resourceType: 'image',
          fileName: `feishu-image-${messageId}.png`,
          mimeHint: 'image/png',
          asVisionImage: true,
        },
      ],
    }
  }

  if (normalizedType === 'file' || normalizedType === 'media' || normalizedType === 'audio') {
    const fileKey = String(contentObj.file_key ?? '').trim()
    if (!fileKey) return null
    const defaultName =
      normalizedType === 'audio'
        ? `feishu-audio-${messageId}.ogg`
        : normalizedType === 'media'
          ? `feishu-video-${messageId}.mp4`
          : `feishu-file-${messageId}.txt`
    const defaultMime =
      normalizedType === 'audio'
        ? 'audio/ogg'
        : normalizedType === 'media'
          ? 'video/mp4'
          : null
    const fileName =
      typeof contentObj.file_name === 'string' && contentObj.file_name.trim()
        ? contentObj.file_name.trim()
        : defaultName
    return {
      text: '',
      media: [
        {
          kind: 'feishu_resource',
          messageId,
          resourceKey: fileKey,
          resourceType: 'file',
          fileName,
          mimeHint: defaultMime,
          asVisionImage: false,
        },
      ],
    }
  }

  return null
}

type FrameAssemblyBuffer = {
  total: number
  parts: (Uint8Array | undefined)[]
  createdAt: number
}

export function startFeishuLongConnection(options: {
  apiBase: string
  appId: string
  appSecret: string
  fetchImpl?: typeof fetch
  createWebSocket?: (url: string) => WebSocket
  retryDelayMs?: number
  authorizeSender: (
    openId: string,
    chatType: string,
    payload: ChannelInboxPayload,
  ) => { status: 'allow'; payload: ChannelInboxPayload } | { status: 'paired_only' | 'reject' }
  onState: (state: ChannelRuntimeState, error: string | null) => void
  onInbound: (entry: {
    externalMessageId: string
    senderId: string
    chatId: string
    payload: ChannelInboxPayload
  }) => void
}) {
  const controller = new AbortController()
  const wsFactory = options.createWebSocket ?? ((url: string) => new WebSocket(url))
  const defaultRetryMs = options.retryDelayMs ?? 1_500
  let activeSocket: WebSocket | null = null
  let nextSeqId = 1n
  const assemblies = new Map<string, FrameAssemblyBuffer>()

  function assemblePayloadJson(frame: Pbbp2Frame): FeishuMessageEventEnvelope | null {
    const sumRaw = Number(getPbbp2Header(frame.headers, 'sum') ?? '1')
    const seqRaw = Number(getPbbp2Header(frame.headers, 'seq') ?? '0')
    const msgKey = getPbbp2Header(frame.headers, 'message_id') ?? ''
    if (!Number.isInteger(sumRaw) || sumRaw <= 1 || !msgKey) {
      return decodePbbp2PayloadJson<FeishuMessageEventEnvelope>(frame)
    }
    if (!frame.payload || seqRaw < 0 || seqRaw >= sumRaw) return null
    const now = Date.now()
    for (const [k, entry] of assemblies) {
      if (now - entry.createdAt > 30_000) assemblies.delete(k)
    }
    let bucket = assemblies.get(msgKey)
    if (!bucket || bucket.total !== sumRaw) {
      bucket = { total: sumRaw, parts: new Array<Uint8Array | undefined>(sumRaw), createdAt: now }
      assemblies.set(msgKey, bucket)
    }
    bucket.parts[seqRaw] = frame.payload
    if (bucket.parts.some((p) => p === undefined)) return null
    assemblies.delete(msgKey)
    const totalBytes = bucket.parts.reduce((acc, p) => acc + (p?.byteLength ?? 0), 0)
    const merged = new Uint8Array(totalBytes)
    let offset = 0
    for (const part of bucket.parts) {
      if (!part) continue
      merged.set(part, offset)
      offset += part.byteLength
    }
    const isGzip =
      frame.payloadEncoding?.toLowerCase() === 'gzip' ||
      getPbbp2Header(frame.headers, 'content-encoding')?.toLowerCase() === 'gzip' ||
      (merged.byteLength >= 2 && merged[0] === 0x1f && merged[1] === 0x8b)
    const raw = isGzip ? gunzipSync(merged) : merged
    try {
      return JSON.parse(textDecoder.decode(raw)) as FeishuMessageEventEnvelope
    } catch {
      return null
    }
  }

  const loopPromise = (async () => {
    options.onState('connecting', null)

    while (!controller.signal.aborted) {
      let reconnectDelayMs = defaultRetryMs
      try {
        await validateFeishuApp({
          apiBase: options.apiBase,
          appId: options.appId,
          appSecret: options.appSecret,
          fetchImpl: options.fetchImpl,
          signal: controller.signal,
        })
        if (controller.signal.aborted) break

        const endpoint = await fetchFeishuWsEndpoint({
          apiBase: options.apiBase,
          appId: options.appId,
          appSecret: options.appSecret,
          fetchImpl: options.fetchImpl,
          signal: controller.signal,
        })
        if (controller.signal.aborted) break

        reconnectDelayMs = options.retryDelayMs ?? endpoint.reconnectIntervalSeconds * 1_000
        let serviceId = 0
        try {
          serviceId = Number(new URL(endpoint.wsUrl).searchParams.get('service_id') ?? '0') || 0
        } catch {
          serviceId = 0
        }

        await new Promise<void>((resolve, reject) => {
          const ws = wsFactory(endpoint.wsUrl)
          activeSocket = ws
          ws.binaryType = 'arraybuffer'

          let pingTimer: ReturnType<typeof setInterval> | null = null
          let settled = false

          const startPingLoop = (seconds: number) => {
            if (pingTimer) clearInterval(pingTimer)
            const intervalMs = Math.max(1_000, seconds * 1_000)
            pingTimer = setInterval(() => {
              if (ws.readyState !== WebSocket.OPEN) return
              try {
                ws.send(
                  encodePbbp2Frame({
                    seqId: nextSeqId++,
                    logId: 0n,
                    service: serviceId,
                    method: PBBP2_METHOD_CONTROL,
                    headers: [{ key: 'type', value: 'ping' }],
                  }),
                )
              } catch {}
            }, intervalMs)
            pingTimer.unref?.()
          }

          const cleanup = () => {
            if (pingTimer) {
              clearInterval(pingTimer)
              pingTimer = null
            }
            if (activeSocket === ws) {
              activeSocket = null
            }
          }

          const onAbort = () => {
            cleanup()
            try {
              ws.close(1000, 'shutdown')
            } catch {}
            if (!settled) {
              settled = true
              resolve()
            }
          }
          controller.signal.addEventListener('abort', onAbort, { once: true })

          ws.addEventListener('open', () => {
            if (controller.signal.aborted) return
            options.onState('online', null)
            startPingLoop(endpoint.pingIntervalSeconds)
          })

          ws.addEventListener('message', (ev) => {
            void (async () => {
              const rawBytes = await toUint8Array(ev.data)
              if (!rawBytes || controller.signal.aborted) return
              let frame: Pbbp2Frame
              try {
                frame = decodePbbp2Frame(rawBytes)
              } catch {
                return
              }

              if (frame.method === PBBP2_METHOD_CONTROL) {
                const ctrlType = getPbbp2Header(frame.headers, 'type')?.toLowerCase()
                if (ctrlType === 'ping' && ws.readyState === WebSocket.OPEN) {
                  ws.send(
                    encodePbbp2Frame({
                      seqId: frame.seqId,
                      logId: frame.logId,
                      service: frame.service,
                      method: PBBP2_METHOD_CONTROL,
                      headers: [{ key: 'type', value: 'pong' }],
                      ...(frame.payload ? { payload: frame.payload } : {}),
                    }),
                  )
                } else if (ctrlType === 'pong') {
                  const cfg = decodePbbp2PayloadJson<{ PingInterval?: number }>(frame)
                  if (typeof cfg?.PingInterval === 'number' && cfg.PingInterval > 0) {
                    startPingLoop(cfg.PingInterval)
                  }
                }
                return
              }

              if (frame.method === PBBP2_METHOD_DATA) {
                const receivedAt = Date.now()
                const ackHeaders = [
                  ...frame.headers.filter((h) => h.key.toLowerCase() !== 'biz_rt'),
                  { key: 'biz_rt', value: String(Math.max(0, Date.now() - receivedAt)) },
                ]
                if (ws.readyState === WebSocket.OPEN) {
                  ws.send(
                    encodePbbp2Frame({
                      seqId: frame.seqId,
                      logId: frame.logId,
                      service: frame.service,
                      method: PBBP2_METHOD_DATA,
                      headers: ackHeaders,
                      payload: textEncoder.encode(JSON.stringify({ code: 200 })),
                    }),
                  )
                }

                const envelope = assemblePayloadJson(frame)
                if (!envelope) return
                const eventType = envelope.header?.event_type ?? envelope.event?.type ?? ''
                if (eventType !== 'im.message.receive_v1') return
                const evObj = envelope.event
                if (!evObj || evObj.sender?.sender_type === 'app') return
                const openId = String(evObj.sender?.sender_id?.open_id ?? '').trim()
                const msgObj = evObj.message
                const messageId = String(
                  msgObj?.message_id ?? envelope.header?.event_id ?? '',
                ).trim()
                if (!openId || !messageId) return
                const chatType = String(msgObj?.chat_type ?? 'p2p').trim()
                const msgType = String(msgObj?.message_type ?? msgObj?.msg_type ?? 'text')
                const parsedPayload = extractFeishuMessagePayload(
                  messageId,
                  msgType,
                  String(msgObj?.content ?? '{}'),
                )
                if (!parsedPayload) return

                const auth = options.authorizeSender(openId, chatType, parsedPayload)
                if (auth.status !== 'allow') return

                options.onInbound({
                  externalMessageId: messageId,
                  senderId: openId,
                  chatId: openId,
                  payload: auth.payload,
                })
              }
            })()
          })

          ws.addEventListener('error', () => {
            if (controller.signal.aborted || settled) return
            settled = true
            controller.signal.removeEventListener('abort', onAbort)
            cleanup()
            reject(new ChannelUpstreamError('飞书 WebSocket 长连接异常中断'))
          })

          ws.addEventListener('close', (ev) => {
            if (settled) return
            settled = true
            controller.signal.removeEventListener('abort', onAbort)
            cleanup()
            if (controller.signal.aborted) {
              resolve()
            } else {
              reject(
                new ChannelUpstreamError(
                  `飞书长连接已断开（code=${ev.code || 1006}），正在重连`,
                ),
              )
            }
          })
        })
      } catch (error) {
        if (controller.signal.aborted) break
        const message =
          error instanceof Error ? error.message : '飞书长连接发生未知错误'
        options.onState('error', message)
        await abortableSleep(reconnectDelayMs, controller.signal)
      }
    }
  })()

  return {
    async stop() {
      controller.abort()
      try {
        activeSocket?.close(1000, 'shutdown')
      } catch {}
      await loopPromise.catch(() => {})
    },
  }
}
