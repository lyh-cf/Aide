import type Database from 'better-sqlite3'
import { MemoryRecord, type MemoryTier } from '@aide/contracts'
import { ftsQueryTokens } from '../../keywords.js'
import {
  LOCAL_MODEL_KEY,
  cacheCloudQueryEmbedding,
  deserializeEmbedding,
  embedLocalBatchAsync,
  embedLocalTextAsync,
  embedLocalTextSync,
  getCachedCloudQueryEmbedding,
  mmrSelectWithBudget,
  peekCachedLocalEmbedding,
  scoreHybridCandidates,
  serializeEmbedding,
  type HybridScoredItem,
  type ParsedEmbedding,
} from './embedder.js'

export type CloudEmbedService = {
  connection: () => { base: string; model: string; key: string } | null
  embed: (texts: string[], signal?: AbortSignal) => Promise<{ modelKey: string; vectors: Float32Array[] } | null>
}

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

export function composeEmbeddingText(text: string, triggers?: readonly string[] | null): string {
  return triggers && triggers.length ? `${text}\n${triggers.join(' ')}` : text
}

export function openRecall(db: Database.Database, options: MemoryOptions) {
  const clock = options.clock ?? Date.now
  const docEmbeddingCache = new Map<string, ParsedEmbedding>()
  const localFallbackCache = new Map<string, ParsedEmbedding>()
  const pendingCloudTasks = new Set<Promise<void>>()

  function scheduleCloudBackfill(id: string, composedText: string) {
    const cloud = options.embedding
    if (!cloud?.connection()) return
    const task = (async () => {
      try {
        if (!db.open) return
        const res = await cloud.embed([composedText])
        if (!res || !res.vectors[0] || !db.open) return
        const parsed: ParsedEmbedding = {
          kind: 'cloud_dense',
          dim: res.vectors[0].length,
          dense: res.vectors[0],
          tokens: [],
          modelKey: res.modelKey,
        }
        const blob = serializeEmbedding(parsed)
        const updated = db
          .prepare('UPDATE memories SET embedding = ?, embeddingModel = ? WHERE id = ?')
          .run(blob, res.modelKey, id).changes
        if (updated) {
          docEmbeddingCache.set(id, parsed)
        }
      } catch {}
    })()
    pendingCloudTasks.add(task)
    void task.finally(() => pendingCloudTasks.delete(task))
  }

  function writeLocalEmbeddingSync(id: string, text: string, triggers: readonly string[]): ParsedEmbedding {
    const composed = composeEmbeddingText(text, triggers)
    const emb = embedLocalTextSync(composed)
    const blob = serializeEmbedding(emb)
    db.prepare('UPDATE memories SET embedding = ?, embeddingModel = ? WHERE id = ?').run(blob, emb.modelKey, id)
    docEmbeddingCache.set(id, emb)
    localFallbackCache.set(id, emb)
    scheduleCloudBackfill(id, composed)
    return emb
  }

  function resolveDocumentEmbedding(item: typeof MemoryRecord._output, preferModelKey?: string | null): ParsedEmbedding {
    const cached = docEmbeddingCache.get(item.id)
    if (cached && (!preferModelKey || cached.modelKey === preferModelKey)) {
      return cached
    }
    const row = db.prepare('SELECT embedding, embeddingModel FROM memories WHERE id = ?').get(item.id) as
      | { embedding: Buffer | null; embeddingModel: string | null }
      | undefined
    if (row?.embedding) {
      const parsed = deserializeEmbedding(row.embedding, row.embeddingModel)
      if (parsed) {
        docEmbeddingCache.set(item.id, parsed)
        if (parsed.kind === 'colbert_local') localFallbackCache.set(item.id, parsed)
        if (!preferModelKey || parsed.modelKey === preferModelKey) return parsed
      }
    }
    if (preferModelKey === LOCAL_MODEL_KEY) {
      const localCached = localFallbackCache.get(item.id)
      if (localCached) return localCached
      const computed = embedLocalTextSync(composeEmbeddingText(item.text, item.triggers))
      localFallbackCache.set(item.id, computed)
      if (!row?.embedding) {
        db.prepare('UPDATE memories SET embedding = ?, embeddingModel = ? WHERE id = ?').run(
          serializeEmbedding(computed),
          computed.modelKey,
          item.id,
        )
        docEmbeddingCache.set(item.id, computed)
      }
      return computed
    }
    return writeLocalEmbeddingSync(item.id, item.text, item.triggers)
  }

  function resolveActiveCloudModelKey(): string | null {
    const conn = options.embedding?.connection()
    return conn ? `cloud:${conn.base}|${conn.model}` : null
  }

  function resolveQueryEmbeddingSync(query: string): ParsedEmbedding {
    const cloudKey = resolveActiveCloudModelKey()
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

  function resolveImmediateEmbedding(
    composed: string,
    tier: MemoryTier,
  ): { emb: ParsedEmbedding | null; blob: Buffer | null; modelKey: string | null } {
    const cached = peekCachedLocalEmbedding(composed)
    const emb = cached ?? (tier === 'episodic' ? embedLocalTextSync(composed) : null)
    return emb ? { emb, blob: serializeEmbedding(emb), modelKey: emb.modelKey } : { emb: null, blob: null, modelKey: null }
  }

  async function prepareLocalDocEmbeddings(): Promise<void> {
    while (db.open) {
      const missing = db
        .prepare("SELECT id, text, triggers FROM memories WHERE status = 'active' AND embedding IS NULL LIMIT 64")
        .all() as { id: string; text: string; triggers: string }[]
      if (!missing.length) return
      const composed = missing.map((m) => {
        let trigs: string[] = []
        try {
          const p = JSON.parse(m.triggers)
          if (Array.isArray(p)) trigs = p.filter((x): x is string => typeof x === 'string')
        } catch {}
        return composeEmbeddingText(m.text, trigs)
      })
      const batch = await embedLocalBatchAsync(composed)
      if (!db.open || batch.length !== missing.length) return
      const stmt = db.prepare('UPDATE memories SET embedding = ?, embeddingModel = ? WHERE id = ?')
      db.transaction(() => {
        for (let i = 0; i < missing.length; i++) {
          const emb = batch[i]!
          if (!stmt.run(serializeEmbedding(emb), emb.modelKey, missing[i]!.id).changes) continue
          docEmbeddingCache.set(missing[i]!.id, emb)
          localFallbackCache.set(missing[i]!.id, emb)
        }
      }).immediate()
      if (missing.length < 64) return
    }
  }

  async function prepareQueryEmbedding(query: string, signal?: AbortSignal): Promise<void> {
    const trimmed = query.trim()
    if (!trimmed) return
    const cloud = options.embedding
    const conn = cloud?.connection()
    if (cloud && conn) {
      const cloudKey = `cloud:${conn.base}|${conn.model}`
      let cloudReady = Boolean(getCachedCloudQueryEmbedding(trimmed, cloudKey))
      if (!cloudReady) {
        const qRes = await cloud.embed([trimmed], signal)
        if (qRes && qRes.vectors[0]) {
          cacheCloudQueryEmbedding(trimmed, qRes.modelKey, qRes.vectors[0])
          cloudReady = true
        }
      }
      if (cloudReady) {
        if (!db.open) return
        const missing = db
          .prepare(
            "SELECT id, text, triggers FROM memories WHERE status = 'active' AND (embeddingModel IS NULL OR embeddingModel != ?) LIMIT 64",
          )
          .all(cloudKey) as { id: string; text: string; triggers: string }[]
        if (!missing.length) return
        const texts = missing.map((m) => {
          let trigs: string[] = []
          try {
            const p = JSON.parse(m.triggers)
            if (Array.isArray(p)) trigs = p.filter((x): x is string => typeof x === 'string')
          } catch {}
          return composeEmbeddingText(m.text, trigs)
        })
        const batch = await cloud.embed(texts, signal)
        if (!batch || batch.vectors.length !== missing.length || !db.open) return
        const stmt = db.prepare('UPDATE memories SET embedding = ?, embeddingModel = ? WHERE id = ?')
        db.transaction(() => {
          for (let i = 0; i < missing.length; i++) {
            const vec = batch.vectors[i]!
            const parsed: ParsedEmbedding = {
              kind: 'cloud_dense',
              dim: vec.length,
              dense: vec,
              tokens: [],
              modelKey: batch.modelKey,
            }
            if (!stmt.run(serializeEmbedding(parsed), batch.modelKey, missing[i]!.id).changes) continue
            docEmbeddingCache.set(missing[i]!.id, parsed)
          }
        }).immediate()
        return
      }
    }
    await embedLocalTextAsync(trimmed)
    await prepareLocalDocEmbeddings()
  }

  async function syncEmbeddings(): Promise<void> {
    if (pendingCloudTasks.size > 0) {
      await Promise.allSettled([...pendingCloudTasks])
    }
  }

  type ModelScope = {
    delegation?: string
    exchange?: string
    at?: number
    tier?: MemoryTier
  }

  function* modelCandidates(input: ModelScope = {}) {
    const at = input.at ?? clock()
    const rows = db
      .prepare(
        `SELECT m.* FROM memories m
         WHERE m.status='active' AND m.validFrom<=? AND (m.validUntil IS NULL OR m.validUntil>?)
           AND (m.scope='global' OR (m.scope='delegation' AND m.scopeRef=?) OR (m.scope='exchange' AND m.scopeRef=?))
           AND (? IS NULL OR m.tier=?)
           AND NOT EXISTS (SELECT 1 FROM turns t WHERE t.id=m.sourceTurn AND t.memoryDisabled=1)
         ORDER BY CASE m.scope WHEN 'exchange' THEN 0 WHEN 'delegation' THEN 1 ELSE 2 END, m.created DESC, m.rowid DESC`,
      )
      .iterate(at, at, input.delegation ?? null, input.exchange ?? null, input.tier ?? null, input.tier ?? null)
    for (const row of rows) {
      const item = MemoryRecord.parse(row)
      yield item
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
    delegation?: string
    exchange?: string
    at?: number
    limit?: number
    budgetChars?: number
    minRelevance?: number
    mmrLambda?: number
    renderLength?: (item: typeof MemoryRecord._output) => number
  }): {
    items: HybridScoredItem<typeof MemoryRecord._output>[]
    omitted: boolean
  } {
    const now = input.at ?? clock()
    const rawCandidates = [
      ...modelCandidates({
        delegation: input.delegation,
        exchange: input.exchange,
        at: now,
        tier: input.tier,
      }),
    ]
    if (!rawCandidates.length) return { items: [], omitted: false }

    const queryEmb = resolveQueryEmbeddingSync(input.query)
    const preferKey = queryEmb.kind === 'cloud_dense' ? queryEmb.modelKey : LOCAL_MODEL_KEY
    const ftsScores = ftsBoostMap(input.query, rawCandidates)

    const prepared = rawCandidates.map((item) => ({
      item,
      id: item.id,
      text: item.text,
      triggers: item.triggers,
      tier: item.tier,
      validFrom: item.validFrom,
      importance: item.importance,
      embedding: resolveDocumentEmbedding(item, preferKey),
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
    docEmbeddingCache,
    localFallbackCache,
    scheduleCloudBackfill,
    resolveImmediateEmbedding,
    ftsBoostMap,
    modelCandidates,
    contextForModel,
    recall,
    recallAsync,
    resolveDocumentEmbedding,
    resolveQueryEmbeddingSync,
    prepareTextEmbedding,
    prepareQueryEmbedding,
    syncEmbeddings,
  }
}
