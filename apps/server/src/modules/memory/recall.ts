import { join } from 'node:path'
import { MemoryRecord, type MemoryCategory, type MemoryOrigin, type MemoryTier } from '@aide/contracts'
import { ftsQueryTokens } from '../../keywords.js'
import { wordSegmentTokens } from '../retrieval/index.js'
import {
  activeOnnxModelKey,
  cacheCloudQueryEmbedding,
  embedLocalTextAsync,
  embedLocalTextSync,
  embedOnnxTextAsync,
  getCachedCloudQueryEmbedding,
  isOnnxSemanticReady,
  mmrSelectWithBudget,
  peekCachedLocalEmbedding,
  peekCachedOnnxEmbedding,
  scoreHybridCandidates,
  triggerOnnxModelDownload,
  type HybridScoredItem,
  type ParsedEmbedding,
} from './embedder.js'
import { STALE_SYNTHESIS_SQL } from './evidence.js'
import {
  composeEmbeddingText,
  openDocumentEmbeddings,
  type CloudEmbedService,
  type DocumentSnapshot,
  type EmbeddingDatabase,
} from './document-embeddings.js'

export { composeEmbeddingText, type CloudEmbedService }

export type MemoryOptions = {
  clock?: () => number
  embedding?: CloudEmbedService
  home?: string
  onnxModelDir?: string
  onnxAutoDownload?: boolean
}

export function normalizeTriggers(triggers?: readonly string[] | null): string[] {
  if (!triggers?.length) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of triggers) {
    const t = raw.trim().slice(0, 80)
    if (!t) continue
    const key = t.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(t)
    if (out.length >= 16) break
  }
  return out
}

