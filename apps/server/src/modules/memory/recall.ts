import { MemoryRecord, type MemoryOrigin, type MemoryTier } from '@aide/contracts'
import { ftsQueryTokens } from '../../keywords.js'
import {
  cacheCloudQueryEmbedding,
  embedLocalTextAsync,
  embedLocalTextSync,
  getCachedCloudQueryEmbedding,
  mmrSelectWithBudget,
  peekCachedLocalEmbedding,
  scoreHybridCandidates,
  type HybridScoredItem,
  type ParsedEmbedding,
} from './embedder.js'
import { composeEmbeddingText, openDocumentEmbeddings, type CloudEmbedService, type EmbeddingDatabase } from './document-embeddings.js'

export { composeEmbeddingText, type CloudEmbedService }

export type MemoryOptions = {
  clock?: () => number
  embedding?: CloudEmbedService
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
  const documents = openDocumentEmbeddings(db, options.embedding)
  const pendingQueries = new Map<string, ReturnType<typeof startQuery>>()

  function resolveQueryEmbeddingSync(query: string): ParsedEmbedding {
    const cloudKey = documents.currentCloudModelKey()
    if (cloudKey) {
      const cachedCloud = getCachedCloudQueryEmbedding(query, cloudKey)
      if (cachedCloud) return cachedCloud
    }
    return embedLocalTextSync(query)
  }

  async function prepareTextEmbedding(text: string, triggers?: readonly string[] | null): Promise<ParsedEmbedding> {
    const normalized = normalizeTriggers(triggers)
    return embedLocalTextAsync(composeEmbeddingText(text, normalized))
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
    const local = await embedLocalTextAsync(text)
    if (!signal.aborted) documents.scheduleBackfill(key, local.modelKey)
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
    const hit = key ? getCachedCloudQueryEmbedding(text, key) : peekCachedLocalEmbedding(text)
    if (hit) {
      documents.scheduleBackfill(key, hit.modelKey)
      return
    }
    const request = JSON.stringify([key, text])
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
  }

  function* modelCandidates(input: ModelScope = {}, ids?: readonly string[]) {
    const at = input.at ?? clock()
    const rows = db
      .prepare(
        `SELECT m.* FROM memories m
         WHERE (${ids ? 'm.id IN (SELECT value FROM json_each(?))' : '1'}) AND m.status='active' AND m.validFrom<=? AND (m.validUntil IS NULL OR m.validUntil>?)
           AND (m.scope='global' OR (m.scope='delegation' AND m.scopeRef=?) OR (m.scope='exchange' AND m.scopeRef=?))
           AND (? IS NULL OR m.tier=?) AND (? IS NULL OR m.origin=?)
           AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.id=m.sourceTurn AND t.memoryDisabled=1)
         ORDER BY CASE m.scope WHEN 'exchange' THEN 0 WHEN 'delegation' THEN 1 ELSE 2 END, m.created DESC, m.rowid DESC`,
      )
      .iterate(...(ids ? [JSON.stringify(ids)] : []), at, at, input.delegation ?? null, input.exchange ?? null, input.tier ?? null, input.tier ?? null, input.origin ?? null, input.origin ?? null)
    for (const row of rows) {
      const item = MemoryRecord.parse(row)
      yield { ...item, contentRevision: (row as { contentRevision: number }).contentRevision }
    }
  }

  function ftsBoostMap(query: string, candidates: readonly { id: string }[]): Map<string, number> {
    const map = new Map<string, number>()
    const tokens = ftsQueryTokens(query).slice(0, 64)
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

  function recall(input: {
    query: string
    tier?: MemoryTier
    origin?: MemoryOrigin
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
        tier: input.tier, origin: input.origin,
      }),
    ]
    if (!rawCandidates.length) return { items: [], omitted: false }

    const queryEmb = resolveQueryEmbeddingSync(input.query)
    documents.scheduleRecall(queryEmb.modelKey)
    const ftsScores = ftsBoostMap(input.query, rawCandidates)

    const prepared = rawCandidates.map((item) => ({
      item,
      id: item.id,
      text: item.text,
      triggers: item.triggers,
      tier: item.tier,
      validFrom: item.validFrom,
      importance: item.importance,
      embedding: documents.resolveDocumentEmbedding(item, queryEmb.modelKey),
      ftsBoost: ftsScores.get(item.id) ?? 0,
      pinnedBoost: item.scope === 'exchange' || item.scope === 'delegation' ? 0.35 : 0,
    }))

    const { scored } = scoreHybridCandidates(prepared, input.query, queryEmb, now)
    const withLengths = scored.map((entry) => ({
      ...entry,
      renderedLength: input.renderLength ? input.renderLength(entry.item) : entry.item.text.length,
    }))

    const { selected, omitted } = mmrSelectWithBudget(withLengths, {
      budgetChars: input.budgetChars ?? 4000,
      limit: input.limit,
      minRelevance: input.minRelevance ?? 0,
      lambda: input.mmrLambda ?? 0.75,
    })

    if (!selected.length && input.minRelevance && ftsScores.size) {
      const exact = mmrSelectWithBudget(withLengths.filter(row => ftsScores.has(row.item.id)), {
        budgetChars: input.budgetChars ?? 4000, limit: input.limit, minRelevance: 0, lambda: input.mmrLambda ?? 0.75,
      })
      return { items: exact.selected, omitted }
    }
    return { items: selected, omitted }
  }

  function contextForModel(input: ModelScope = {}) {
    const at = input.at ?? clock()
    return { at, memories: [...modelCandidates({ ...input, at })] }
  }

  async function recallAsync(input: Parameters<typeof recall>[0]) {
    await prepareQueryEmbedding(input.query)
    return recall(input)
  }

  return {
    ...documents,
    ftsBoostMap,
    modelCandidates,
    visibleByIds(ids: readonly string[], scope: ModelScope = {}) {
      return ids.length ? [...modelCandidates(scope, ids)] : []
    },
    contextForModel,
    recall,
    recallAsync,
    resolveQueryEmbeddingSync,
    prepareTextEmbedding,
    prepareQueryEmbedding,
  }
}
