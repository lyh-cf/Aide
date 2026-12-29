import Database from 'better-sqlite3'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { OffsetUnit } from './chunker.js'
import { buildBigramsIndexField, buildUnifiedFtsMatch, buildWordsIndexField } from './lexical.js'

export type RetrievalCorpus = 'history' | 'library'
export type SourceIndexStatus = 'complete' | 'partial' | 'unsupported' | 'failed'

export const CACHE_SCHEMA_VERSION = 'v1'
export const MAX_LIBRARY_TOTAL_CHUNKS = 20_000
export const MAX_LIBRARY_CHUNKS_PER_FILE = 500
export const MAX_HISTORY_CHUNKS_PER_TURN = 80

export type StoredChunkRow = {
  chunkId: string
  sourceId: string
  generation: number
  sourceDigest: string
  contentDigest: string
  chunkIdx: number
  part: 'question' | 'answer' | 'body'
  unit: OffsetUnit
  startOffset: number
  endOffset: number
  heading: string
  prefixText: string
  chunkText: string
  extractionVersion: string
}

export type SourceStateRow = {
  corpus: RetrievalCorpus
  sourceId: string
  generation: number
  contentDigest: string
  status: SourceIndexStatus
  chunkCount: number
  updatedAt: number
}

type FlatVectorMatrix = {
  encoderId: string
  dim: number
  chunkIds: string[]
  flat: Float32Array
}

function createSchema(db: Database.Database) {
  // Separate per-corpus FTS5 tables prevent cross-corpus IDF/avgdl drift (e.g. library docs distorting history BM25).
  db.exec(`
    CREATE TABLE IF NOT EXISTS cache_meta(
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS corpus_source_state(
      corpus TEXT NOT NULL,
      source_id TEXT NOT NULL,
      generation INTEGER NOT NULL DEFAULT 0,
      content_digest TEXT NOT NULL,
      status TEXT NOT NULL,
      chunk_count INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (corpus, source_id)
    );

    CREATE TABLE IF NOT EXISTS corpus_encoder_state(
      corpus TEXT PRIMARY KEY,
      encoder_id TEXT NOT NULL,
      dim INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS history_chunks(
      chunk_id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      source_digest TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      chunk_idx INTEGER NOT NULL,
      part TEXT NOT NULL,
      unit TEXT NOT NULL,
      start_offset INTEGER NOT NULL,
      end_offset INTEGER NOT NULL,
      heading TEXT NOT NULL,
      prefix_text TEXT NOT NULL,
      chunk_text TEXT NOT NULL,
      extraction_version TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_history_chunks_source ON history_chunks(source_id);

    CREATE VIRTUAL TABLE IF NOT EXISTS history_chunks_fts USING fts5(
      chunk_id UNINDEXED,
      words,
      bigrams,
      tokenize='unicode61 tokenchars ''._-/%'''
    );

    CREATE TABLE IF NOT EXISTS history_chunk_vectors(
      chunk_id TEXT NOT NULL,
      encoder_id TEXT NOT NULL,
      dim INTEGER NOT NULL,
      vector_blob BLOB NOT NULL,
      PRIMARY KEY (chunk_id, encoder_id),
      FOREIGN KEY (chunk_id) REFERENCES history_chunks(chunk_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_history_vec_encoder ON history_chunk_vectors(encoder_id);

    CREATE TABLE IF NOT EXISTS library_chunks(
      chunk_id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      source_digest TEXT NOT NULL,
      content_digest TEXT NOT NULL,
      chunk_idx INTEGER NOT NULL,
      part TEXT NOT NULL,
      unit TEXT NOT NULL,
      start_offset INTEGER NOT NULL,
      end_offset INTEGER NOT NULL,
      heading TEXT NOT NULL,
      prefix_text TEXT NOT NULL,
      chunk_text TEXT NOT NULL,
      extraction_version TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_library_chunks_source ON library_chunks(source_id);

    CREATE VIRTUAL TABLE IF NOT EXISTS library_chunks_fts USING fts5(
      chunk_id UNINDEXED,
      words,
      bigrams,
      tokenize='unicode61 tokenchars ''._-/%'''
    );

    CREATE TABLE IF NOT EXISTS library_chunk_vectors(
      chunk_id TEXT NOT NULL,
      encoder_id TEXT NOT NULL,
      dim INTEGER NOT NULL,
      vector_blob BLOB NOT NULL,
      PRIMARY KEY (chunk_id, encoder_id),
      FOREIGN KEY (chunk_id) REFERENCES library_chunks(chunk_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_library_vec_encoder ON library_chunk_vectors(encoder_id);
  `)
}

