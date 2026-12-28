import { randomUUID } from 'node:crypto'
import { createReadStream, mkdirSync } from 'node:fs'
import { open, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import {
  MAX_ATTACHMENT_BYTES,
  inferAttachmentType,
  safeSandboxFileName,
  type ArtifactRef,
  type AttachmentMime,
  type MediaRef,
} from '@aide/contracts'
import type { ArtifactDownloadPayload, ArtifactService } from '../artifacts/index.js'
import type { AttachmentService } from '../attachments/index.js'

export type InboundMediaDescriptor =
  | {
      kind: 'telegram_file'
      fileId: string
      fileName: string
      mimeHint: string | null
      asVisionImage: boolean
    }
  | {
      kind: 'feishu_resource'
      messageId: string
      resourceKey: string
      resourceType: 'image' | 'file'
      fileName: string
      mimeHint: string | null
      asVisionImage: boolean
    }

export type ChannelInboxPayload = {
  text: string
  media: InboundMediaDescriptor[]
  resolvedImageId?: string
  resolvedFiles?: MediaRef[]
}

export class ChannelAuthError extends Error {}
export class ChannelUpstreamError extends Error {
  constructor(message?: string, readonly status?: number, readonly code?: number) {
    super(message)
  }
}

export class ChannelFormatError extends ChannelUpstreamError {}

export function numericCode(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function feishuThrottled(code?: number) {
  return code === 230020 || code === 99991400 || code === 99991401
}

function protocolError(error: unknown) {
  if (error instanceof ChannelAuthError || error instanceof ChannelUpstreamError) return error
  if (!error || typeof error !== 'object') return
  const fields = error as Record<string, unknown>
  const status = numericCode(fields.status) ?? numericCode(fields.statusCode)
  if (status !== undefined && Number.isInteger(status) && status >= 100 && status < 600)
    return new ChannelUpstreamError('通道请求失败', status, numericCode(fields.code))
}

function retryableProtocol(error: ChannelAuthError | ChannelUpstreamError) {
  if (error instanceof ChannelAuthError || error instanceof ChannelFormatError) return false
  const { status, code } = error
  return status === undefined || status === 408 || status === 429 || status >= 500 && status < 600 ||
    (status === 400 || status === 200) && feishuThrottled(code)
}

const transientNetwork = /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED|EPIPE|UND_ERR_(?:SOCKET|CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT)|fetch failed|network(?:error)?|socket hang up|timed?\s*out)\b/i

// Inspect the whole chain before a transport wrapper can erase a permanent rejection.
function inspectFailure(error: unknown) {
  let network = false
  let protocol: ChannelUpstreamError | undefined
  const pending = [error]
  const seen = new Set<unknown>()
  while (pending.length) {
    const cause = pending.pop()
    if (typeof cause === 'string') network ||= transientNetwork.test(cause)
    if (!cause || typeof cause !== 'object' || seen.has(cause)) continue
    seen.add(cause)
    const rejection = protocolError(cause)
    if (rejection) {
      if (!retryableProtocol(rejection)) return { protocol: rejection, network }
      if (protocol?.status === undefined) protocol = rejection
    }
    const info = cause as Record<string, unknown>
    network ||= info.name === 'AbortError' || info.name === 'TimeoutError' ||
      typeof info.code === 'string' && transientNetwork.test(info.code) ||
      typeof info.message === 'string' && transientNetwork.test(info.message)
    if (info.cause) pending.push(info.cause)
    if (cause instanceof AggregateError) for (const nested of cause.errors) pending.push(nested)
  }
  return { protocol, network }
}

export function channelTransportError(error: unknown, fallback: string) {
  const { protocol } = inspectFailure(error)
  if (!protocol) return new ChannelUpstreamError(fallback)
  if (protocol instanceof ChannelAuthError) return new ChannelAuthError('通道认证失败')
  const Rejection = protocol instanceof ChannelFormatError ? ChannelFormatError : ChannelUpstreamError
  return new Rejection('通道请求失败', protocol.status, protocol.code)
}

export function channelFailure(error: unknown) {
  const { protocol, network } = inspectFailure(error)
  if (protocol instanceof ChannelAuthError) return { retryable: false, message: '通道认证失败' }
  if (protocol) {
    const message = protocol.status ? `通道请求失败（HTTP ${protocol.status}）` : '通道请求失败'
    return { retryable: retryableProtocol(protocol), message }
  }
  return { retryable: network, message: network ? '通道网络请求中断' : '通道消息处理失败' }
}

export function channelFetch(fetchImpl: typeof fetch = fetch): typeof fetch {
  return async (url, init) => {
    try {
      return await fetchImpl(url, init)
    } catch (error) {
      throw channelTransportError(error, '通道网络请求中断')
    }
  }
}

export type { DeliveryProgress } from '../outbox/index.js'
import type { DeliveryProgress } from '../outbox/index.js'

export async function deliverParts<Message>(
  input: { text: string; artifacts?: readonly ArtifactRef[]; artifactService?: ArtifactService; progress?: DeliveryProgress },
  limitMiB: number,
  render: (text: string) => Message[],
  send: (message: Message) => Promise<void>,
  upload: (ref: ArtifactRef, file: ArtifactDownloadPayload, bytes: Uint8Array<ArrayBuffer>) => Promise<void>,
) {
  const receipts = new Set<string>(JSON.parse(input.progress?.receiptsJson ?? '[]'))
  function confirm(...keys: string[]) {
    for (const key of keys) receipts.add(key)
    input.progress?.confirm(JSON.stringify([...receipts]))
  }
  const limit = limitMiB * 1024 * 1024
  const files = (input.artifacts ?? []).flatMap(ref => {
    const key = `${ref.id}:${ref.version}`
    const artifact = 'artifact:' + key
    const warning = 'warning:' + key
    if (receipts.has(artifact) || receipts.has(warning)) return []
    const size = ref.size > limit ? ref.size : input.artifactService?.downloadSize(ref.id, ref.version)
    const unavailable = `附件「${ref.title}」已变更或不可用，请在本地工作台核对。`
    const notice = size != null && size > limit
      ? `附件「${ref.title}」超过 ${limitMiB} MiB 上传上限，请在本地工作台查看或下载。`
      : size !== ref.size ? unavailable : null
    return [{ ref, artifact, warning, notice, unavailable }]
  })
  const warnings = files.filter(file => file.notice)
  // Never change the chunk boundaries of a partially acknowledged message.
  const combined = !receipts.size && warnings.length
    ? render([input.text, ...warnings.map(file => file.notice)].filter(Boolean).join('\n\n')) : []
  if (combined.length === 1) {
    input.progress?.beforePart?.()
    await send(combined[0]!)
    confirm('text:0', ...warnings.map(file => file.warning))
  } else {
    for (const [index, message] of render(input.text).entries()) {
      const key = 'text:' + index
      if (receipts.has(key)) continue
      input.progress?.beforePart?.()
      await send(message)
      confirm(key)
    }
  }
  for (const { ref, artifact, warning, notice, unavailable } of files) {
    if (receipts.has(artifact) || receipts.has(warning)) continue
    const file = !notice && await input.artifactService?.download(ref.id, ref.version)
    const bytes = file && await readArtifactPayloadBytes(file, limit)
    if (file && bytes) {
      input.progress?.beforePart?.()
      await upload(ref, file, bytes)
      confirm(artifact)
    } else {
      const messages = render(notice ?? unavailable)
      for (const [i, message] of messages.entries()) {
        const key = i === messages.length - 1 ? warning : warning + ':' + i
        if (receipts.has(key)) continue
        input.progress?.beforePart?.()
        await send(message)
        confirm(key)
      }
    }
  }
}

function sniffMagicMime(bytes: Uint8Array): AttachmentMime | null {
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return 'image/png'
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46
  ) {
    return 'application/pdf'
  }
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x4f &&
    bytes[1] === 0x67 &&
    bytes[2] === 0x67 &&
    bytes[3] === 0x53
  ) {
    return 'audio/ogg'
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45
  ) {
    return 'audio/wav'
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    return 'video/mp4'
  }
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    return 'video/webm'
  }
  if (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  ) {
    return 'application/zip'
  }
  return null
}

