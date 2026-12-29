export const CHUNKER_VERSION = 'v1-420-80'
export const EXTRACTION_VERSION = 'v1'

export type OffsetUnit = 'utf16' | 'utf8_byte'

export type ChunkLocator = {
  sourceId: string
  sourceDigest: string
  part: 'question' | 'answer' | 'body'
  unit: OffsetUnit
  start: number
  end: number
  extractionVersion: string
  heading: string
}

export type StructuredChunk = {
  index: number
  start: number
  end: number
  heading: string
  text: string
}

// Convert UTF-16 char offset into UTF-8 byte offset when raw file exceeds small-text threshold.
function toUnitOffset(raw: string, charOffset: number, unit: OffsetUnit): number {
  if (unit === 'utf16' || charOffset <= 0) return Math.max(0, charOffset)
  return Buffer.byteLength(raw.slice(0, charOffset), 'utf8')
}

// Structure-aware sliding-window chunker:
// - Respects Markdown headings and paragraph boundaries before applying 420-char / 80-char overlap windows.
// - Offsets are strictly measured in the raw body text (C2 deterministic prefixes never shift body offsets).
export function chunkTextStructured(
  rawText: string,
  options: {
    chunkChars?: number
    overlapChars?: number
    maxChunks?: number
    unit?: OffsetUnit
  } = {},
): { chunks: StructuredChunk[]; truncated: boolean } {
  const chunkChars = Math.max(120, options.chunkChars ?? 420)
  const overlapChars = Math.max(0, Math.min(chunkChars - 40, options.overlapChars ?? 80))
  const maxChunks = Math.max(1, options.maxChunks ?? 500)
  const unit: OffsetUnit = options.unit ?? 'utf16'

  if (!rawText.trim()) return { chunks: [], truncated: false }

  if (rawText.length <= chunkChars + 80) {
    const startTrim = rawText.search(/\S/)
    const trimmed = rawText.trim()
    const charStart = startTrim >= 0 ? startTrim : 0
    const charEnd = charStart + trimmed.length
    const firstHeading = /^#{1,4}\s+(.+)$/m.exec(trimmed)?.[1]?.trim() ?? ''
    return {
      chunks: [
        {
          index: 0,
          start: toUnitOffset(rawText, charStart, unit),
          end: toUnitOffset(rawText, charEnd, unit),
          heading: firstHeading,
          text: trimmed,
        },
      ],
      truncated: false,
    }
  }

  type Block = { heading: string; start: number; end: number; text: string }
  const blocks: Block[] = []
  const lines = rawText.split('\n')
  let currentHeading = ''
  let cursor = 0
  let buf: string[] = []
  let bufStart = 0

  const flush = () => {
    if (!buf.length) return
    const joined = buf.join('\n')
    const trimmed = joined.trim()
    if (trimmed) {
      const leadWs = joined.search(/\S/)
      const start = bufStart + (leadWs >= 0 ? leadWs : 0)
      blocks.push({ heading: currentHeading, start, end: start + trimmed.length, text: trimmed })
    }
    buf = []
  }

  for (const line of lines) {
    const m = /^#{1,4}\s+(.+)$/.exec(line.trim())
    if (m) {
      flush()
      currentHeading = m[1]!.trim().slice(0, 100)
      bufStart = cursor
      buf.push(line)
    } else if (line.trim() === '') {
      flush()
      bufStart = cursor + line.length + 1
    } else {
      if (!buf.length) bufStart = cursor
      buf.push(line)
    }
    cursor += line.length + 1
  }
  flush()

  const chunks: StructuredChunk[] = []
  let truncated = false
  let curText = ''
  let curStart = 0
  let curEnd = 0
  let curHeading = blocks[0]?.heading ?? ''

  const pushChunk = (charStart: number, charEnd: number, heading: string, text: string): boolean => {
    if (chunks.length >= maxChunks) {
      truncated = true
      return false
    }
    chunks.push({
      index: chunks.length,
      start: toUnitOffset(rawText, charStart, unit),
      end: toUnitOffset(rawText, charEnd, unit),
      heading,
      text,
    })
    return true
  }

  const emit = (): boolean => {
    const t = curText.trim()
    if (!t) return true
    return pushChunk(curStart, curEnd, curHeading, t)
  }

  for (const blk of blocks) {
    if (chunks.length >= maxChunks) {
      truncated = true
      break
    }
    if (curText && blk.heading !== curHeading && curText.length >= 180) {
      if (!emit()) break
      curText = ''
      curStart = blk.start
      curEnd = blk.end
      curHeading = blk.heading
    }
    if (!curText) {
      curStart = blk.start
      curEnd = blk.end
      curHeading = blk.heading
    }
    if (curText.length + blk.text.length + 2 <= chunkChars) {
      curText = curText ? `${curText}\n\n${blk.text}` : blk.text
      curEnd = blk.end
    } else {
      if (curText && !emit()) break
      curText = ''
      if (blk.text.length <= chunkChars) {
        curText = blk.text
        curStart = blk.start
        curEnd = blk.end
        curHeading = blk.heading
      } else {
        let pos = 0
        while (pos < blk.text.length) {
          const end = Math.min(blk.text.length, pos + chunkChars)
          const sub = blk.text.slice(pos, end).trim()
          if (sub) {
            if (!pushChunk(blk.start + pos, blk.start + end, blk.heading, sub)) break
          }
          if (end >= blk.text.length) break
          pos = Math.max(pos + 1, end - overlapChars)
        }
      }
    }
  }
  if (curText && !truncated) emit()

  return { chunks, truncated }
}

export function buildLibraryC2Prefix(meta: {
  title?: string | null
  name: string
  note?: string | null
  heading?: string | null
}): string {
  const label = (meta.title?.trim() || meta.name).slice(0, 120)
  const notePart = meta.note?.trim() ? `（${meta.note.trim().slice(0, 100)}）` : ''
  const headPart = meta.heading?.trim() ? `｜章节：${meta.heading.trim().slice(0, 80)}` : ''
  return `[文档：${label}${notePart}${headPart}]\n`
}

export function buildHistoryC2Prefix(meta: {
  topicTitle: string
  createdMs: number
  questionHead: string
  part: 'question' | 'answer'
  heading?: string | null
}): string {
  const day = Number.isFinite(meta.createdMs) ? new Date(meta.createdMs).toISOString().slice(0, 10) : '未知日期'
  const title = (meta.topicTitle.trim() || '对话').slice(0, 60)
  const qHead = meta.questionHead.replace(/\s+/g, ' ').trim().slice(0, 80)
  const headPart = meta.heading?.trim() ? `｜小节：${meta.heading.trim().slice(0, 80)}` : ''
  const rolePart = meta.part === 'question' ? '提问' : '回答'
  return `[话题：${title}｜日期：${day}｜${rolePart}｜问题：${qHead}${headPart}]\n`
}
