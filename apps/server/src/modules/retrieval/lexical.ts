import { createHash } from 'node:crypto'
import { cjkBigrams, ftsQueryTokens } from '../../keywords.js'

const zhSegmenter = new Intl.Segmenter('zh', { granularity: 'word' })

// Common Chinese filler words that create noisy FTS5 hits without topical specificity.
// Compound negations (不能/不吃/不要/禁止/严禁/绝不/没有) are preserved intact by Intl.Segmenter.
const ZH_STOP: ReadonlySet<string> = new Set([
  '的', '了', '在', '是', '我', '有', '和', '就', '不', '人', '都', '一', '个', '上', '也', '很', '到', '说', '要', '去',
  '你', '会', '着', '看', '好', '这', '那', '把', '被', '给', '吗', '呢', '吧', '啊', '什么', '怎么', '哪', '哪个', '哪些',
  '哪里', '哪儿', '请问', '帮我', '查一下', '告诉我', '一般', '平时', '通常', '以前', '之前', '一下', '可以', '有没有',
])

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function wordSegmentTokens(text: string): string[] {
  const norm = text.normalize('NFKC').toLowerCase()
  const out = new Set<string>()
  // Preserve compound technical IDs, codes, decimals, and paths verbatim.
  for (const m of norm.match(/[a-z0-9]+(?:[._/-][a-z0-9]+)+/g) ?? []) {
    out.add(m)
  }
  for (const { segment, isWordLike } of zhSegmenter.segment(norm)) {
    if (!isWordLike) continue
    const clean = segment.trim()
    if (!clean) continue
    if (/^[a-z0-9]+$/.test(clean)) {
      if (clean.length >= 2 || /^\d+$/.test(clean)) out.add(clean)
      continue
    }
    if (!ZH_STOP.has(clean)) out.add(clean)
  }
  return [...out]
}

// Strict rare/compound identifier extractor (e.g. ERR_UPSTREAM_TLS_4917, Q-85, POL-CPIC-773920, 1008611).
// Deliberately excludes generic 3-digit numbers and 4-digit calendar years to avoid noisy matches.
export function extractRareIdentifiers(text: string): string[] {
  const norm = text.normalize('NFKC').toLowerCase()
  const matches =
    norm.match(/[a-z0-9]+(?:[._/-][a-z0-9]+)+|[a-z]+\d+[a-z0-9]*|\d+[a-z]+[a-z0-9]*|\d{5,}/g) ?? []
  return [...new Set(matches.filter((tok) => tok.length >= 3 && !/^(19|20)\d{2}$/.test(tok)))]
}

export function buildWordsIndexField(text: string): string {
  return wordSegmentTokens(text).join(' ')
}

export function buildBigramsIndexField(text: string): string {
  return cjkBigrams(text)
}

export function buildUnifiedFtsMatch(query: string): string | null {
  const wToks = wordSegmentTokens(query).slice(0, 28)
  const bToks = ftsQueryTokens(query).slice(0, 36)
  const parts: string[] = []
  if (wToks.length) {
    parts.push(`words:(${wToks.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ')})`)
  }
  if (bToks.length) {
    parts.push(`bigrams:(${bToks.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ')})`)
  }
  return parts.length ? parts.join(' OR ') : null
}
