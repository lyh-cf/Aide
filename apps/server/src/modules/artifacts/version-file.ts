import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AttachmentService } from '../attachments/index.js'
import { inferArtifactKind, isInlineReadableMime, MAX_INLINE_TEXT_BYTES, sha256Buffer } from './format.js'
import type { ArtifactVersionRow } from './rows.js'

export function versionFileSize(path: string) {
  try {
    const info = lstatSync(path)
    return info.isFile() ? info.size : null
  } catch {
    return null
  }
}

export function readVersionBytes(path: string, version: Pick<ArtifactVersionRow, 'size' | 'digest'>) {
  if (versionFileSize(path) !== version.size) return null
  try {
    const bytes = readFileSync(path)
    return sha256Buffer(bytes) === version.digest ? bytes : null
  } catch {
    return null
  }
}

// Preserve a leading BOM when round-tripping a patch. Invalid UTF-8 is download-only.
export function decodeText(bytes: Buffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return null
  }
}

export function versionReader(root: string, attachments: AttachmentService) {
  function attachmentSource(id: string) {
    const located = attachments.verifiedPath(id)
    if (!located) return
    const { file, path } = located
    if (file.bytes > MAX_INLINE_TEXT_BYTES || !isInlineReadableMime(file.type, inferArtifactKind(file.type, file.name)))
      return { file, content: null }
    const bytes = readVersionBytes(path, { size: file.bytes, digest: file.digest })
    if (bytes) return { file, content: decodeText(bytes) }
  }

  // undefined means unavailable or corrupt. null means a valid file with no inline text.
  function content(row: ArtifactVersionRow) {
    if (!row.attachmentId) {
      const bytes = readVersionBytes(join(root, row.id), row)
      return bytes ? decodeText(bytes) ?? undefined : undefined
    }
    const source = attachmentSource(row.attachmentId)
    if (source && source.file.digest === row.digest && source.file.bytes === row.size) return source.content
  }
  return { attachmentSource, content }
}