const MIME_DEFAULT_EXT: Partial<Record<AttachmentMime, string>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/mp4': 'm4a',
  'text/markdown': 'md',
  'text/csv': 'csv',
  'application/json': 'json',
  'text/plain': 'txt',
}

export type StreamedDownloadFile = {
  tempPath: string
  bytes: number
  headerBytes: Uint8Array
  contentType: string | null
  cleanup: () => Promise<void>
}

export async function streamResponseToTempFile(input: {
  response: Response
  tempDir: string
  maxBytes?: number
  overLimitMessage: string
  signal?: AbortSignal
}): Promise<StreamedDownloadFile> {
  const maxBytes = input.maxBytes ?? MAX_ATTACHMENT_BYTES
  mkdirSync(input.tempDir, { recursive: true, mode: 0o700 })
  const tempPath = join(input.tempDir, `im-dl-${randomUUID()}.part`)
  const fh = await open(tempPath, 'wx', 0o600)
  const headerBuf = new Uint8Array(16)
  let headerLen = 0
  let total = 0
  let closed = false

  const closeAndUnlink = async () => {
    if (!closed) {
      closed = true
      await fh.close().catch(() => {})
    }
    await unlink(tempPath).catch(() => {})
  }

  const reader = input.response.body?.getReader()
  try {
    while (reader) {
      if (input.signal?.aborted) {
        await reader.cancel().catch(() => {})
        throw input.signal.reason instanceof Error ? input.signal.reason : Error('下载已取消')
      }
      const { done, value } = await reader.read().catch(() => { throw new ChannelUpstreamError('通道下载中断') })
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new ChannelUpstreamError(input.overLimitMessage, 413)
      }
      if (headerLen < headerBuf.byteLength) {
        const take = Math.min(headerBuf.byteLength - headerLen, value.byteLength)
        headerBuf.set(value.subarray(0, take), headerLen)
        headerLen += take
      }
      let written = 0
      while (written < value.byteLength) {
        const res = await fh.write(value, written, value.byteLength - written)
        if (res.bytesWritten <= 0) {
          throw new ChannelUpstreamError('写入临时附件文件失败')
        }
        written += res.bytesWritten
      }
    }
    closed = true
    await fh.close()
    return {
      tempPath,
      bytes: total,
      headerBytes: headerBuf.subarray(0, headerLen),
      contentType: input.response.headers.get('content-type'),
      async cleanup() {
        await unlink(tempPath).catch(() => {})
      },
    }
  } catch (error) {
    await closeAndUnlink()
    throw error
  }
}

