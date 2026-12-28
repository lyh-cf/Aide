import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_ATTACHMENT_BYTES, type ArtifactRef } from '@aide/contracts'
import type { ArtifactService } from '../artifacts/index.js'
import {
  ChannelAuthError,
  ChannelUpstreamError,
  ChannelFormatError,
  channelFetch,
  channelTransportError,
  deliverParts,
  feishuThrottled,
  numericCode,
  streamResponseToTempFile,
  type ChannelInboxPayload,
  type DeliveryProgress,
  type InboundMediaDescriptor,
  type StreamedDownloadFile,
} from './shared.js'

import { feishuMessages, plainMarkdown } from './markdown.js'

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
    response = await fetchFn(`${input.apiBase}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        app_id: input.appId,
        app_secret: input.appSecret,
      }),
    })
  } catch (error) {
    if (input.signal?.aborted) throw error
    throw channelTransportError(error, timeout.aborted ? '连接飞书开放平台超时' : '无法连接飞书开放平台，请检查网络或代理配置')
  }
  const parsed = (await response.json().catch(() => null)) as FeishuTokenResponse | null
  if (response.status === 401 || response.status === 403) {
    throw new ChannelAuthError(parsed?.msg || '飞书 App ID 或 App Secret 认证失败')
  }
  if (!response.ok || feishuThrottled(parsed?.code)) {
    throw new ChannelUpstreamError(parsed?.msg || `飞书鉴权接口返回 HTTP ${response.status}`, response.status, numericCode(parsed?.code))
  }
  if (!parsed) throw new ChannelUpstreamError('飞书鉴权回执不完整')
  if (parsed.code !== 0 || !parsed.tenant_access_token) {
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
    throw new ChannelUpstreamError(msg, response.status, numericCode(parsed?.code))
  }
  const cfg = parsed.data.ClientConfig
  return {
    wsUrl: parsed.data.URL,
    pingIntervalSeconds: typeof cfg?.PingInterval === 'number' && cfg.PingInterval > 0 ? cfg.PingInterval : 120,
    reconnectIntervalSeconds:
      typeof cfg?.ReconnectInterval === 'number' && cfg.ReconnectInterval > 0 ? cfg.ReconnectInterval : 2,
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
  const fetchFn = channelFetch(input.fetchImpl)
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
    const failure = await response.json().catch(() => null)
    throw new ChannelUpstreamError(`下载飞书消息资源失败（HTTP ${response.status}）`, response.status, numericCode(failure?.code))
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

function cardRejected(code?: number, message?: string) {
  if (code === 230099) return true
  if (typeof message !== 'string') return false
  const detail = message.replace(/[_-]/g, ' ').toLowerCase()
  return /\b(?:invalid|malformed|unsupported|failed to parse) (?:interactive card|card|content|markdown|message (?:content|format))\b/.test(detail) ||
    /\b(?:card|message content|markdown|content)(?: (?:content|format|schema|json))? (?:is )?(?:invalid|malformed|unsupported|(?:parse|validation|format) (?:failed|error))\b/.test(detail) ||
    /(?:卡片|消息内容|消息格式)(?:内容|格式|结构)?(?:无效|错误|不合法|有误|不支持|(?:解析|校验)失败)/.test(detail)
}

export async function deliverFeishuContent(input: {
  apiBase: string
  getToken: (signal?: AbortSignal) => Promise<string>
  openId: string
  proactive?: boolean
  text: string
  plainText?: boolean
  artifacts?: readonly ArtifactRef[]
  artifactService?: ArtifactService
  progress?: DeliveryProgress
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}): Promise<void> {
  const fetchFn = channelFetch(input.fetchImpl)
  const token = await input.getToken(input.signal)

  async function sendImMessage(msgType: string, contentObj: Record<string, unknown>) {
    input.progress?.beforePart?.()
    const timeout = AbortSignal.timeout(20_000)
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout
    const response = await fetchFn(`${input.apiBase}/open-apis/im/v1/messages?receive_id_type=open_id`, {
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
    })
    const parsed = (await response.json().catch(() => null)) as {
      code?: number
      msg?: string
    } | null
    if (response.status === 200 && typeof parsed?.code !== 'number')
      throw new ChannelUpstreamError('飞书发送消息回执不完整')
    if (response.status !== 200 || parsed?.code !== 0) {
      if (msgType === 'interactive' && (response.status === 400 || response.ok) &&
        parsed && !feishuThrottled(parsed.code) && cardRejected(parsed.code, parsed.msg)) {
        throw new ChannelFormatError(parsed.msg || '飞书拒绝卡片格式', response.status, numericCode(parsed.code))
      }
      throw new ChannelUpstreamError(parsed?.msg || `飞书发送消息失败（HTTP ${response.status}）`, response.status, numericCode(parsed?.code))
    }
  }

  const render = (text: string) => feishuMessages(text, input.proactive, input.plainText)
  return deliverParts<ReturnType<typeof render>[number]>(input, 30, render, async message => {
    try {
      await sendImMessage(message.type, message.content)
    } catch (error) {
      if (!(error instanceof ChannelFormatError) || message.type !== 'interactive') throw error
      const text = plainMarkdown(message.content.body.elements[0]!.content)
      await sendImMessage('text', { text })
    }
  }, async (_ref, payload, bytes) => {
    const baseMime = payload.mimeType.split(';')[0]!.trim().toLowerCase() || 'application/octet-stream'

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
    if (uploadRes.status === 200 && (typeof uploadJson?.code !== 'number' || uploadJson.code === 0 && !fileKey))
      throw new ChannelUpstreamError('飞书上传产物回执不完整')
    if (uploadRes.status !== 200 || uploadJson?.code !== 0 || !fileKey) {
      throw new ChannelUpstreamError(uploadJson?.msg || `飞书上传产物文件失败（HTTP ${uploadRes.status}）`, uploadRes.status, numericCode(uploadJson?.code))
    }

    await sendImMessage('file', { file_key: fileKey })
  })
}

function parseFeishuPostObject(
  raw: Record<string, unknown>,
  messageId: string,
): {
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
      } else if ((tag === 'media' || tag === 'file') && typeof item.file_key === 'string' && item.file_key.trim()) {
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
    const defaultMime = normalizedType === 'audio' ? 'audio/ogg' : normalizedType === 'media' ? 'video/mp4' : null
    const fileName =
      typeof contentObj.file_name === 'string' && contentObj.file_name.trim() ? contentObj.file_name.trim() : defaultName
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
