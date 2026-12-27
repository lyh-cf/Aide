import { createHash } from 'node:crypto'
import type { ArtifactKind } from '@aide/contracts'
import { assertSafeModelText } from '../../inference-guard.js'

export const MAX_INLINE_TEXT_BYTES = 512 * 1024

const MIME_EXTENSIONS: Record<string, string> = {
  'text/markdown': 'md',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'text/tab-separated-values': 'tsv',
  'application/json': 'json',
  'application/x-ndjson': 'ndjson',
  'text/html': 'html',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'text/x-python': 'py',
  'text/javascript': 'js',
  'application/javascript': 'js',
  'text/typescript': 'ts',
  'application/sql': 'sql',
  'text/x-sql': 'sql',
}

export function sha256Buffer(input: Buffer | string): string {
  return createHash('sha256').update(input).digest('hex')
}

export function inferArtifactKind(mimeType: string, title = ''): ArtifactKind {
  const base = mimeType.split(';')[0]!.trim().toLowerCase()
  const lowerTitle = title.trim().toLowerCase()
  if (base === 'text/markdown' || lowerTitle.endsWith('.md') || lowerTitle.endsWith('.markdown')) {
    return 'markdown'
  }
  if (base.startsWith('image/')) {
    return 'image'
  }
  if (
    base === 'text/csv' ||
    base === 'text/tab-separated-values' ||
    base === 'application/json' ||
    base === 'application/x-ndjson' ||
    lowerTitle.endsWith('.csv') ||
    lowerTitle.endsWith('.tsv')
  ) {
    return 'data'
  }
  return 'file'
}

export function isInlineReadableMime(mimeType: string, kind: ArtifactKind): boolean {
  if (kind === 'markdown' || kind === 'data') return true
  const base = mimeType.split(';')[0]!.trim().toLowerCase()
  return (
    base.startsWith('text/') ||
    base === 'application/json' ||
    base === 'application/x-ndjson' ||
    base === 'application/xml' ||
    base === 'application/yaml' ||
    base === 'application/javascript' ||
    base === 'application/sql'
  )
}

export function deriveTextSummary(content: string, fallbackTitle: string): string {
  for (const rawLine of content.split(/\r?\n/)) {
    const cleaned = rawLine
      .trim()
      .replace(/^#{1,6}\s+/, '')
      .replace(/^[-*+>]\s+/, '')
      .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[*_`~]+/g, '')
      .trim()
    if (!cleaned || /^\|?[-:\s|]+\|?$/.test(cleaned)) continue
    if (cleaned === fallbackTitle.trim()) continue
    return cleaned.length > 140 ? cleaned.slice(0, 139) + '…' : cleaned
  }
  return fallbackTitle.trim().slice(0, 140)
}

export function describeAttachment(
  file: { name: string; type: string; bytes: number }, content: string | null,
  input: { title?: string; summary?: string } = {},
) {
  const title = (input.title?.trim() || file.name).slice(0, 200)
  const kind = inferArtifactKind(file.type, title)
  const defaultSummary = content !== null
    ? deriveTextSummary(content, title)
    : `沙盒生成${kind === 'image' ? '图表' : '文件'}（${file.type}，${file.bytes} bytes）`
  const summary = (input.summary?.trim() || defaultSummary).slice(0, 1000)
  return { title, kind, summary }
}

export function assertSafeAttachmentMetadata(
  preview: { title: string; summary: string; file: { name: string; type: string } },
  secrets: readonly string[], version: number, id: string,
) {
  const { file, title, summary } = preview
  const names = buildDownloadFilenames(title, file.type, version, id)
  for (const text of [file.name, title, summary, names.filename, names.asciiFilename]) assertSafeModelText(text, secrets)
}

export function unwrapOuterCodeFence(raw: string, baseContent: string): string {
  const trimmed = raw.trim()
  if (baseContent.trim().startsWith('```') || !trimmed.startsWith('```') || !trimmed.endsWith('```')) {
    return trimmed
  }
  const lines = trimmed.split(/\r?\n/)
  if (lines.length < 3) return trimmed
  if (!/^```[a-zA-Z0-9_-]*\s*$/.test(lines[0]!) || !/^```\s*$/.test(lines.at(-1)!)) {
    return trimmed
  }
  for (let i = 1; i < lines.length - 1; i++) {
    if (/^```\s*$/.test(lines[i]!.trim())) return trimmed
  }
  return lines.slice(1, -1).join('\n')
}

export function buildDownloadFilenames(title: string, mimeType: string, version: number, id: string) {
  const baseMime = mimeType.split(';')[0]!.trim().toLowerCase()
  const extFromTitle = /\.([a-zA-Z0-9]{1,10})$/.exec(title.trim())?.[1]?.toLowerCase()
  const ext = extFromTitle || MIME_EXTENSIONS[baseMime] || 'bin'
  const stemRaw = extFromTitle ? title.trim().slice(0, -(extFromTitle.length + 1)) : title.trim()
  const safeStem =
    stemRaw
      .replace(/[/\\\x00-\x1f\x7f:*?"<>|]+/g, '-')
      .replace(/\s+/g, '-')
      .slice(0, 80) || `aide-${id.slice(0, 8)}`
  const suffix = version > 1 ? `-v${version}` : ''
  const filename = `${safeStem}${suffix}.${ext}`
  const asciiStem = safeStem.replace(/[^a-zA-Z0-9._-]+/g, '').slice(0, 48) || `aide-${id.slice(0, 8)}`
  const asciiFilename = `${asciiStem}${suffix}.${ext}`
  return { filename, asciiFilename }
}
