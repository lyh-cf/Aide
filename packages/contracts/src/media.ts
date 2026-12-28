import { z } from 'zod'

export const MAX_ATTACHMENT_BYTES = 256 * 1024 * 1024

export const AttachmentType = z.enum([
  'application/octet-stream',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/svg+xml',
  'image/bmp',
  'image/tiff',
  'image/gif',
  'image/heic',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'audio/mpeg',
  'audio/wav',
  'audio/mp4',
  'audio/webm',
  'audio/ogg',
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/csv',
  'text/tab-separated-values',
  'application/json',
  'application/x-ndjson',
  'text/plain',
  'text/markdown',
  'application/xml',
  'text/xml',
  'application/yaml',
  'text/yaml',
  'application/zip',
  'text/x-python',
  'text/javascript',
  'application/javascript',
  'text/typescript',
  'application/sql',
  'text/x-sql',
  'text/html',
])
export type AttachmentMime = z.infer<typeof AttachmentType>

// SVG is a document on input. Only the isolated artifact preview renders it as an image.
export function isRasterImage(mime: string | undefined): boolean {
  return Boolean(mime && /^image\/(?:jpeg|png|webp|bmp|tiff|gif|heic)$/i.test(mime))
}

const EXTENSION_MIMES: Record<string, AttachmentMime> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  gif: 'image/gif',
  heic: 'image/heic',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  qt: 'video/quicktime',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
  jsonl: 'application/x-ndjson',
  ndjson: 'application/x-ndjson',
  txt: 'text/plain',
  log: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  xml: 'application/xml',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  zip: 'application/zip',
  py: 'text/x-python',
  js: 'text/javascript',
  mjs: 'text/javascript',
  cjs: 'text/javascript',
  ts: 'text/typescript',
  tsx: 'text/typescript',
  mts: 'text/typescript',
  sql: 'application/sql',
  html: 'text/html',
  htm: 'text/html',
}

const MIME_ALIASES: Record<string, AttachmentMime> = {
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/x-m4a': 'audio/mp4',
  'audio/aac': 'audio/mp4',
  'application/x-zip-compressed': 'application/zip',
  'application/x-yaml': 'application/yaml',
  'text/x-yaml': 'application/yaml',
  'text/x-script.python': 'text/x-python',
  'application/x-python-code': 'text/x-python',
  'application/typescript': 'text/typescript',
  'text/sql': 'application/sql',
  'text/x-markdown': 'text/markdown',
  'application/ndjson': 'application/x-ndjson',
}

export function inferAttachmentType(name: string, rawMime?: string | null): AttachmentMime | null {
  const extMatch = /\.([a-zA-Z0-9]{1,12})$/.exec(name.trim())
  const ext = extMatch ? extMatch[1]!.toLowerCase() : ''
  const byExt = ext ? EXTENSION_MIMES[ext] ?? null : null
  if (byExt === 'image/svg+xml') return byExt
  const baseMime = (rawMime ?? '').split(';')[0]!.trim().toLowerCase()
  if (!baseMime || baseMime === 'application/octet-stream') return byExt
  if (baseMime === 'text/plain' && byExt && byExt !== 'text/plain') return byExt
  if (baseMime === 'video/mp2t' && ext === 'ts') return 'text/typescript'
  if (baseMime === 'application/vnd.ms-excel' && ext === 'csv') return 'text/csv'
  const aliased = MIME_ALIASES[baseMime] ?? baseMime
  const parsed = AttachmentType.safeParse(aliased)
  if (parsed.success) return parsed.data
  return null
}

const utf8Encoder = new TextEncoder()

function sliceUtf8Bytes(value: string, maxBytes: number): string {
  if (utf8Encoder.encode(value).byteLength <= maxBytes) return value
  let bytes = 0
  let end = 0
  for (const ch of value) {
    const chBytes = utf8Encoder.encode(ch).byteLength
    if (bytes + chBytes > maxBytes) break
    bytes += chBytes
    end += ch.length
  }
  return value.slice(0, end)
}

type SandboxNameIndex = {
  lower: Set<string>
  syncedSize: number
  nextSuffix: Map<string, number>
}

const sandboxNameIndices = new WeakMap<Set<string>, SandboxNameIndex>()