function tableNames(corpus: RetrievalCorpus) {
  return corpus === 'history'
    ? { chunks: 'history_chunks', fts: 'history_chunks_fts', vecs: 'history_chunk_vectors' }
    : { chunks: 'library_chunks', fts: 'library_chunks_fts', vecs: 'library_chunk_vectors' }
}

function float32ToBuffer(vec: Float32Array): Buffer {
  const buf = Buffer.allocUnsafe(vec.length * 4)
  for (let i = 0; i < vec.length; i++) buf.writeFloatLE(vec[i] ?? 0, i * 4)
  return buf
}

export function openRetrievalCacheDb(home: string, canonicalIdentity: string) {
  const dir = join(home, 'cache', 'retrieval')
  const dbPath = join(dir, 'index.sqlite')

  function openFresh(): Database.Database {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const db = new Database(dbPath)
    db.pragma('journal_mode = WAL')
    db.pragma('synchronous = NORMAL')
    db.pragma('foreign_keys = ON')
    db.pragma('busy_timeout = 1500')
    createSchema(db)
    return db
  }

  function wipeFiles() {
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        rmSync(`${dbPath}${suffix}`, { force: true })
      } catch {}
    }
  }

  let db: Database.Database
  try {
    db = openFresh()
    const storedSchema = db.prepare("SELECT value FROM cache_meta WHERE key='schema_version'").pluck().get() as
      | string
      | undefined
    const storedIdentity = db.prepare("SELECT value FROM cache_meta WHERE key='canonical_identity'").pluck().get() as
      | string
      | undefined
    if (
      (storedSchema && storedSchema !== CACHE_SCHEMA_VERSION) ||
      (storedIdentity && storedIdentity !== canonicalIdentity)
    ) {
      db.close()
      wipeFiles()
      db = openFresh()
    }
    db.prepare('INSERT OR REPLACE INTO cache_meta(key, value) VALUES(?, ?)').run('schema_version', CACHE_SCHEMA_VERSION)
    db.prepare('INSERT OR REPLACE INTO cache_meta(key, value) VALUES(?, ?)').run('canonical_identity', canonicalIdentity)
  } catch {
    wipeFiles()
    db = openFresh()
    db.prepare('INSERT OR REPLACE INTO cache_meta(key, value) VALUES(?, ?)').run('schema_version', CACHE_SCHEMA_VERSION)
    db.prepare('INSERT OR REPLACE INTO cache_meta(key, value) VALUES(?, ?)').run('canonical_identity', canonicalIdentity)
  }

  const vectorCache = new Map<string, FlatVectorMatrix>()
  const invalidateMatrix = (corpus: RetrievalCorpus, encoderId?: string) => {
    for (const key of vectorCache.keys()) {
      if (key.startsWith(`${corpus}::`) && (!encoderId || key === `${corpus}::${encoderId}`)) {
        vectorCache.delete(key)
      }
    }
  }

  function getSourceState(corpus: RetrievalCorpus, sourceId: string): SourceStateRow | null {
    const row = db
      .prepare<[string, string], {
        corpus: RetrievalCorpus
        source_id: string
        generation: number
        content_digest: string
        status: SourceIndexStatus
        chunk_count: number
        updated_at: number
      }>('SELECT * FROM corpus_source_state WHERE corpus=? AND source_id=?')
      .get(corpus, sourceId)
    if (!row) return null
    return {
      corpus: row.corpus,
      sourceId: row.source_id,
      generation: row.generation,
      contentDigest: row.content_digest,
      status: row.status,
      chunkCount: row.chunk_count,
      updatedAt: row.updated_at,
    }
  }

  function totalChunkCount(corpus: RetrievalCorpus): number {
    const { chunks } = tableNames(corpus)
    return Number(db.prepare(`SELECT COUNT(*) FROM ${chunks}`).pluck().get() ?? 0)
  }

  function replaceSourceChunks(
    corpus: RetrievalCorpus,
    sourceId: string,
    generation: number,
    contentDigest: string,
    status: SourceIndexStatus,
    rows: readonly StoredChunkRow[],
  ) {
    const { chunks, fts } = tableNames(corpus)
    const now = Date.now()
    db.transaction(() => {
      const oldIds = db.prepare<[string], string>(`SELECT chunk_id FROM ${chunks} WHERE source_id=?`).pluck().all(sourceId)
      if (oldIds.length) {
        const delFts = db.prepare(`DELETE FROM ${fts} WHERE chunk_id=?`)
        for (const id of oldIds) delFts.run(id)
        db.prepare(`DELETE FROM ${chunks} WHERE source_id=?`).run(sourceId)
      }
      const insChunk = db.prepare(
        `INSERT INTO ${chunks}(
          chunk_id, source_id, generation, source_digest, content_digest, chunk_idx,
          part, unit, start_offset, end_offset, heading, prefix_text, chunk_text, extraction_version
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      const insFts = db.prepare(`INSERT INTO ${fts}(chunk_id, words, bigrams) VALUES(?, ?, ?)`)
      for (const r of rows) {
        insChunk.run(
          r.chunkId, r.sourceId, r.generation, r.sourceDigest, r.contentDigest, r.chunkIdx,
          r.part, r.unit, r.startOffset, r.endOffset, r.heading, r.prefixText, r.chunkText, r.extractionVersion,
        )
        const searchable = `${r.prefixText}${r.chunkText}`
        insFts.run(r.chunkId, buildWordsIndexField(searchable), buildBigramsIndexField(searchable))
      }
      db.prepare(
        `INSERT OR REPLACE INTO corpus_source_state(corpus, source_id, generation, content_digest, status, chunk_count, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?)`,
      ).run(corpus, sourceId, generation, contentDigest, status, rows.length, now)
    }).immediate()
    invalidateMatrix(corpus)
  }

  function deleteSource(corpus: RetrievalCorpus, sourceId: string) {
    const { chunks, fts } = tableNames(corpus)
    db.transaction(() => {
      const oldIds = db.prepare<[string], string>(`SELECT chunk_id FROM ${chunks} WHERE source_id=?`).pluck().all(sourceId)
      if (oldIds.length) {
        const delFts = db.prepare(`DELETE FROM ${fts} WHERE chunk_id=?`)
        for (const id of oldIds) delFts.run(id)
        db.prepare(`DELETE FROM ${chunks} WHERE source_id=?`).run(sourceId)
      }
      db.prepare('DELETE FROM corpus_source_state WHERE corpus=? AND source_id=?').run(corpus, sourceId)
    }).immediate()
    invalidateMatrix(corpus)
  }

  function upsertChunkVectors(
    corpus: RetrievalCorpus,
    encoderId: string,
    dim: number,
    entries: readonly { chunkId: string; vector: Float32Array }[],
  ) {
    if (!entries.length) return
    const { chunks, vecs } = tableNames(corpus)
    const now = Date.now()
    db.transaction(() => {
      const existsStmt = db.prepare<[string], number>(`SELECT 1 FROM ${chunks} WHERE chunk_id=?`)
      const insVec = db.prepare(
        `INSERT OR REPLACE INTO ${vecs}(chunk_id, encoder_id, dim, vector_blob) VALUES(?, ?, ?, ?)`,
      )
      for (const e of entries) {
        if (e.vector.length !== dim) continue
        if (!existsStmt.get(e.chunkId)) continue
        insVec.run(e.chunkId, encoderId, dim, float32ToBuffer(e.vector))
      }
      db.prepare(
        `INSERT OR REPLACE INTO corpus_encoder_state(corpus, encoder_id, dim, updated_at) VALUES(?, ?, ?, ?)`,
      ).run(corpus, encoderId, dim, now)
    }).immediate()
    invalidateMatrix(corpus, encoderId)
  }

  function listChunksMissingVector(
    corpus: RetrievalCorpus,
    encoderId: string,
    limit: number,
  ): { chunkId: string; sourceId: string; embedText: string }[] {
    const { chunks, vecs } = tableNames(corpus)
    const rows = db
      .prepare<[string, number], { chunk_id: string; source_id: string; prefix_text: string; chunk_text: string }>(
        `SELECT c.chunk_id, c.source_id, c.prefix_text, c.chunk_text
         FROM ${chunks} c
         LEFT JOIN ${vecs} v ON v.chunk_id = c.chunk_id AND v.encoder_id = ?
         WHERE v.chunk_id IS NULL
         ORDER BY c.rowid DESC
         LIMIT ?`,
      )
      .all(encoderId, limit)
    return rows.map((r) => ({
      chunkId: r.chunk_id,
      sourceId: r.source_id,
      embedText: `${r.prefix_text}${r.chunk_text}`,
    }))
  }

  function searchFts(corpus: RetrievalCorpus, query: string, limit = 80): { id: string; score: number }[] {
    const matchExpr = buildUnifiedFtsMatch(query)
    if (!matchExpr) return []
    const { fts } = tableNames(corpus)
    try {
      return db
        .prepare<[string, number], { id: string; score: number }>(
          `SELECT chunk_id AS id, -bm25(${fts}, 0.0, 3.0, 1.0) AS score
           FROM ${fts} WHERE ${fts} MATCH ? ORDER BY score DESC LIMIT ?`,
        )
        .all(matchExpr, limit)
    } catch {
      return []
    }
  }

  function scanRareIds(corpus: RetrievalCorpus, rareIds: readonly string[], limit = 24): string[] {
    if (!rareIds.length) return []
    const { chunks } = tableNames(corpus)
    const ids = new Set<string>()
    const stmt = db.prepare<[string, number], string>(
      `SELECT chunk_id FROM ${chunks} WHERE lower(prefix_text || chunk_text) LIKE ? ESCAPE '\\' LIMIT ?`,
    )
    for (const tok of rareIds.slice(0, 4)) {
      const escaped = tok.toLowerCase().replace(/[\\%_]/g, '\\$&')
      for (const id of stmt.pluck().all(`%${escaped}%`, limit)) ids.add(id)
    }
    return [...ids]
  }

  function getFlatMatrix(corpus: RetrievalCorpus, encoderId: string, dim: number): FlatVectorMatrix | null {
    const cacheKey = `${corpus}::${encoderId}`
    const cached = vectorCache.get(cacheKey)
    if (cached && cached.dim === dim) return cached
    const { vecs } = tableNames(corpus)
    const rows = db
      .prepare<[string, number], { chunk_id: string; vector_blob: Buffer }>(
        `SELECT chunk_id, vector_blob FROM ${vecs} WHERE encoder_id=? AND dim=?`,
      )
      .all(encoderId, dim)
    if (!rows.length) return null
    const expectedBytes = dim * 4
    const validRows = rows.filter((r) => r.vector_blob.byteLength === expectedBytes)
    if (!validRows.length) return null
    const chunkIds = new Array<string>(validRows.length)
    const flat = new Float32Array(validRows.length * dim)
    for (let i = 0; i < validRows.length; i++) {
      const r = validRows[i]!
      chunkIds[i] = r.chunk_id
      const base = i * dim
      const buf = r.vector_blob
      for (let d = 0; d < dim; d++) flat[base + d] = buf.readFloatLE(d * 4)
    }
    const mat: FlatVectorMatrix = { encoderId, dim, chunkIds, flat }
    vectorCache.set(cacheKey, mat)
    return mat
  }

  function searchVectorTopK(
    corpus: RetrievalCorpus,
    encoderId: string,
    qVec: Float32Array,
    limit = 80,
  ): { id: string; score: number }[] {
    const mat = getFlatMatrix(corpus, encoderId, qVec.length)
    if (!mat) return []
    const { chunkIds, flat, dim } = mat
    const n = chunkIds.length
    const scored = new Array<{ id: string; score: number }>(n)
    for (let i = 0; i < n; i++) {
      let sum = 0
      const base = i * dim
      for (let d = 0; d < dim; d++) sum += flat[base + d]! * qVec[d]!
      scored[i] = { id: chunkIds[i]!, score: sum }
    }
    scored.sort((a, b) => b.score - a.score)
    return scored.slice(0, limit)
  }

  function getChunksByIds(corpus: RetrievalCorpus, chunkIds: readonly string[]): Map<string, StoredChunkRow> {
    const out = new Map<string, StoredChunkRow>()
    if (!chunkIds.length) return out
    const { chunks } = tableNames(corpus)
    const stmt = db.prepare<[string], {
      chunk_id: string
      source_id: string
      generation: number
      source_digest: string
      content_digest: string
      chunk_idx: number
      part: 'question' | 'answer' | 'body'
      unit: OffsetUnit
      start_offset: number
      end_offset: number
      heading: string
      prefix_text: string
      chunk_text: string
      extraction_version: string
    }>(`SELECT * FROM ${chunks} WHERE chunk_id=?`)
    for (const id of chunkIds) {
      const r = stmt.get(id)
      if (!r) continue
      out.set(id, {
        chunkId: r.chunk_id,
        sourceId: r.source_id,
        generation: r.generation,
        sourceDigest: r.source_digest,
        contentDigest: r.content_digest,
        chunkIdx: r.chunk_idx,
        part: r.part,
        unit: r.unit,
        startOffset: r.start_offset,
        endOffset: r.end_offset,
        heading: r.heading,
        prefixText: r.prefix_text,
        chunkText: r.chunk_text,
        extractionVersion: r.extraction_version,
      })
    }
    return out
  }

  function listIndexedSourceIds(corpus: RetrievalCorpus): string[] {
    return db
      .prepare<[string], string>('SELECT source_id FROM corpus_source_state WHERE corpus=?')
      .pluck()
      .all(corpus)
  }

  function coverage(corpus: RetrievalCorpus, encoderId?: string | null) {
    const { chunks, vecs } = tableNames(corpus)
    const totalSources = Number(
      db.prepare('SELECT COUNT(*) FROM corpus_source_state WHERE corpus=?').pluck().get(corpus) ?? 0,
    )
    const partialSources = Number(
      db.prepare("SELECT COUNT(*) FROM corpus_source_state WHERE corpus=? AND status='partial'").pluck().get(corpus) ?? 0,
    )
    const totalChunks = Number(db.prepare(`SELECT COUNT(*) FROM ${chunks}`).pluck().get() ?? 0)
    const activeRow = db
      .prepare<[string], { encoder_id: string; dim: number }>('SELECT encoder_id, dim FROM corpus_encoder_state WHERE corpus=?')
      .get(corpus)
    const targetEncoder = encoderId ?? activeRow?.encoder_id ?? null
    const vectorizedChunks = targetEncoder
      ? Number(db.prepare(`SELECT COUNT(*) FROM ${vecs} WHERE encoder_id=?`).pluck().get(targetEncoder) ?? 0)
      : 0
    return {
      corpus,
      encoderId: targetEncoder,
      totalSources,
      partialSources,
      totalChunks,
      vectorizedChunks,
    }
  }

  function resetAll() {
    vectorCache.clear()
    db.close()
    wipeFiles()
    db = openFresh()
    db.prepare('INSERT OR REPLACE INTO cache_meta(key, value) VALUES(?, ?)').run('schema_version', CACHE_SCHEMA_VERSION)
    db.prepare('INSERT OR REPLACE INTO cache_meta(key, value) VALUES(?, ?)').run('canonical_identity', canonicalIdentity)
  }

  function close() {
    vectorCache.clear()
    if (db.open) db.close()
  }

  return {
    dbPath,
    exists: () => existsSync(dbPath),
    getSourceState,
    totalChunkCount,
    replaceSourceChunks,
    deleteSource,
    upsertChunkVectors,
    listChunksMissingVector,
    searchFts,
    scanRareIds,
    searchVectorTopK,
    getChunksByIds,
    listIndexedSourceIds,
    coverage,
    resetAll,
    close,
  }
}

export type RetrievalCacheDb = ReturnType<typeof openRetrievalCacheDb>
