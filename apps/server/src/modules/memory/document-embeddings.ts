import type Database from 'better-sqlite3'
import { setImmediate } from 'node:timers/promises'
import type { MemoryRecord, MemoryTier } from '@aide/contracts'
import {
  activeOnnxModelKey,
  deserializeEmbedding,
  embedLocalBatchAsync,
  embedLocalTextSync,
  embedOnnxBatchAsync,
  isKnownOnnxModelKey,
  isOnnxSemanticReady,
  LOCAL_MODEL_KEY,
  peekCachedLocalEmbedding,
  peekCachedOnnxEmbedding,
  serializeEmbedding,
  validStoredEmbedding,
  type ParsedEmbedding,
} from './embedder.js'

export type CloudEmbedService = {
  connection: () => { base: string; model: string; key: string } | null
  embed: (texts: string[], signal?: AbortSignal) => Promise<{ modelKey: string; vectors: Float32Array[] } | null>
}

export function composeEmbeddingText(text: string, triggers?: readonly string[] | null): string {
  return triggers?.length ? `${text}\n${triggers.join(' ')}` : text
}

export type EmbeddingDatabase = Database.Database & { readonly closeSignal?: AbortSignal }
export type DocumentSnapshot = {
  rowid: number
  id: string
  contentRevision: number
  text: string
  triggers: string
  embedding: Buffer | null
  embeddingModel: string | null
}
type Cached = { revision: number; vector: ParsedEmbedding }
// The configured provider stays pinned even when the query fell back to a local model.
type Target = { provider: string | null; model: string }
type Batch = Target & { rows: DocumentSnapshot[] }
const batchSize = 64
const maxScanRows = batchSize * 4
const cacheCapacity = 512
const fields = 'rowid, id, contentRevision, text, triggers, embedding, embeddingModel'
const unchanged = `id=? AND status='active' AND contentRevision=? AND text=? AND triggers=? AND embeddingModel IS ?`

function cacheVector(cache: Map<string, Cached>, row: DocumentSnapshot, vector: ParsedEmbedding) {
  cache.delete(row.id)
  cache.set(row.id, { revision: row.contentRevision, vector })
  if (cache.size > cacheCapacity) cache.delete(cache.keys().next().value!)
}

function cachedVector(cache: Map<string, Cached>, row: DocumentSnapshot, key: string) {
  const hit = cache.get(row.id)
  return hit?.revision === row.contentRevision && hit.vector.modelKey === key ? hit.vector : null
}

function matchesModel(row: DocumentSnapshot, key: string) {
  return row.embeddingModel === key && validStoredEmbedding(row.embedding, key)
}

