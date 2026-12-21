import { randomUUID } from 'node:crypto'
import { createReadStream, mkdirSync } from 'node:fs'
import { open, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import {
  MAX_ATTACHMENT_BYTES,
  inferAttachmentType,
  safeSandboxFileName,
  type AttachmentMime,
  type MediaRef,
} from '@aide/contracts'
import type { ArtifactDownloadPayload } from '../artifacts/index.js'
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
export class ChannelUpstreamError extends Error {}

export function chunkOutboundText(raw: string, maxChars = 4000): string[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  if (trimmed.length <= maxChars) return [trimmed]
  const chunks: string[] = []
  let rest = trimmed
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf('\n\n', maxChars)
    if (cut < Math.floor(maxChars * 0.4)) {
      cut = rest.lastIndexOf('\n', maxChars)
    }
    if (cut < Math.floor(maxChars * 0.4)) {
      cut = maxChars
    }
    const code = rest.charCodeAt(cut - 1)
    if (code >= 0xd800 && code <= 0xdbff) {
      cut -= 1
    }
    const piece = rest.slice(0, cut).trim()
    if (piece) chunks.push(piece)
    rest = rest.slice(cut).trim()
  }
  if (rest) chunks.push(rest)
  return chunks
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
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new ChannelUpstreamError(input.overLimitMessage)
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
    const stream = createReadStream(downloaded.tempPath, { highWaterMark: 64 * 1024 })
    const saved = await attachments.save(
      {
        name: safeName.slice(0, 255),
        type: inferred,
        bytes: downloaded.bytes,
      },
      stream,
      () => true,
    )
    if (typeof saved === 'string') return null
    return saved
  } finally {
    await downloaded.cleanup()
  }
}

export async function readArtifactPayloadBytes(
  payload: ArtifactDownloadPayload,
): Promise<Uint8Array<ArrayBuffer>> {
  if (payload.bytes) return payload.bytes
  if (!payload.stream) return new Uint8Array(0)
  const parts: Buffer[] = []
  for await (const chunk of payload.stream) {
    parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  const merged = Buffer.concat(parts)
  const out = new Uint8Array(merged.byteLength)
  out.set(merged)
  return out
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