export function openRecall(db: EmbeddingDatabase, options: MemoryOptions) {
  const clock = options.clock ?? Date.now
  const onnxDir =
    options.onnxModelDir ??
    process.env.AIDE_ONNX_MODEL_DIR ??
    (options.home ? join(options.home, 'models') : null)
  const documents = openDocumentEmbeddings(db, options.embedding, onnxDir)
  const pendingQueries = new Map<string, ReturnType<typeof startQuery>>()

  function resolveQueryEmbeddingSync(query: string): ParsedEmbedding {
    const cloudKey = documents.currentCloudModelKey()
    if (cloudKey) {
      const cachedCloud = getCachedCloudQueryEmbedding(query, cloudKey)
      if (cachedCloud) return cachedCloud
    }
    if (onnxDir && isOnnxSemanticReady(onnxDir)) {
      const cachedOnnx = peekCachedOnnxEmbedding(query, 'query', activeOnnxModelKey(onnxDir))
      if (cachedOnnx) return cachedOnnx
    }
    return embedLocalTextSync(query)
  }

  async function prepareTextEmbedding(text: string, triggers?: readonly string[] | null): Promise<ParsedEmbedding> {
    const normalized = normalizeTriggers(triggers)
    const composed = composeEmbeddingText(text, normalized)
    if (!documents.currentCloudModelKey() && onnxDir && isOnnxSemanticReady(onnxDir)) {
      const onnx = await embedOnnxTextAsync(composed, onnxDir, { role: 'document', priority: 'foreground' })
      if (onnx) return onnx
    }
    return embedLocalTextAsync(composed)
  }

  async function loadQuery(text: string, key: string | null, signal: AbortSignal) {
    if (key && options.embedding) {
      const result = await options.embedding.embed([text], signal).catch(() => null)
      if (!db.open || signal.aborted || documents.currentCloudModelKey() !== key) return
      if (result?.modelKey === key && result.vectors[0]) {
        cacheCloudQueryEmbedding(text, key, result.vectors[0])
        documents.scheduleBackfill(key, key)
        return
      }
    }
    if (onnxDir) {
      if (isOnnxSemanticReady(onnxDir)) {
        const onnx = await embedOnnxTextAsync(text, onnxDir, { role: 'query', priority: 'foreground', signal })
        if (onnx && !signal.aborted) {
          documents.scheduleBackfill(key, onnx.modelKey)
          return
        }
      } else if (options.onnxAutoDownload && !key) {
        triggerOnnxModelDownload(onnxDir)
      }
    }
    const local = await embedLocalTextAsync(text)
    if (!signal.aborted && local.kind !== 'ngram_fallback') documents.scheduleBackfill(key, local.modelKey)
  }

  function startQuery(request: string, text: string, key: string | null) {
    const controller = new AbortController()
    const waiters = new Set<(error?: unknown) => void>()
    function finish(error?: unknown) {
      if (pendingQueries.get(request) !== job) return
      pendingQueries.delete(request)
      db.closeSignal?.removeEventListener('abort', cancel)
      for (const done of waiters) done(error)
      waiters.clear()
    }
    function cancel() {
      finish()
      controller.abort()
    }
    const job = { waiters, cancel }
    pendingQueries.set(request, job)
    db.closeSignal?.addEventListener('abort', cancel, { once: true })
    void loadQuery(text, key, controller.signal).then(() => finish(), finish)
    return job
  }

  async function prepareQueryEmbedding(query: string, signal?: AbortSignal): Promise<void> {
    const text = query.trim()
    if (!text || signal?.aborted || !db.open) return
    const key = documents.currentCloudModelKey()
    const preferOnnx = !key && Boolean(onnxDir && isOnnxSemanticReady(onnxDir))
    const onnxKey = preferOnnx ? activeOnnxModelKey(onnxDir) : null
    const hit = key
      ? getCachedCloudQueryEmbedding(text, key)
      : onnxKey
        ? peekCachedOnnxEmbedding(text, 'query', onnxKey)
        : peekCachedLocalEmbedding(text)
    if (hit) {
      if (hit.kind !== 'ngram_fallback') documents.scheduleBackfill(key, hit.modelKey)
      return
    }
    const request = JSON.stringify([key, onnxKey ?? 'local', text])
    const job = pendingQueries.get(request) ?? startQuery(request, text, key)
    if (!db.open) return
    return new Promise<void>((resolve, reject) => {
      function done(error?: unknown) {
        signal?.removeEventListener('abort', leave)
        if (error !== undefined) reject(error)
        else resolve()
      }
      function leave() {
        job.waiters.delete(done)
        done()
        if (!job.waiters.size) job.cancel()
      }
      job.waiters.add(done)
      if (signal?.aborted) leave()
      else signal?.addEventListener('abort', leave, { once: true })
    })
  }

  type ModelScope = {
    delegation?: string
    exchange?: string
    at?: number
    tier?: MemoryTier
    origin?: MemoryOrigin
    category?: MemoryCategory
    includeHistory?: boolean
  }

  type CandidateRawRow = DocumentSnapshot & { contentRevision: number }

  function* modelCandidates(input: ModelScope = {}, ids?: readonly string[]) {
    const at = input.at ?? clock()
    const statusSql = input.includeHistory
      ? `m.status IN ('active','expired','superseded') AND m.validFrom<=?`
      : `m.status='active' AND m.validFrom<=? AND (m.validUntil IS NULL OR m.validUntil>?)`
    const timeParams = input.includeHistory ? [at] : [at, at]
    const rows = db
      .prepare(
        `SELECT m.rowid, m.* FROM memories m
         WHERE (${ids ? 'm.id IN (SELECT value FROM json_each(?))' : '1'}) AND ${statusSql}
           AND (m.scope='global' OR (m.scope='delegation' AND m.scopeRef=?) OR (m.scope='exchange' AND m.scopeRef=?))
           AND (? IS NULL OR m.tier=?) AND (? IS NULL OR m.origin=?) AND (? IS NULL OR m.category=?)
           AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.id=m.sourceTurn AND t.memoryDisabled=1)
           AND NOT ${STALE_SYNTHESIS_SQL}
         ORDER BY CASE m.scope WHEN 'exchange' THEN 0 WHEN 'delegation' THEN 1 ELSE 2 END, m.created DESC, m.rowid DESC`,
      )
      .iterate(
        ...(ids ? [JSON.stringify(ids)] : []),
        ...timeParams,
        input.delegation ?? null,
        input.exchange ?? null,
        input.tier ?? null,
        input.tier ?? null,
        input.origin ?? null,
        input.origin ?? null,
        input.category ?? null,
        input.category ?? null,
      )
    for (const raw of rows) {
      const snap = raw as CandidateRawRow
      const item = MemoryRecord.parse(raw)
      const enriched = { ...item, contentRevision: snap.contentRevision }
      documents.attachDocumentSnapshot(enriched, {
        rowid: snap.rowid,
        id: snap.id,
        contentRevision: snap.contentRevision,
        text: snap.text,
        triggers: snap.triggers,
        embedding: snap.embedding,
        embeddingModel: snap.embeddingModel,
      })
      yield enriched
    }
  }

  function ftsBoostMap(query: string, candidates: readonly { id: string }[]): Map<string, number> {
    const map = new Map<string, number>()
    const tokens = [...new Set([...wordSegmentTokens(query), ...ftsQueryTokens(query)])].slice(0, 64)
    if (!tokens.length || !candidates.length) return map
    const matchExpr = tokens.map((tok) => `"${tok.replace(/"/g, '""')}"`).join(' OR ')
    try {
      const rows = db
        .prepare(
          `SELECT memory_id AS id, -bm25(memories_fts, 0.0, 2.5, 2.0, 1.4) AS score
           FROM memories_fts
           WHERE memories_fts MATCH ? AND memory_id IN (SELECT value FROM json_each(?))
           ORDER BY score DESC, rowid DESC LIMIT 64`,
        )
        .all(matchExpr, JSON.stringify(candidates.map(item => item.id))) as { id: string; score: number }[]
      for (const row of rows) {
        if (Number.isFinite(row.score) && row.score > 0) {
          map.set(row.id, row.score)
        }
      }
    } catch {}
    return map
  }

  function scoreCandidatesAcrossQueries<T extends typeof MemoryRecord._output & { contentRevision: number }>(
    rawCandidates: readonly T[],
    queries: readonly string[],
    now: number,
  ) {
    const primaryQuery = queries[0]!
    const primaryEmb = resolveQueryEmbeddingSync(primaryQuery)
    documents.scheduleRecall(primaryEmb.modelKey)
    const combinedFts = new Map<string, number>()
    const bestById = new Map<string, ReturnType<typeof scoreHybridCandidates<T>>['scored'][number]>()

    for (const q of queries) {
      const qEmb = q === primaryQuery ? primaryEmb : resolveQueryEmbeddingSync(q)
      const ftsScores = ftsBoostMap(q, rawCandidates)
      for (const [id, score] of ftsScores) {
        if (score > (combinedFts.get(id) ?? 0)) combinedFts.set(id, score)
      }
      const prepared = rawCandidates.map((item) => ({
        item,
        id: item.id,
        text: item.text,
        triggers: item.triggers,
        tier: item.tier,
        memoryKind: item.memoryKind,
        validFrom: item.validFrom,
        importance: item.importance,
        embedding: documents.resolveDocumentEmbedding(item, qEmb.modelKey),
        ftsBoost: ftsScores.get(item.id) ?? 0,
        pinnedBoost: item.scope === 'exchange' || item.scope === 'delegation' ? 0.35 : 0,
      }))
      const { scored } = scoreHybridCandidates(prepared, q, qEmb, now)
      for (const entry of scored) {
        const prev = bestById.get(entry.id)
        if (!prev || entry.finalScore > prev.finalScore) bestById.set(entry.id, entry)
      }
    }
    const merged = [...bestById.values()].sort((a, b) => b.finalScore - a.finalScore)
    return { scored: merged, ftsScores: combinedFts }
  }

  function recall(input: {
    query: string
    altQueries?: readonly string[]
    tier?: MemoryTier
    origin?: MemoryOrigin
    category?: MemoryCategory
    includeHistory?: boolean
    delegation?: string
    exchange?: string
    at?: number
    limit?: number
    budgetChars?: number
    minRelevance?: number
    mmrLambda?: number
    renderLength?: (item: typeof MemoryRecord._output) => number
  }): {
    items: HybridScoredItem<typeof MemoryRecord._output & { contentRevision: number }>[]
    omitted: boolean
  } {
    const now = input.at ?? clock()
    const rawCandidates = [
      ...modelCandidates({
        delegation: input.delegation,
        exchange: input.exchange,
        at: now,
        tier: input.tier,
        origin: input.origin,
        category: input.category,
        includeHistory: input.includeHistory,
      }),
    ]
    if (!rawCandidates.length) return { items: [], omitted: false }

    const queries = [input.query, ...(input.altQueries ?? [])].map(q => q.trim()).filter(Boolean).slice(0, 4)
    if (!queries.length) return { items: [], omitted: false }
    const { scored, ftsScores } = scoreCandidatesAcrossQueries(rawCandidates, queries, now)

    const withLengths = scored.map((entry) => ({
      ...entry,
      renderedLength: input.renderLength ? input.renderLength(entry.item) : entry.item.text.length,
    }))

    const budgetChars = input.budgetChars ?? 4000
    const minRelevance = input.minRelevance ?? 0
    const lambda = input.mmrLambda ?? 0.75
    const renderLen = (item: (typeof withLengths)[number]['item']) =>
      input.renderLength ? input.renderLength(item) : item.text.length

    const selectActiveFirst = (pool: typeof withLengths) => {
      if (!input.includeHistory) {
        return mmrSelectWithBudget(pool, { budgetChars, limit: input.limit, minRelevance, lambda })
      }
      const activePool = pool.filter((r) => r.item.status === 'active' && (r.item.expiresAt === null || r.item.expiresAt > now))
      const historyPool = pool.filter((r) => !(r.item.status === 'active' && (r.item.expiresAt === null || r.item.expiresAt > now)))
      const primary = mmrSelectWithBudget(activePool, { budgetChars, limit: input.limit, minRelevance, lambda })
      const selectedPrimaryIds = new Set(primary.selected.map((r) => r.item.id))
      const droppedActiveIds = new Set(
        activePool.filter((r) => !selectedPrimaryIds.has(r.item.id)).map((r) => r.item.id),
      )
      // Never emit a superseded predecessor whose active successor was already dropped by budget/limit in primary selection!
      const eligibleHistory = historyPool.filter(
        (r) => !(r.item.status === 'superseded' && r.item.supersededBy && droppedActiveIds.has(r.item.supersededBy)),
      )
      const usedChars = primary.selected.reduce((sum, r) => sum + renderLen(r.item), 0)
      const remainingLimit = input.limit !== undefined ? Math.max(0, input.limit - primary.selected.length) : undefined
      const remainingBudget = Math.max(0, budgetChars - usedChars)
      if ((remainingLimit !== undefined && remainingLimit <= 0) || !eligibleHistory.length || (primary.selected.length > 0 && remainingBudget <= 0)) {
        return { selected: primary.selected, omitted: primary.omitted || eligibleHistory.length > 0 }
      }
      const secondary = mmrSelectWithBudget(eligibleHistory, {
        budgetChars: primary.selected.length > 0 ? remainingBudget : budgetChars,
        limit: remainingLimit,
        minRelevance,
        lambda,
      })
      return { selected: [...primary.selected, ...secondary.selected], omitted: primary.omitted || secondary.omitted }
    }

    const { selected, omitted } = selectActiveFirst(withLengths)

    if (!selected.length && input.minRelevance && ftsScores.size) {
      const exact = selectActiveFirst(
        withLengths.filter((row) => ftsScores.has(row.item.id) && (row.lexicalScore >= 0.08 || row.vectorScore > 0)),
      )
      return { items: exact.selected, omitted }
    }
    return { items: selected, omitted }
  }

  // Checks ONLY non-forgotten historical rows (`expired` / `superseded`) without leaking untrusted text,
  // so `memory_search` can inform the model when an expired/superseded record exists and prevent retry loops.
  function recallHistoricalHint(input: {
    query: string
    altQueries?: readonly string[]
    tier?: MemoryTier
    origin?: MemoryOrigin
    category?: MemoryCategory
    delegation?: string
    exchange?: string
    at?: number
    minRelevance?: number
  }): { count: number; oldestAt: number | null; newestAt: number | null } {
    const now = input.at ?? clock()
    const historicalOnly = [
      ...modelCandidates({
        delegation: input.delegation,
        exchange: input.exchange,
        at: now,
        tier: input.tier,
        origin: input.origin,
        category: input.category,
        includeHistory: true,
      }),
    ].filter(m => m.status === 'expired' || m.status === 'superseded' || (m.validUntil !== null && m.validUntil <= now))
    if (!historicalOnly.length) return { count: 0, oldestAt: null, newestAt: null }
    const queries = [input.query, ...(input.altQueries ?? [])].map(q => q.trim()).filter(Boolean).slice(0, 4)
    if (!queries.length) return { count: 0, oldestAt: null, newestAt: null }
    const { scored } = scoreCandidatesAcrossQueries(historicalOnly, queries, now)
    const threshold = input.minRelevance ?? 0.04
    const matched = scored.filter(s => s.hybridRelevance >= threshold)
    if (!matched.length) return { count: 0, oldestAt: null, newestAt: null }
    const dates = matched.map(m => m.item.validUntil ?? m.item.expiresAt ?? m.item.validFrom)
    return {
      count: matched.length,
      oldestAt: Math.min(...dates),
      newestAt: Math.max(...dates),
    }
  }

  // Live-verified 1-hop superseded predecessors for a set of active memory IDs.
  // Passes strictly through modelCandidates({ includeHistory: true }) so forgotten, deleted,
  // incognito, future, wrong-scope, or stale-synthesis rows are NEVER exposed.
  function visibleSupersededPredecessors(currentIds: readonly string[], scope: ModelScope = {}) {
    type Candidate = ReturnType<typeof modelCandidates> extends Generator<infer U> ? U : never
    const out = new Map<string, Candidate[]>()
    if (!currentIds.length) return out
    const idSet = new Set(currentIds)
    const candidateRows = db
      .prepare(
        `SELECT id FROM memories
         WHERE status = 'superseded'
           AND (
             supersededBy IN (SELECT value FROM json_each(@ids))
             OR id IN (SELECT supersedes FROM memories WHERE id IN (SELECT value FROM json_each(@ids)) AND supersedes IS NOT NULL)
           )`,
      )
      .all({ ids: JSON.stringify(currentIds) }) as { id: string }[]
    const predIds = [...new Set(candidateRows.map((r) => r.id))]
    if (!predIds.length) return out
    for (const item of modelCandidates({ ...scope, includeHistory: true }, predIds)) {
      if (item.status !== 'superseded' || !item.supersededBy || !idSet.has(item.supersededBy)) continue
      const list = out.get(item.supersededBy) ?? []
      list.push(item)
      out.set(item.supersededBy, list)
    }
    return out
  }

  function contextForModel(input: ModelScope = {}) {
    const at = input.at ?? clock()
    return { at, memories: [...modelCandidates({ ...input, at })] }
  }

  async function recallAsync(input: Parameters<typeof recall>[0]) {
    const queries = [input.query, ...(input.altQueries ?? [])].map(q => q.trim()).filter(Boolean).slice(0, 4)
    await Promise.all(queries.map(q => prepareQueryEmbedding(q)))
    return recall(input)
  }

  return {
    ...documents,
    ftsBoostMap,
    modelCandidates,
    visibleByIds(ids: readonly string[], scope: ModelScope = {}) {
      return ids.length ? [...modelCandidates(scope, ids)] : []
    },
    visibleSupersededPredecessors,
    contextForModel,
    recall,
    recallAsync,
    recallHistoricalHint,
    resolveQueryEmbeddingSync,
    prepareTextEmbedding,
    prepareQueryEmbedding,
  }
}
