import { statSync } from 'node:fs'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import {
  buildHistoryC2Prefix,
  buildLibraryC2Prefix,
  CHUNKER_VERSION,
  chunkTextStructured,
  EXTRACTION_VERSION,
  type OffsetUnit,
} from './chunker.js'
import {
  MAX_HISTORY_CHUNKS_PER_TURN,
  MAX_LIBRARY_CHUNKS_PER_FILE,
  MAX_LIBRARY_TOTAL_CHUNKS,
  openRetrievalCacheDb,
  type RetrievalCorpus,
  type SourceIndexStatus,
  type StoredChunkRow,
} from './cache-db.js'
import { sha256Hex } from './lexical.js'
import { classifyEvidenceConfidence, fuseRrfCandidates, type CalibrationTag } from './rrf.js'

export {
  buildHistoryC2Prefix,
  buildLibraryC2Prefix,
  CHUNKER_VERSION,
  chunkTextStructured,
  EXTRACTION_VERSION,
  type ChunkLocator,
  type OffsetUnit,
} from './chunker.js'
export {
  buildBigramsIndexField,
  buildUnifiedFtsMatch,
  buildWordsIndexField,
  extractRareIdentifiers,
  sha256Hex,
  wordSegmentTokens,
} from './lexical.js'
export {
  classifyEvidenceConfidence,
  fuseRrfCandidates,
  type CalibrationTag,
  type RankedId,
  type RrfFusionItem,
} from './rrf.js'
export {
  MAX_LIBRARY_CHUNKS_PER_FILE,
  MAX_LIBRARY_TOTAL_CHUNKS,
  type RetrievalCorpus,
  type SourceIndexStatus,
} from './cache-db.js'

export type RetrievalEmbedder = {
  activeEncoderId: (corpus: RetrievalCorpus, options?: { incognito?: boolean }) => string | null
  embedQuery: (
    corpus: RetrievalCorpus,
    query: string,
    options?: { incognito?: boolean; signal?: AbortSignal },
  ) => Promise<{ encoderId: string; vector: Float32Array } | null>
  embedDocuments: (
    corpus: RetrievalCorpus,
    texts: string[],
    options?: { signal?: AbortSignal },
  ) => Promise<{ encoderId: string; vectors: Float32Array[] } | null>
}

export type RetrievalReranker = {
  isEnabled: (corpus: RetrievalCorpus, options?: { incognito?: boolean }) => boolean
  rerank: (
    corpus: RetrievalCorpus,
    query: string,
    documents: string[],
    options?: { incognito?: boolean; signal?: AbortSignal },
  ) => Promise<{ ok: true; scores: number[]; model: string; threshold: number } | { ok: false; fallback: true }>
}

export type LibraryChunkHit = {
  chunkId: string
  sourceId: string
  sourceDigest: string
  contentDigest: string
  heading: string
  unit: OffsetUnit
  start: number
  end: number
  extractionVersion: string
  snippet: string
  indexStatus: SourceIndexStatus
  score: number
  rerankScore?: number
  confidence: 'strong' | 'weak_hint'
}

export type HistoryChunkHit = {
  chunkId: string
  turnId: string
  generation: number
  contentDigest: string
  part: 'question' | 'answer'
  start: number
  end: number
  heading: string
  snippet: string
  score: number
  rerankScore?: number
  confidence: 'strong' | 'weak_hint'
}

export type ChunkSearchResponse<T> = {
  hits: T[]
  calibration: CalibrationTag
  encoderId: string | null
  rerankApplied: boolean
  rerankFallback: boolean
  coverage: ReturnType<ReturnType<typeof openRetrievalCacheDb>['coverage']>
}

export function computeCanonicalDbIdentity(db: Database.Database, home: string): string {
  const parts: string[] = []
  try {
    const st = statSync(join(home, 'aide.sqlite'))
    parts.push(`${st.dev}:${st.ino}`)
  } catch {
    parts.push('memory')
  }
  try {
    const salt = db.prepare('SELECT salt FROM account LIMIT 1').pluck().get() as string | undefined
    if (salt) parts.push(salt)
  } catch {}
  try {
    const ver = db.prepare('SELECT version FROM schema_meta LIMIT 1').pluck().get() as number | undefined
    if (ver !== undefined) parts.push(`v${ver}`)
  } catch {}
  return sha256Hex(parts.join('|'))
}

