import { constants, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import type { Attachment } from '@aide/contracts'
import {
  extractOfficeOrPdfRaw,
  MAX_PDF_PARSE_BYTES,
  readExact,
  SMALL_TEXT_MAX_BYTES,
  TEXT_MIMES,
  trimSurrogateEnd,
} from './extract.js'

export type ExtractedDocumentText = {
  status: 'complete' | 'partial' | 'unsupported' | 'failed'
  text: string
  unit: 'utf16' | 'utf8_byte'
  digest: string
  extractionVersion: string
  truncated: boolean
}

const INDEX_EXTRACT_VERSION = 'v1'

const OFFICE_MIMES = new Set([
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/pdf',
])

// Pure structured text extractor for retrieval chunking: never wraps tool headers, hints, or error prose.
export async function extractAttachmentPlainText(
  file: typeof Attachment._output,
  filePath: string,
  options: { cacheDir?: string; maxBytes?: number } = {},
): Promise<ExtractedDocumentText> {
  const maxBytes = Math.min(SMALL_TEXT_MAX_BYTES, options.maxBytes ?? SMALL_TEXT_MAX_BYTES)
  const fail = (status: 'unsupported' | 'failed'): ExtractedDocumentText => ({
    status,
    text: '',
    unit: 'utf16',
    digest: file.digest,
    extractionVersion: INDEX_EXTRACT_VERSION,
    truncated: false,
  })
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null)
  if (!handle) return fail('failed')
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size !== file.bytes) return fail('failed')
    if (TEXT_MIMES.has(file.type)) {
      if (file.bytes <= SMALL_TEXT_MAX_BYTES) {
        const text = (await readExact(handle, 0, file.bytes)).toString('utf8')
        return {
          status: 'complete',
          text,
          unit: 'utf16',
          digest: file.digest,
          extractionVersion: INDEX_EXTRACT_VERSION,
          truncated: false,
        }
      }
      const raw = await readExact(handle, 0, Math.min(file.bytes, maxBytes))
      let end = raw.length
      while (end > 0 && (raw[end - 1]! & 0xc0) === 0x80) end--
      if (end > 0 && (raw[end - 1]! & 0x80) !== 0) end--
      const text = raw.subarray(0, end > 0 ? end : raw.length).toString('utf8')
      return {
        status: 'partial',
        text,
        unit: 'utf8_byte',
        digest: file.digest,
        extractionVersion: INDEX_EXTRACT_VERSION,
        truncated: true,
      }
    }
    if (!OFFICE_MIMES.has(file.type)) return fail('unsupported')
    const cacheFile = options.cacheDir ? join(options.cacheDir, `${file.digest}.txt`) : null
    let extracted: string | null = null
    if (cacheFile && existsSync(cacheFile)) {
      try {
        extracted = readFileSync(cacheFile, 'utf8')
      } catch {
        extracted = null
      }
    }
    if (extracted === null) {
      extracted = await extractOfficeOrPdfRaw(handle, file.type, file.bytes)
      if (extracted && cacheFile) {
        try {
          mkdirSync(options.cacheDir!, { recursive: true, mode: 0o700 })
          writeFileSync(cacheFile, extracted, { encoding: 'utf8', mode: 0o600 })
        } catch {}
      }
    }
    if (!extracted.trim()) return fail('unsupported')
    const maxChars = Math.floor(maxBytes / 2)
    const truncated =
      extracted.length > maxChars || (file.type === 'application/pdf' && file.bytes > MAX_PDF_PARSE_BYTES)
    const text = truncated ? trimSurrogateEnd(extracted.slice(0, maxChars)) : extracted
    return {
      status: truncated ? 'partial' : 'complete',
      text,
      unit: 'utf16',
      digest: file.digest,
      extractionVersion: INDEX_EXTRACT_VERSION,
      truncated,
    }
  } catch {
    return fail('failed')
  } finally {
    await handle.close()
  }
}