function getSandboxNameIndex(used: Set<string>): SandboxNameIndex {
  let idx = sandboxNameIndices.get(used)
  if (!idx || idx.syncedSize !== used.size) {
    const lower = new Set<string>()
    for (const item of used) lower.add(item.toLowerCase())
    idx = { lower, syncedSize: used.size, nextSuffix: new Map() }
    sandboxNameIndices.set(used, idx)
  }
  return idx
}

export function safeSandboxFileName(name: string, used?: Set<string>): string {
  const sanitized =
    name
      .replace(/[/\\\x00-\x1f\x7f]+/g, '_')
      .replace(/^\.+/, '')
      .replace(/[^a-zA-Z0-9\u4e00-\u9fff._-]+/g, '_')
      .replace(/_+/g, '_') || 'input'
  const rawDot = sanitized.lastIndexOf('.')
  const rawSuffix =
    rawDot > 0 && sanitized.length - rawDot <= 16 && utf8Encoder.encode(sanitized.slice(rawDot)).byteLength <= 24
      ? sanitized.slice(rawDot)
      : ''
  const rawStem = (rawSuffix ? sanitized.slice(0, rawDot) : sanitized).slice(0, Math.max(16, 120 - rawSuffix.length))
  const suffixBytes = utf8Encoder.encode(rawSuffix).byteLength
  const cleaned = `${sliceUtf8Bytes(rawStem, 180 - suffixBytes) || 'input'}${rawSuffix}`
  if (!used) return cleaned
  const index = getSandboxNameIndex(used)
  const cleanedLower = cleaned.toLowerCase()
  if (!index.lower.has(cleanedLower)) {
    used.add(cleaned)
    index.lower.add(cleanedLower)
    index.syncedSize = used.size
    return cleaned
  }
  const dot = cleaned.lastIndexOf('.')
  const stem = dot > 0 && rawSuffix ? cleaned.slice(0, dot) : cleaned
  const suffix = dot > 0 && rawSuffix ? cleaned.slice(dot) : ''
  const stemKey = `${stem.toLowerCase()}\0${suffix.toLowerCase()}`
  for (let n = index.nextSuffix.get(stemKey) ?? 2; ; n++) {
    const tag = `_${n}`
    const maxStemBytes = Math.max(16, 180 - suffixBytes - utf8Encoder.encode(tag).byteLength)
    const candidate = `${sliceUtf8Bytes(stem, maxStemBytes) || 'input'}${tag}${suffix}`
    const candidateLower = candidate.toLowerCase()
    if (!index.lower.has(candidateLower)) {
      used.add(candidate)
      index.lower.add(candidateLower)
      index.syncedSize = used.size
      index.nextSuffix.set(stemKey, n + 1)
      return candidate
    }
  }
}

export const MediaRef = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1).max(255).regex(/^[^/\\\x00-\x1f\x7f]+$/),
  mime: AttachmentType,
  size: z.number().int().positive().max(MAX_ATTACHMENT_BYTES),
  sha256: z.string().length(64).optional(),
})
export type MediaRef = z.infer<typeof MediaRef>

export const SandboxStatus = z.object({
  available: z.boolean(),
  runtime: z.enum(['orbstack', 'docker', 'unavailable']),
  version: z.string().nullable(),
  image: z.string(),
  imageReady: z.boolean(),
  activeContainers: z.number().int().nonnegative(),
  proxyRunning: z.boolean(),
  message: z.string(),
})
export type SandboxStatus = z.infer<typeof SandboxStatus>

export const ArtifactKind = z.enum(['markdown', 'image', 'data', 'file'])
export type ArtifactKind = z.infer<typeof ArtifactKind>

export const ArtifactRef = z.object({
  id: z.uuid(),
  version: z.number().int().positive(),
  kind: ArtifactKind,
  title: z.string().min(1).max(200),
  mimeType: z.string().min(1).max(160),
  size: z.number().int().nonnegative(),
  summary: z.string().max(1000).default(''),
  attachmentId: z.uuid().nullable().default(null),
})
export type ArtifactRef = z.infer<typeof ArtifactRef>

