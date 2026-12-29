import { extractRareIdentifiers, wordSegmentTokens } from './lexical.js'

export type RankedId = { id: string; score: number }

export type RrfFusionItem = {
  id: string
  sourceId: string
  text: string
  rrfScore: number
  vecRank: number | null
  vecRawScore: number | null
  lexRank: number | null
  lexRawScore: number | null
  rareIdHit: boolean
}

export type RrfFusionOptions = {
  k?: number
  wVec?: number
  wLex?: number
  wExact?: number
  limit?: number
  maxPerSource?: number
  lexGate?: boolean
}

export type CalibrationTag =
  | 'reranked'
  | 'uncalibrated_stage1'
  | 'lexical_only'
  | 'rerank_fallback'

// Model-agnostic 2-Channel Gated RRF:
// - Channel 1: Dense vector ranking (any embedding model / cosine distribution).
// - Channel 2: Unified per-corpus FTS5 BM25 (words x3 + bigrams x1) with lexical noise gate.
// - Bonus: Exact rare compound identifier match (e.g. ERR_TLS_4917, POL-CPIC-773920).
// Deliberately avoids unbounded z-score bonuses so tiny corpora (<30 docs) and cross-lingual recall stay stable.
export function fuseRrfCandidates(params: {
  query: string
  vecRanked: readonly RankedId[]
  lexRanked: readonly RankedId[]
  lookup: (id: string) => { sourceId: string; text: string } | undefined
  scanForRareIds?: (rareIds: readonly string[]) => readonly string[]
  options?: RrfFusionOptions
}): RrfFusionItem[] {
  const k = params.options?.k ?? 20
  const wVec = params.options?.wVec ?? 1.0
  const wLex = params.options?.wLex ?? 0.45
  const wExact = params.options?.wExact ?? 0.85
  const limit = params.options?.limit ?? 30
  const maxPerSource = params.options?.maxPerSource ?? 2
  const lexGate = params.options?.lexGate ?? true

  const acc = new Map<
    string,
    {
      score: number
      vecRank: number | null
      vecRawScore: number | null
      lexRank: number | null
      lexRawScore: number | null
      rareIdHit: boolean
    }
  >()

  const getOrInit = (id: string) => {
    let entry = acc.get(id)
    if (!entry) {
      entry = { score: 0, vecRank: null, vecRawScore: null, lexRank: null, lexRawScore: null, rareIdHit: false }
      acc.set(id, entry)
    }
    return entry
  }

  for (let i = 0; i < params.vecRanked.length; i++) {
    const row = params.vecRanked[i]!
    if (!Number.isFinite(row.score)) continue
    const entry = getOrInit(row.id)
    entry.vecRank = i + 1
    entry.vecRawScore = row.score
    entry.score += wVec / (k + i + 1)
  }

  // Gate noisy 1-stopword lexical collisions when vector search is active; keep full lexical ranking in lexical-only mode.
  let admittedLex = params.lexRanked
  if (lexGate && params.vecRanked.length > 0 && admittedLex.length > 0) {
    const qWords = wordSegmentTokens(params.query).filter((w) => w.length >= 2)
    const topScore = admittedLex[0]!.score
    const minWordHits = Math.min(2, Math.max(1, qWords.length))
    admittedLex = admittedLex.filter((row) => {
      if (row.score < topScore * 0.35) return false
      if (row.score >= 7.0) return true
      const doc = params.lookup(row.id)
      if (!doc) return false
      const lower = doc.text.toLowerCase()
      let hits = 0
      for (const w of qWords) {
        if (lower.includes(w)) hits++
        if (hits >= minWordHits) return true
      }
      return false
    })
  }

  const effectiveWLex = params.vecRanked.length > 0 ? wLex : 1.0
  for (let i = 0; i < admittedLex.length; i++) {
    const row = admittedLex[i]!
    if (!Number.isFinite(row.score)) continue
    const entry = getOrInit(row.id)
    entry.lexRank = i + 1
    entry.lexRawScore = row.score
    entry.score += effectiveWLex / (k + i + 1)
  }

  const rareIds = extractRareIdentifiers(params.query)
  if (rareIds.length > 0 && wExact > 0) {
    const candidateIds = new Set<string>(acc.keys())
    if (params.scanForRareIds) {
      for (const id of params.scanForRareIds(rareIds)) candidateIds.add(id)
    }
    for (const id of candidateIds) {
      const doc = params.lookup(id)
      if (!doc) continue
      const lower = doc.text.toLowerCase()
      let hits = 0
      for (const tok of rareIds) if (lower.includes(tok)) hits++
      if (hits > 0) {
        const entry = getOrInit(id)
        entry.rareIdHit = true
        entry.score += (wExact * (hits / rareIds.length)) / (k + 1)
      }
    }
  }

  const ranked: RrfFusionItem[] = []
  for (const [id, entry] of acc) {
    const doc = params.lookup(id)
    if (!doc) continue
    ranked.push({
      id,
      sourceId: doc.sourceId,
      text: doc.text,
      rrfScore: entry.score,
      vecRank: entry.vecRank,
      vecRawScore: entry.vecRawScore,
      lexRank: entry.lexRank,
      lexRawScore: entry.lexRawScore,
      rareIdHit: entry.rareIdHit,
    })
  }

  ranked.sort((a, b) => b.rrfScore - a.rrfScore || (a.vecRank ?? 9999) - (b.vecRank ?? 9999))

  // Enforce per-source diversity so overlapping chunks of a single long document never monopolize top-K.
  const perSource = new Map<string, number>()
  const out: RrfFusionItem[] = []
  for (const item of ranked) {
    const count = perSource.get(item.sourceId) ?? 0
    if (count >= maxPerSource) continue
    perSource.set(item.sourceId, count + 1)
    out.push(item)
    if (out.length >= limit) break
  }
  return out
}

export function classifyEvidenceConfidence(
  item: { vecRank: number | null; lexRank: number | null; rareIdHit: boolean; rerankScore?: number | null },
  calibration: CalibrationTag,
): 'strong' | 'weak_hint' {
  if (calibration === 'reranked' && typeof item.rerankScore === 'number') {
    return item.rerankScore >= 0.3 ? 'strong' : 'weak_hint'
  }
  if (item.rareIdHit) return 'strong'
  if (item.vecRank !== null && item.vecRank <= 3 && item.lexRank !== null && item.lexRank <= 5) return 'strong'
  if (item.lexRank !== null && item.lexRank === 1 && item.vecRank === null) return 'weak_hint'
  return 'weak_hint'
}