export function openDocumentEmbeddings(
  db: EmbeddingDatabase,
  cloud?: CloudEmbedService,
  onnxModelDir?: string | null,
) {
  const docEmbeddingCache = new Map<string, Cached>()
  const localFallbackCache = new Map<string, Cached>()
  const rowSnapshots = new WeakMap<object, DocumentSnapshot>()
  const read = db.prepare<[string], DocumentSnapshot>(`SELECT ${fields} FROM memories WHERE id=? AND status='active'`)
  const page = db.prepare<[number, number, number], DocumentSnapshot>(`SELECT ${fields} FROM memories
    WHERE rowid>? AND rowid<=? AND status='active' ORDER BY rowid LIMIT ?`)
  const update = db.prepare(`UPDATE memories SET embedding=?, embeddingModel=? WHERE ${unchanged}`)
  const current = db.prepare(`SELECT 1 FROM memories WHERE ${unchanged}`)

  function attachDocumentSnapshot(item: object, row: DocumentSnapshot) {
    rowSnapshots.set(item, row)
  }

  function currentCloudModelKey() {
    const conn = cloud?.connection()
    return conn ? `cloud:${conn.base}|${conn.model}` : null
  }

  function resolveImmediateEmbedding(text: string, tier: MemoryTier) {
    const onnxKey = onnxModelDir ? activeOnnxModelKey(onnxModelDir) : null
    const onnxHit = onnxModelDir && onnxKey && !currentCloudModelKey() && isOnnxSemanticReady(onnxModelDir)
      ? peekCachedOnnxEmbedding(text, 'document', onnxKey)
      : null
    const localCandidate =
      onnxHit ??
      peekCachedLocalEmbedding(text) ??
      (tier === 'episodic' && !currentCloudModelKey() ? embedLocalTextSync(text) : null)
    // Never persist hash fallback blobs on Linux when no real semantic encoder is available.
    const emb = localCandidate && localCandidate.kind !== 'ngram_fallback' ? localCandidate : null
    return { blob: emb ? serializeEmbedding(emb) : null, modelKey: emb?.modelKey ?? null }
  }

  // Foreground ranking is read-only. A missing or incompatible vector contributes no semantic score.
  function resolveDocumentEmbedding(item: typeof MemoryRecord._output, preferModelKey?: string | null) {
    const row = rowSnapshots.get(item) ?? read.get(item.id)
    if (!row) return null
    const onnxKey = onnxModelDir ? activeOnnxModelKey(onnxModelDir) : null
    const key = preferModelKey ?? currentCloudModelKey() ??
      (isKnownOnnxModelKey(row.embeddingModel)
        ? row.embeddingModel!
        : onnxKey && isOnnxSemanticReady(onnxModelDir)
          ? onnxKey
          : LOCAL_MODEL_KEY)
    if (key === 'fallback:ngram256') return null
    if (row.embeddingModel === key) {
      const hit = cachedVector(docEmbeddingCache, row, key)
      if (hit && validStoredEmbedding(row.embedding, key)) return hit
      const stored = deserializeEmbedding(row.embedding, key)
      if (stored && stored.kind !== 'ngram_fallback') {
        cacheVector(docEmbeddingCache, row, stored)
        return stored
      }
    }
    if (isKnownOnnxModelKey(key)) {
      const fallback = cachedVector(localFallbackCache, row, key)
      if (fallback) return fallback
      const cached = peekCachedOnnxEmbedding(composeEmbeddingText(row.text, JSON.parse(row.triggers)), 'document', key)
      if (cached?.modelKey === key) return cached
    }
    if (key === LOCAL_MODEL_KEY) {
      const fallback = cachedVector(localFallbackCache, row, key)
      if (fallback) return fallback
      const local = peekCachedLocalEmbedding(composeEmbeddingText(row.text, JSON.parse(row.triggers)))
      if (local?.modelKey === key && local.kind !== 'ngram_fallback') return local
    }
    return null
  }

  const commit = db.transaction((rows: DocumentSnapshot[], vectors: ParsedEmbedding[], cacheOnly: boolean) => {
    const saved: { row: DocumentSnapshot; vector: ParsedEmbedding }[] = []
    for (const [i, row] of rows.entries()) {
      const vector = vectors[i]!
      const fence = [row.id, row.contentRevision, row.text, row.triggers, row.embeddingModel]
      const matched = cacheOnly
        ? current.get(...fence)
        : update.run(serializeEmbedding(vector), vector.modelKey, ...fence).changes > 0
      if (matched) saved.push({ row, vector })
    }
    return saved
  })

  // A failed sweep spends its one attempt. The next query tries a smaller, different range.
  const pending = new Map<string, { provider: string; order: number }>()
  let writeOrder = 0
  let limitProvider: string | null = null
  let providerLimit = batchSize
  let successes = 0
  let cursor = 0
  let lastTarget: Target | undefined

  async function fill({ rows, provider, model }: Batch, signal: AbortSignal) {
    const texts = rows.map(row => composeEmbeddingText(row.text, JSON.parse(row.triggers)))
    const cacheOnly = provider !== null && provider !== model
    let vectors: ParsedEmbedding[]
    if (model === provider) {
      const started = writeOrder
      const result = await cloud?.embed(texts, signal).catch(() => null)
      if (!db.open || signal.aborted || currentCloudModelKey() !== provider) return
      if (!result || result.modelKey !== provider || result.vectors.length !== rows.length) {
        if (rows.length > 1) providerLimit = Math.max(1, Math.floor(rows.length / 2))
        else if (providerLimit === 1) {
          // Even one document failed. Leave the backlog for future sweeps, keeping newer edits.
          for (const [id, item] of pending) if (item.order <= started) pending.delete(id)
        }
        successes = 0
        return
      }
      if (rows.length === providerLimit && providerLimit < batchSize && ++successes >= 4) {
        providerLimit = Math.min(batchSize, providerLimit * 2)
        successes = 0
      }
      vectors = result.vectors.map(dense => ({
        kind: 'cloud_dense', dim: dense.length, dense, tokens: [], modelKey: result.modelKey,
      }))
    } else if (isKnownOnnxModelKey(model) && onnxModelDir) {
      const onnxVectors = await embedOnnxBatchAsync(texts, onnxModelDir, {
        cache: false,
        role: 'document',
        priority: 'background',
        signal,
      })
      if (!onnxVectors || onnxVectors.length !== rows.length || onnxVectors.some(v => v.modelKey !== model)) return
      vectors = onnxVectors
    } else {
      // Document inference may read the query cache, but never publishes unfenced text into it.
      vectors = await embedLocalBatchAsync(texts, { cache: false })
      if (vectors.length !== rows.length || vectors.some(vector => vector.modelKey !== model || vector.kind === 'ngram_fallback')) return
    }
    if (!db.open || signal.aborted || currentCloudModelKey() !== provider) return

    // An outage may only populate the per-home fallback cache after rechecking the live rows.
    const saved = cacheOnly ? commit.deferred(rows, vectors, true) : commit.immediate(rows, vectors, false)
    for (const { row, vector } of saved) {
      if (!cacheOnly) cacheVector(docEmbeddingCache, row, vector)
      const local = model === provider ? deserializeEmbedding(row.embedding, row.embeddingModel) : vector
      if (local && local.kind !== 'cloud_dense') cacheVector(localFallbackCache, row, local)
    }
  }

  let scan: Target | undefined
  let worker: Promise<void> | undefined
  let active: (Target & { ids: Set<string>; controller: AbortController }) | undefined

  function invalidateDocument(id: string) {
    docEmbeddingCache.delete(id)
    localFallbackCache.delete(id)
    pending.delete(id)
    if (active?.ids.delete(id) && !active.ids.size) active.controller.abort()
  }

  function sweep(target: Target): Batch {
    if (lastTarget?.model !== target.model || lastTarget.provider !== target.provider) cursor = 0
    lastTarget = target
    const rows: DocumentSnapshot[] = []
    const limit = target.model === target.provider ? providerLimit : batchSize
    const start = cursor
    // Inspect a bounded page even on a fully indexed home. Wrap at most once per sweep.
    let remaining = maxScanRows
    const cacheOnly = target.provider !== null && target.provider !== target.model
    for (const [after, through] of [[start, Number.MAX_SAFE_INTEGER], [0, start]] as const) {
      if (through === 0) break
      for (const row of page.iterate(after, through, remaining)) {
        cursor = row.rowid
        if (!matchesModel(row, target.model) && !(cacheOnly && cachedVector(localFallbackCache, row, target.model))) {
          rows.push(row)
        }
        remaining--
        if (!remaining || rows.length === limit) return { ...target, rows }
      }
    }
    return { ...target, rows }
  }

  function takeBatch(provider: string | null): Batch | undefined {
    if (provider && pending.size) {
      const rows: DocumentSnapshot[] = []
      for (const [id, target] of pending) {
        pending.delete(id)
        if (target.provider !== provider) continue
        const row = read.get(id)
        if (row && !matchesModel(row, provider)) rows.push(row)
        if (rows.length === providerLimit) break
      }
      if (rows.length) return { provider, model: provider, rows }
    } else if (!provider) pending.clear()
    const target = scan
    scan = undefined
    if (target?.provider === provider) return sweep(target)
  }

  async function drain() {
    try {
      while (db.open && (scan || pending.size)) {
        const provider = currentCloudModelKey()
        if (limitProvider !== provider) {
          limitProvider = provider
          providerLimit = batchSize
          successes = 0
        }
        const batch = takeBatch(provider)
        if (!batch?.rows.length) break
        const controller = new AbortController()
        active = { ids: new Set(batch.rows.map(row => row.id)), provider, model: batch.model, controller }
        const signal = controller.signal
        const close = () => controller.abort()
        db.closeSignal?.addEventListener('abort', close, { once: true })
        // An obsolete edit cannot block its replacement, even if the transport ignores abort.
        let cancel!: () => void
        const cancelled = new Promise<void>(resolve => { cancel = resolve })
        signal.addEventListener('abort', cancel, { once: true })
        try {
          await Promise.race([fill(batch, signal), cancelled])
        } catch {
          // Leave failed rows eligible for a later recall, without a retry loop.
        } finally {
          signal.removeEventListener('abort', cancel)
          db.closeSignal?.removeEventListener('abort', close)
          active = undefined
        }
      }
    } catch {
      // A configuration or SQLite read failure must not cause an unhandled background rejection.
      pending.clear()
      scan = undefined
    } finally {
      worker = undefined
      if (!db.open) pending.clear()
    }
  }

  function enqueueDocument(id: string) {
    invalidateDocument(id)
    const key = currentCloudModelKey()
    if (!db.open || !key) return
    if (active && active.provider !== key) active.controller.abort()
    pending.set(id, { provider: key, order: ++writeOrder })
    worker ??= setImmediate().then(drain)
  }

  function scheduleBackfill(provider: string | null, model: string) {
    if (!db.open || currentCloudModelKey() !== provider) return
    if (model !== provider && !isKnownOnnxModelKey(model) && model !== LOCAL_MODEL_KEY) return
    if (active && active.provider !== provider) active.controller.abort()
    if (active?.model === model && !active.controller.signal.aborted) return
    scan = { provider, model }
    worker ??= setImmediate().then(drain)
  }

  function scheduleRecall(queryModel: string) {
    const provider = currentCloudModelKey()
    // A prepared query may already have requested a cache-only sweep during an outage.
    if (scan?.provider === provider || (active?.provider === provider && !active.controller.signal.aborted)) return
    scheduleBackfill(provider, provider ?? queryModel)
  }

  async function syncEmbeddings() {
    if (!db.open) active?.controller.abort()
    while (worker) await worker
  }

  return {
    attachDocumentSnapshot, currentCloudModelKey, enqueueDocument, invalidateDocument, scheduleBackfill, scheduleRecall,
    syncEmbeddings, resolveImmediateEmbedding, resolveDocumentEmbedding,
  }
}