export const ArtifactVersion = z.object({
  id: z.uuid(),
  artifactId: z.uuid(),
  version: z.number().int().positive(),
  mimeType: z.string().min(1).max(160),
  content: z.string().nullable(),
  attachmentId: z.uuid().nullable(),
  size: z.number().int().nonnegative(),
  digest: z.string().length(64),
  summary: z.string().max(1000),
  turnId: z.string().nullable(),
  delegationId: z.string().nullable(),
  createdAt: z.number().int(),
})
export type ArtifactVersion = z.infer<typeof ArtifactVersion>

export const ArtifactVersionMeta = ArtifactVersion.omit({ content: true })
export type ArtifactVersionMeta = z.infer<typeof ArtifactVersionMeta>

export const ArtifactFollowupItem = z.object({
  id: z.uuid(),
  artifactId: z.uuid(),
  version: z.number().int().positive(),
  selection: z.string(),
  question: z.string(),
  answer: z.string(),
  createdAt: z.number().int(),
})
export type ArtifactFollowupItem = z.infer<typeof ArtifactFollowupItem>

export const ArtifactSummary = z.object({
  id: z.uuid(),
  kind: ArtifactKind,
  title: z.string().min(1).max(200),
  currentVersion: z.number().int().positive(),
  mimeType: z.string().min(1).max(160),
  size: z.number().int().nonnegative(),
  summary: z.string().max(1000),
  attachmentId: z.uuid().nullable(),
  turnId: z.string().nullable(),
  delegationId: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  versions: z.array(ArtifactVersionMeta).min(1),
})
export type ArtifactSummary = z.infer<typeof ArtifactSummary>

export const Artifacts = z.array(ArtifactSummary)

export const Artifact = z.object({
  id: z.uuid(),
  kind: ArtifactKind,
  title: z.string().min(1).max(200),
  currentVersion: z.number().int().positive(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  turnId: z.string().nullable(),
  delegationId: z.string().nullable(),
  versions: z.array(ArtifactVersion).min(1),
  followups: z.array(ArtifactFollowupItem).default([]),
})
export type Artifact = z.infer<typeof Artifact>

export const ArtifactAskInput = z.strictObject({
  version: z.number().int().positive().optional(),
  selection: z.string().trim().max(8000).optional(),
  question: z.string().trim().min(1).max(8000),
})
export type ArtifactAskInput = z.infer<typeof ArtifactAskInput>

export const ArtifactReviseInput = z.strictObject({
  version: z.number().int().positive().optional(),
  selection: z.string().trim().max(8000).optional(),
  instruction: z.string().trim().min(1).max(8000),
})
export type ArtifactReviseInput = z.infer<typeof ArtifactReviseInput>

export const ArtifactReviseResult = z.object({
  artifact: Artifact,
  version: ArtifactVersion,
})
export type ArtifactReviseResult = z.infer<typeof ArtifactReviseResult>

export const AttachmentInput = z.strictObject({
  name: z.string().min(1).max(255).regex(/^[^/\\\x00-\x1f\x7f]+$/),
  type: AttachmentType,
  bytes: z.number().int().positive().max(MAX_ATTACHMENT_BYTES),
})
export const Attachment = AttachmentInput.strip().extend({
  id: z.uuid(),
  digest: z.string().length(64),
  created: z.number().int(),
  inLibrary: z.coerce.boolean().default(false),
  title: z.string().default(''),
  note: z.string().default(''),
})
export const MAX_LIBRARY_NOTE_CHARS = 2 * 1024 * 1024
export const LibraryNoteInput = z.strictObject({
  title: z.string().trim().min(1).max(160),
  content: z.string().min(1).max(MAX_LIBRARY_NOTE_CHARS),
  note: z.string().trim().max(500).default(''),
})
export const LibraryPatchInput = z.strictObject({
  inLibrary: z.boolean().optional(),
  title: z.string().trim().max(160).optional(),
  note: z.string().trim().max(500).optional(),
})

export const ImageHeader = z.object({
  type: z.enum(['image/jpeg', 'image/png', 'image/webp']),
  width: z.number().int().positive().max(0x7fffffff),
  height: z.number().int().positive().max(0x7fffffff),
})

export const VideoHeader = ImageHeader.extend({
  type: z.enum(['video/mp4', 'video/webm']),
  durationMs: z.number().int().positive().nullable(),
})