export async function saveStreamedDownloadToAttachments(
  attachments: AttachmentService,
  downloaded: StreamedDownloadFile,
  rawName: string,
  rawMime?: string | null,
  fallbackMime: AttachmentMime = 'text/plain',
  checkName?: (name: string) => void,
) {
  try {
    if (downloaded.bytes <= 0) return null
    const magic = sniffMagicMime(downloaded.headerBytes)
    const inferred = inferAttachmentType(rawName, rawMime) ?? magic ?? fallbackMime
    let safeName = safeSandboxFileName(rawName || 'attachment')
    if (!/\.[a-zA-Z0-9]{1,10}$/.test(safeName)) {
      const ext = MIME_DEFAULT_EXT[inferred] ?? 'bin'
      safeName = `${safeName}.${ext}`
    }
    checkName?.(rawName)
    checkName?.(safeName)
    const stream = createReadStream(downloaded.tempPath, { highWaterMark: 64 * 1024 })
    const saved = await attachments.save(
      {
        name: safeName.slice(0, 255),
        type: inferred,
        bytes: downloaded.bytes,
      },
      stream,
      () => {
        if (stream.readableEnded) checkName?.(safeName)
        return true
      },
    )
    if (typeof saved === 'string') return null
    return saved
  } finally {
    await downloaded.cleanup()
  }
}

async function readArtifactPayloadBytes(
  payload: ArtifactDownloadPayload,
  limit: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (payload.size > limit || (payload.bytes?.byteLength ?? 0) > limit) {
    payload.stream?.destroy()
    return null
  }
  if (payload.bytes) return payload.bytes
  if (!payload.stream) return null
  const bytes = new Uint8Array(payload.size)
  let offset = 0
  for await (const chunk of payload.stream) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    if (offset + part.byteLength > payload.size) return null
    bytes.set(part, offset)
    offset += part.byteLength
  }
  return offset === payload.size ? bytes : null
}

export function defaultPromptForInboundMedia(
  hasImage: boolean,
  files: readonly MediaRef[],
): string {
  if (hasImage) return '请描述这张图片。'
  if (files.some((f) => f.mime.startsWith('video/') || f.mime.startsWith('audio/'))) {
    return '请查看并说明这段媒体文件。'
  }
  if (files.length > 0) return '请阅读并总结这份文档。'
  return ''
}
