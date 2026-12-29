import { join } from 'node:path'
import type Database from 'better-sqlite3'
import type { CorpusCoverageInfo, RetrievalRuntimeStatus } from '@aide/contracts'
import type { Account } from './modules/account/index.js'
import type { AttachmentService, LibraryChangeEvent } from './modules/attachments/index.js'
import type { SandboxService } from './modules/sandbox/index.js'
import {
  activeOnnxModelKey,
  embedOnnxBatchAsync,
  embedOnnxTextAsync,
  isOnnxDownloading,
  isOnnxSemanticReady,
  setOnnxBackgroundPausePredicate,
  type CloudEmbedService,
} from './modules/memory/index.js'
import {
  openRetrieval,
  type RetrievalCorpus,
  type RetrievalEmbedder,
  type RetrievalReranker,
} from './modules/retrieval/index.js'

export function createRetrievalWiring(options: {
  home: string
  db: Database.Database
  account: Account
}) {
  const { home, db, account } = options
  const onnxModelDir = process.env.AIDE_ONNX_MODEL_DIR ?? join(home, 'models')
  let sandboxBusy = () => false
  let closed = false

  function memoryCloudModelKey(): string | null {
    if (!account.embedding.allowsCorpus('memory')) return null
    const conn = account.embedding.connection()
    return conn ? `cloud:${conn.base}|${conn.model}` : null
  }

  const memoryCloudEmbedding: CloudEmbedService = {
    connection: () => (account.embedding.allowsCorpus('memory') ? account.embedding.connection() : null),
    embed: (texts, signal) =>
      account.embedding.allowsCorpus('memory')
        ? account.embedding.embed(texts, signal, { corpus: 'memory' })
        : Promise.resolve(null),
  }

  const embedder: RetrievalEmbedder = {
    activeEncoderId(corpus, opts) {
      if (!opts?.incognito && account.embedding.allowsCorpus(corpus)) {
        const conn = account.embedding.connection()
        if (conn) return `cloud:${conn.base}|${conn.model}`
      }
      if (isOnnxSemanticReady(onnxModelDir)) {
        return activeOnnxModelKey(onnxModelDir)
      }
      return null
    },
    async embedQuery(corpus, query, opts) {
      if (!opts?.incognito && account.embedding.allowsCorpus(corpus)) {
        const res = await account.embedding.embed([query], opts?.signal, { corpus, incognito: opts?.incognito })
        if (res?.vectors[0]) return { encoderId: res.modelKey, vector: res.vectors[0] }
      }
      if (isOnnxSemanticReady(onnxModelDir)) {
        const parsed = await embedOnnxTextAsync(query, onnxModelDir, {
          role: 'query',
          priority: 'foreground',
          signal: opts?.signal,
        })
        if (parsed?.dense) return { encoderId: parsed.modelKey, vector: parsed.dense }
      }
      return null
    },
    async embedDocuments(corpus, texts, opts) {
      if (!texts.length) return null
      if (account.embedding.allowsCorpus(corpus)) {
        const res = await account.embedding.embed(texts, opts?.signal, { corpus })
        if (res && res.vectors.length === texts.length) {
          return { encoderId: res.modelKey, vectors: res.vectors }
        }
      }
      if (isOnnxSemanticReady(onnxModelDir)) {
        const raw = await embedOnnxBatchAsync(texts, onnxModelDir, {
          role: 'document',
          priority: 'background',
          signal: opts?.signal,
        })
        if (raw && raw.length === texts.length && raw.every((v) => Boolean(v?.dense))) {
          return {
            encoderId: raw[0]?.modelKey ?? activeOnnxModelKey(onnxModelDir),
            vectors: raw.map((v) => v!.dense!),
          }
        }
      }
      return null
    },
  }

  const reranker: RetrievalReranker = {
    isEnabled(corpus, opts) {
      return account.rerank.allowsCorpus(corpus, opts)
    },
    rerank(corpus, query, documents, opts) {
      return account.rerank.rerank(corpus, query, documents, opts)
    },
  }

  const retrieval = openRetrieval({ home, db, embedder, reranker })

  function memoryCoverage(): CorpusCoverageInfo {
    if (!db.open) return { totalSources: 0, partialSources: 0, totalChunks: 0, vectorizedChunks: 0 }
    try {
      const total = Number(
        db.prepare("SELECT COUNT(*) FROM memories WHERE status='active'").pluck().get() ?? 0,
      )
      const activeKey =
        memoryCloudModelKey() ??
        (isOnnxSemanticReady(onnxModelDir)
          ? activeOnnxModelKey(onnxModelDir)
          : process.platform === 'darwin'
            ? 'local:nl300'
            : null)
      const vectorized = activeKey
        ? Number(
            db
              .prepare(
                `SELECT COUNT(*) FROM memory_embeddings e
                 JOIN memories m ON m.id = e.memory_id
                 WHERE m.status='active' AND e.model=?`,
              )
              .pluck()
              .get(activeKey) ?? 0,
          )
        : 0
      return {
        totalSources: total,
        partialSources: 0,
        totalChunks: total,
        vectorizedChunks: vectorized,
      }
    } catch {
      return { totalSources: 0, partialSources: 0, totalChunks: 0, vectorizedChunks: 0 }
    }
  }

  account.embedding.setRuntimeInspector(() => {
    const cloudConn = account.embedding.connection()
    const onnxReady = isOnnxSemanticReady(onnxModelDir)
    const onnxLoading = !onnxReady && isOnnxDownloading()
    const darwinNl = process.platform === 'darwin'
    const localAvailable = onnxReady || darwinNl
    const runtimeStatus: RetrievalRuntimeStatus = cloudConn
      ? 'cloud_ready'
      : onnxReady
        ? 'local_ready'
        : onnxLoading
          ? 'local_loading'
          : darwinNl
            ? 'local_ready'
            : 'lexical_only'
    const activeModel = cloudConn
      ? `cloud:${cloudConn.model}`
      : onnxReady
        ? activeOnnxModelKey(onnxModelDir)
        : darwinNl
          ? 'local:nl300'
          : null
    const histCov = retrieval.coverage('history')
    const libCov = retrieval.coverage('library')
    return {
      localAvailable,
      runtimeStatus,
      activeModel,
      coverage: {
        memory: memoryCoverage(),
        history: {
          totalSources: histCov.totalSources,
          partialSources: histCov.partialSources,
          totalChunks: histCov.totalChunks,
          vectorizedChunks: histCov.vectorizedChunks,
        },
        library: {
          totalSources: libCov.totalSources,
          partialSources: libCov.partialSources,
          totalChunks: libCov.totalChunks,
          vectorizedChunks: libCov.vectorizedChunks,
        },
      },
    }
  })

  async function rerankMemories(query: string, documents: string[], signal?: AbortSignal) {
    if (!account.rerank.allowsCorpus('memory')) return { ok: false as const, fallback: true as const }
    const res = await account.rerank.rerank('memory', query, documents, { signal })
    if (!res.ok) return res
    return { ok: true as const, scores: res.scores, threshold: res.threshold }
  }

  let libraryQueue = Promise.resolve()

  function scheduleLibraryIndex(attachments: AttachmentService, ids?: string[]) {
    if (closed) return
    libraryQueue = libraryQueue
      .then(async () => {
        if (closed || !db.open) return
        const files = attachments.listLibrary()
        retrieval.pruneMissingSources('library', new Set(files.map((f) => f.id)))
        const target = ids ? files.filter((f) => ids.includes(f.id)) : files
        for (const file of target) {
          if (closed || !db.open) return
          const extracted = await attachments.extractPlainText(file.id).catch(() => null)
          if (!extracted || closed) continue
          retrieval.indexLibraryDocument({
            sourceId: file.id,
            sourceDigest: file.digest,
            name: file.name,
            title: file.title,
            note: file.note,
            text: extracted.text,
            unit: extracted.unit,
            status: extracted.status,
            extractionVersion: extracted.extractionVersion,
          })
        }
        if (!closed && !sandboxBusy()) {
          await retrieval.backfillVectors('library', { maxChunks: 24 }).catch(() => 0)
        }
      })
      .catch(() => {})
  }

  function handleLibraryChange(attachments: AttachmentService, event: LibraryChangeEvent) {
    if (closed) return
    if (event.kind === 'remove') {
      retrieval.invalidateSource('library', event.id)
      return
    }
    scheduleLibraryIndex(attachments, [event.id])
  }

  function bindSandbox(sandbox: SandboxService) {
    sandboxBusy = () => Boolean(sandbox.hasActiveRuns?.())
    setOnnxBackgroundPausePredicate(() => Boolean(sandbox.hasActiveRuns?.()))
  }

  function kickoffBackfill(attachments: AttachmentService, corpora: RetrievalCorpus[] = ['library', 'history']) {
    if (closed) return
    if (corpora.includes('library')) scheduleLibraryIndex(attachments)
    if (corpora.includes('history') && !sandboxBusy()) {
      void retrieval.backfillVectors('history', { maxChunks: 24 }).catch(() => 0)
    }
  }

  function close() {
    closed = true
    setOnnxBackgroundPausePredicate(null)
    account.embedding.setRuntimeInspector(null)
    retrieval.close()
  }

  return {
    retrieval,
    memoryCloudEmbedding,
    rerankMemories,
    handleLibraryChange,
    bindSandbox,
    kickoffBackfill,
    close,
  }
}