export function openRetrieval(options: {
  home: string
  db: Database.Database
  embedder?: RetrievalEmbedder
  reranker?: RetrievalReranker
}) {
  const identity = computeCanonicalDbIdentity(options.db, options.home)
  const cache = openRetrievalCacheDb(options.home, identity)
  let closed = false

  function indexLibraryDocument(input: {
    sourceId: string
    sourceDigest: string
    name: string
    title?: string | null
    note?: string | null
    text: string
    unit: OffsetUnit
    status: SourceIndexStatus
    extractionVersion?: string
  }): { changed: boolean; chunkCount: number; status: SourceIndexStatus } {
    if (closed) return { changed: false, chunkCount: 0, status: 'failed' }
    const extractionVersion = input.extractionVersion ?? EXTRACTION_VERSION
    const headerSig = `${input.title ?? ''}\0${input.name}\0${input.note ?? ''}\0${CHUNKER_VERSION}\0${extractionVersion}`
    const contentDigest = sha256Hex(`${headerSig}\0${input.sourceDigest}\0${input.text}`)
    const existing = cache.getSourceState('library', input.sourceId)
    if (existing && existing.contentDigest === contentDigest && existing.status === input.status) {
      return { changed: false, chunkCount: existing.chunkCount, status: existing.status }
    }

    if (input.status === 'unsupported' || input.status === 'failed' || !input.text.trim()) {
      cache.replaceSourceChunks('library', input.sourceId, 0, contentDigest, input.status, [])
      return { changed: true, chunkCount: 0, status: input.status }
    }

    const existingForSource = existing?.chunkCount ?? 0
    const remainingBudget = Math.max(0, MAX_LIBRARY_TOTAL_CHUNKS - (cache.totalChunkCount('library') - existingForSource))
    const allowedChunks = Math.min(MAX_LIBRARY_CHUNKS_PER_FILE, remainingBudget)
    if (allowedChunks <= 0) {
      cache.replaceSourceChunks('library', input.sourceId, 0, contentDigest, 'partial', [])
      return { changed: true, chunkCount: 0, status: 'partial' }
    }

    const { chunks, truncated } = chunkTextStructured(input.text, {
      chunkChars: 420,
      overlapChars: 80,
      maxChunks: allowedChunks,
      unit: input.unit,
    })
    const finalStatus: SourceIndexStatus = truncated || input.status === 'partial' ? 'partial' : 'complete'
    const rows: StoredChunkRow[] = chunks.map((ch) => ({
      chunkId: `lib:${input.sourceId}#c${ch.index}`,
      sourceId: input.sourceId,
      generation: 0,
      sourceDigest: input.sourceDigest,
      contentDigest,
      chunkIdx: ch.index,
      part: 'body',
      unit: input.unit,
      startOffset: ch.start,
      endOffset: ch.end,
      heading: ch.heading,
      prefixText: buildLibraryC2Prefix({ title: input.title, name: input.name, note: input.note, heading: ch.heading }),
      chunkText: ch.text,
      extractionVersion,
    }))
    cache.replaceSourceChunks('library', input.sourceId, 0, contentDigest, finalStatus, rows)
    return { changed: true, chunkCount: rows.length, status: finalStatus }
  }

  function indexHistoryTurn(input: {
    turnId: string
    generation: number
    topicTitle: string
    createdMs: number
    replayQuestion: string
    replayAnswer: string
  }): { changed: boolean; chunkCount: number } {
    if (closed) return { changed: false, chunkCount: 0 }
    const contentDigest = sha256Hex(
      `${CHUNKER_VERSION}\0${input.generation}\0${input.topicTitle}\0${input.replayQuestion}\0${input.replayAnswer}`,
    )
    const existing = cache.getSourceState('history', input.turnId)
    if (existing && existing.generation === input.generation && existing.contentDigest === contentDigest) {
      return { changed: false, chunkCount: existing.chunkCount }
    }

    const qTrim = input.replayQuestion.trim()
    const aTrim = input.replayAnswer.trim()
    const qHead = qTrim.replace(/\s+/g, ' ').slice(0, 80)
    const rows: StoredChunkRow[] = []

    const pushPart = (part: 'question' | 'answer', text: string, maxChunks: number) => {
      if (!text.trim() || maxChunks <= 0) return false
      const { chunks, truncated } = chunkTextStructured(text, { chunkChars: 420, overlapChars: 80, maxChunks, unit: 'utf16' })
      for (const ch of chunks) {
        rows.push({
          chunkId: `hist:${input.turnId}#${part}#c${ch.index}`,
          sourceId: input.turnId,
          generation: input.generation,
          sourceDigest: contentDigest,
          contentDigest,
          chunkIdx: rows.length,
          part,
          unit: 'utf16',
          startOffset: ch.start,
          endOffset: ch.end,
          heading: ch.heading,
          prefixText: buildHistoryC2Prefix({
            topicTitle: input.topicTitle,
            createdMs: input.createdMs,
            questionHead: qHead,
            part,
            heading: ch.heading,
          }),
          chunkText: ch.text,
          extractionVersion: EXTRACTION_VERSION,
        })
      }
      return truncated
    }

    const qTrunc = pushPart('question', input.replayQuestion, 16)
    const aTrunc = pushPart('answer', input.replayAnswer, Math.max(1, MAX_HISTORY_CHUNKS_PER_TURN - rows.length))
    const status: SourceIndexStatus = qTrunc || aTrunc ? 'partial' : 'complete'
    cache.replaceSourceChunks('history', input.turnId, input.generation, contentDigest, status, rows)
    return { changed: true, chunkCount: rows.length }
  }

  async function backfillVectors(
    corpus: RetrievalCorpus,
    optionsBackfill: { maxChunks?: number; signal?: AbortSignal } = {},
  ): Promise<number> {
    if (closed || !options.embedder) return 0
    const encoderId = options.embedder.activeEncoderId(corpus)
    if (!encoderId) return 0
    const missing = cache.listChunksMissingVector(corpus, encoderId, optionsBackfill.maxChunks ?? 16)
    if (!missing.length) return 0
    const res = await options.embedder.embedDocuments(
      corpus,
      missing.map((m) => m.embedText),
      { signal: optionsBackfill.signal },
    )
    if (closed || !res || res.encoderId !== encoderId || res.vectors.length !== missing.length) return 0
    const dim = res.vectors[0]?.length ?? 0
    if (dim < 8) return 0
    cache.upsertChunkVectors(
      corpus,
      encoderId,
      dim,
      missing.map((m, i) => ({ chunkId: m.chunkId, vector: res.vectors[i]! })),
    )
    return missing.length
  }

  async function searchChunksRaw(
    corpus: RetrievalCorpus,
    params: { query: string; limit: number; incognito?: boolean; signal?: AbortSignal },
  ) {
    const query = params.query.trim()
    const cov = cache.coverage(corpus, options.embedder?.activeEncoderId(corpus, { incognito: params.incognito }))
    if (!query || closed) {
      return {
        items: [] as (ReturnType<typeof fuseRrfCandidates>[number] & { row: StoredChunkRow; rerankScore?: number })[],
        calibration: 'lexical_only' as CalibrationTag,
        encoderId: cov.encoderId,
        rerankApplied: false,
        rerankFallback: false,
        coverage: cov,
      }
    }

    const qEmbed = options.embedder
      ? await options.embedder.embedQuery(corpus, query, { incognito: params.incognito, signal: params.signal }).catch(() => null)
      : null
    const vecRanked = qEmbed ? cache.searchVectorTopK(corpus, qEmbed.encoderId, qEmbed.vector, 80) : []
    const lexRanked = cache.searchFts(corpus, query, 80)

    const idSet = new Set<string>()
    for (const r of vecRanked) idSet.add(r.id)
    for (const r of lexRanked) idSet.add(r.id)
    const chunkMap = cache.getChunksByIds(corpus, [...idSet])

    const poolSize = Math.max(15, params.limit * 3)
    const fused = fuseRrfCandidates({
      query,
      vecRanked,
      lexRanked,
      lookup: (id) => {
        let row = chunkMap.get(id)
        if (!row) {
          row = cache.getChunksByIds(corpus, [id]).get(id)
          if (row) chunkMap.set(id, row)
        }
        return row ? { sourceId: row.sourceId, text: `${row.prefixText}${row.chunkText}` } : undefined
      },
      scanForRareIds: (rareIds) => cache.scanRareIds(corpus, rareIds, 24),
      options: { k: 20, wVec: 1.0, wLex: 0.45, wExact: 0.85, limit: poolSize, maxPerSource: 2, lexGate: true },
    })

    let calibration: CalibrationTag = vecRanked.length > 0 ? 'uncalibrated_stage1' : 'lexical_only'
    let rerankApplied = false
    let rerankFallback = false
    let ordered = fused.map((item) => ({ ...item, row: chunkMap.get(item.id)!, rerankScore: undefined as number | undefined }))
      .filter((x) => Boolean(x.row))

    if (ordered.length > 0 && options.reranker?.isEnabled(corpus, { incognito: params.incognito })) {
      const topN = ordered.slice(0, 12)
      const rr = await options.reranker
        .rerank(
          corpus,
          query,
          topN.map((x) => `${x.row.prefixText}${x.row.chunkText}`),
          { incognito: params.incognito, signal: params.signal },
        )
        .catch(() => ({ ok: false as const, fallback: true as const }))
      if (rr.ok && rr.scores.length === topN.length) {
        rerankApplied = true
        calibration = 'reranked'
        const rescored = topN
          .map((x, idx) => ({ ...x, rerankScore: rr.scores[idx]! }))
          .sort((a, b) => (b.rerankScore ?? 0) - (a.rerankScore ?? 0))
        // Apply model abstention threshold for history commitments; library keeps weak hints labeled for exploration.
        ordered =
          corpus === 'history'
            ? rescored.filter((x) => (x.rerankScore ?? 0) >= rr.threshold)
            : rescored
      } else {
        rerankFallback = true
        calibration = 'rerank_fallback'
      }
    }

    return {
      items: ordered.slice(0, params.limit),
      calibration,
      encoderId: qEmbed?.encoderId ?? cov.encoderId,
      rerankApplied,
      rerankFallback,
      coverage: cache.coverage(corpus, qEmbed?.encoderId ?? cov.encoderId),
    }
  }

  async function searchLibraryChunks(params: {
    query: string
    limit?: number
    incognito?: boolean
    signal?: AbortSignal
  }): Promise<ChunkSearchResponse<LibraryChunkHit>> {
    const res = await searchChunksRaw('library', {
      query: params.query,
      limit: Math.max(1, Math.min(20, params.limit ?? 8)),
      incognito: params.incognito,
      signal: params.signal,
    })
    const hits: LibraryChunkHit[] = res.items.map((item) => {
      const state = cache.getSourceState('library', item.row.sourceId)
      return {
        chunkId: item.id,
        sourceId: item.row.sourceId,
        sourceDigest: item.row.sourceDigest,
        contentDigest: item.row.contentDigest,
        heading: item.row.heading,
        unit: item.row.unit,
        start: item.row.startOffset,
        end: item.row.endOffset,
        extractionVersion: item.row.extractionVersion,
        snippet: item.row.chunkText.slice(0, 480),
        indexStatus: state?.status ?? 'complete',
        score: item.rerankScore ?? item.rrfScore,
        ...(item.rerankScore !== undefined ? { rerankScore: item.rerankScore } : {}),
        confidence: classifyEvidenceConfidence(item, res.calibration),
      }
    })
    return {
      hits,
      calibration: res.calibration,
      encoderId: res.encoderId,
      rerankApplied: res.rerankApplied,
      rerankFallback: res.rerankFallback,
      coverage: res.coverage,
    }
  }

  async function searchHistoryChunks(params: {
    query: string
    limit?: number
    incognito?: boolean
    signal?: AbortSignal
  }): Promise<ChunkSearchResponse<HistoryChunkHit>> {
    const res = await searchChunksRaw('history', {
      query: params.query,
      limit: Math.max(1, Math.min(30, params.limit ?? 16)),
      incognito: params.incognito,
      signal: params.signal,
    })
    const hits: HistoryChunkHit[] = res.items.map((item) => ({
      chunkId: item.id,
      turnId: item.row.sourceId,
      generation: item.row.generation,
      contentDigest: item.row.contentDigest,
      part: item.row.part === 'question' ? 'question' : 'answer',
      start: item.row.startOffset,
      end: item.row.endOffset,
      heading: item.row.heading,
      snippet: item.row.chunkText.slice(0, 480),
      score: item.rerankScore ?? item.rrfScore,
      ...(item.rerankScore !== undefined ? { rerankScore: item.rerankScore } : {}),
      confidence: classifyEvidenceConfidence(item, res.calibration),
    }))
    return {
      hits,
      calibration: res.calibration,
      encoderId: res.encoderId,
      rerankApplied: res.rerankApplied,
      rerankFallback: res.rerankFallback,
      coverage: res.coverage,
    }
  }

  function invalidateSource(corpus: RetrievalCorpus, sourceId: string) {
    if (!closed) cache.deleteSource(corpus, sourceId)
  }

  function pruneMissingSources(corpus: RetrievalCorpus, validSourceIds: ReadonlySet<string>) {
    if (closed) return 0
    let removed = 0
    for (const id of cache.listIndexedSourceIds(corpus)) {
      if (!validSourceIds.has(id)) {
        cache.deleteSource(corpus, id)
        removed++
      }
    }
    return removed
  }

  function coverage(corpus: RetrievalCorpus) {
    if (closed) {
      return { corpus, encoderId: null, totalSources: 0, partialSources: 0, totalChunks: 0, vectorizedChunks: 0 }
    }
    return cache.coverage(corpus, options.embedder?.activeEncoderId(corpus))
  }

  function resetCache() {
    if (!closed) cache.resetAll()
  }

  function close() {
    if (closed) return
    closed = true
    cache.close()
  }

  return {
    dbPath: cache.dbPath,
    indexLibraryDocument,
    indexHistoryTurn,
    backfillVectors,
    searchLibraryChunks,
    searchHistoryChunks,
    invalidateSource,
    pruneMissingSources,
    coverage,
    resetCache,
    close,
  }
}

export type RetrievalService = ReturnType<typeof openRetrieval>
