import Database from 'better-sqlite3'
import { performance } from 'node:perf_hooks'
import { E02_DATASET, type EvidenceDocument, type RetrievalQuery } from './dataset.js'

export const strategies = [
  'structured-keyword',
  'segmented-fts5',
  'vector-hash',
  'hybrid',
] as const

export type Strategy = (typeof strategies)[number]

export type SearchResult = {
  id: string
  score: number
  fact: string
  text: string
  kind: string
  scope: string
  validFrom: number
}

export type IndexCost = {
  strategy: Strategy
  extraTables: string[]
  extraRows: number
  extraBytes: number
  buildMs: number
}

type EvidenceRow = {
  id: string
  kind: string
  scope: string
  scopeRef: string | null
  text: string
  original: string
  fact: string
  validFrom: number
  validUntil: number | null
  status: string
  materialRevoked: number
  temporary: number
}

type Options = {
  dbPath?: string
  evidence?: readonly EvidenceDocument[]
}

const vectorDimension = 192
const rrfK = 20
const stopWords = new Set([
  '的',
  '了',
  '吗',
  '呢',
  '是',
  '我',
  '你',
  '在',
  '和',
  '与',
  '只',
  '有',
  '啊',
  '个',
  '过',
  '做',
  '这',
  '那',
  '那个',
  '什么',
  '怎么',
  '可以',
  '吗',
])

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })

function segmentedTokens(text: string) {
  return [
    ...new Set(
      [...segmenter.segment(text.toLowerCase())]
        .filter((item) => item.isWordLike)
        .map((item) => item.segment)
        .filter(
          (token) =>
            !stopWords.has(token) &&
            (token.length >= 2 || /^\d+$/.test(token)),
        ),
    ),
  ]
}

function keywordFeatures(text: string) {
  const lower = text.toLowerCase()
  const features = new Set<string>()
  for (const word of lower.match(/[a-z0-9]+/g) ?? [])
    if (word.length >= 2) features.add(word)
  for (const run of lower.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1) features.add(run)
    else
      for (let index = 0; index < run.length - 1; index++)
        features.add(run.slice(index, index + 2))
  }
  return features
}

function normalizeText(text: string) {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

function hashFeature(feature: string) {
  let hash = 2166136261
  for (let index = 0; index < feature.length; index++) {
    hash ^= feature.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

function hashedVector(text: string) {
  const normalized = normalizeText(text)
  const features = new Set<string>(keywordFeatures(normalized))
  for (let index = 0; index < normalized.length - 2; index++)
    features.add(normalized.slice(index, index + 3))
  const vector = new Float32Array(vectorDimension)
  for (const feature of features) {
    const index = hashFeature(feature) % vectorDimension
    vector[index] = (vector[index] ?? 0) + 1
  }
  let norm = 0
  for (const value of vector) norm += value * value
  if (norm > 0) {
    const scale = 1 / Math.sqrt(norm)
    for (let index = 0; index < vector.length; index++)
      vector[index] = (vector[index] ?? 0) * scale
  }
  return vector
}

function dot(left: Float32Array, right: Float32Array) {
  let sum = 0
  for (let index = 0; index < left.length; index++)
    sum += (left[index] ?? 0) * (right[index] ?? 0)
  return sum
}

function eligibilitySql(alias: string) {
  return `
    ${alias}.status NOT IN ('forgotten','deleted')
    AND ${alias}.validFrom <= ?
    AND (${alias}.validUntil IS NULL OR ${alias}.validUntil > ?)
    AND ${alias}.materialRevoked = 0
    AND ${alias}.temporary = 0
    AND (${alias}.scope = 'global'
      OR (${alias}.scope = 'delegation' AND ${alias}.scopeRef = ?)
      OR (${alias}.scope = 'exchange' AND ${alias}.scopeRef = ?))
  `
}

function eligibilityParams(query: RetrievalQuery) {
  return [query.at, query.at, query.delegation ?? '', query.exchange ?? ''] as const
}

export function openRetrieval(strategy: Strategy, options: Options = {}) {
  const db = new Database(options.dbPath ?? ':memory:')
  const evidence = options.evidence ?? E02_DATASET.evidence
  db.exec(`
    CREATE TABLE evidence(
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      scope TEXT NOT NULL,
      scopeRef TEXT,
      text TEXT NOT NULL,
      original TEXT NOT NULL,
      fact TEXT NOT NULL,
      validFrom INTEGER NOT NULL,
      validUntil INTEGER,
      status TEXT NOT NULL,
      materialRevoked INTEGER NOT NULL DEFAULT 0,
      temporary INTEGER NOT NULL DEFAULT 0
    );
  `)
  const insert = db.prepare(
    `INSERT INTO evidence VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
  db.transaction(() => {
    for (const item of evidence)
      insert.run(
        item.id,
        item.kind,
        item.scope,
        item.scopeRef,
        item.text,
        item.original,
        item.fact,
        item.validFrom,
        item.validUntil,
        item.status,
        item.materialRevoked ? 1 : 0,
        item.temporary ? 1 : 0,
      )
  }).immediate()

  let extraTables: string[] = []
  let extraRows = 0
  let extraBytes = 0
  let buildMs = 0

  if (strategy === 'segmented-fts5' || strategy === 'hybrid') {
    const started = performance.now()
    db.exec(`
      CREATE VIRTUAL TABLE evidence_fts USING fts5(
        tokens,
        tokenize='unicode61'
      );
    `)
    const ftsInsert = db.prepare('INSERT INTO evidence_fts(rowid,tokens) VALUES(?,?)')
    extraTables.push('evidence_fts')
    let tokenBytes = 0
    db.transaction(() => {
      for (const item of evidence) {
        const row = db.prepare('SELECT rowid FROM evidence WHERE id=?').get(item.id) as { rowid: number }
        const tokens = segmentedTokens(`${item.text} ${item.original}`).join(' ')
        tokenBytes += Buffer.byteLength(tokens)
        ftsInsert.run(row.rowid, tokens)
        extraRows += 1
      }
    }).immediate()
    extraBytes += tokenBytes
    buildMs += performance.now() - started
  }

  if (strategy === 'vector-hash' || strategy === 'hybrid') {
    const started = performance.now()
    db.exec(`CREATE TABLE evidence_vectors(id TEXT PRIMARY KEY, vector BLOB NOT NULL)`)
    const vectorInsert = db.prepare('INSERT INTO evidence_vectors VALUES(?,?)')
    extraTables.push('evidence_vectors')
    db.transaction(() => {
      for (const item of evidence) {
        const vector = hashedVector(`${item.text} ${item.original}`)
        const buffer = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength)
        vectorInsert.run(item.id, buffer)
        extraRows += 1
        extraBytes += buffer.byteLength
      }
    }).immediate()
    buildMs += performance.now() - started
  }

  function eligibleRows(query: RetrievalQuery) {
    return db
      .prepare(
        `SELECT id,kind,scope,scopeRef,text,original,fact,validFrom,validUntil,status,materialRevoked,temporary
         FROM evidence
         WHERE ${eligibilitySql('evidence')}`,
      )
      .all(...eligibilityParams(query)) as EvidenceRow[]
  }

  function keywordHits(query: RetrievalQuery, rows: EvidenceRow[]) {
    const queryFeatures = keywordFeatures(query.text)
    if (!queryFeatures.size) return []
    const queryPhrase = normalizeText(query.text)
    const documents = rows.map((row) => ({
      row,
      features: keywordFeatures(`${row.text} ${row.original}`),
      phrase: normalizeText(`${row.text} ${row.original}`),
    }))
    const documentFrequency = new Map<string, number>()
    for (const feature of queryFeatures)
      documentFrequency.set(
        feature,
        documents.filter((document) => document.features.has(feature)).length,
      )
    const total = documents.length
    return documents
      .map((document) => {
        let score = 0
        for (const feature of queryFeatures)
          if (document.features.has(feature)) {
            const df = documentFrequency.get(feature) ?? 0
            score += Math.log((total + 1) / (df + 1)) + 1
          }
        if (queryPhrase.length >= 2 && document.phrase.includes(queryPhrase))
          score += 4
        return { row: document.row, score }
      })
      .filter((item) => item.score > 0)
  }

  function ftsHits(query: RetrievalQuery, rows: EvidenceRow[]) {
    const tokens = segmentedTokens(query.text)
    if (!tokens.length) return []
    const allowed = new Set(rows.map((row) => row.id))
    const expression = tokens
      .map((token) => `"${token.replaceAll('"', '""')}"`)
      .join(' OR ')
    const found = db
      .prepare(
        `SELECT e.id, e.fact, e.text, e.kind, e.scope, e.validFrom,
                bm25(evidence_fts) AS rank
         FROM evidence_fts
         JOIN evidence e ON e.rowid = evidence_fts.rowid
         WHERE evidence_fts MATCH ?
         ORDER BY rank ASC`,
      )
      .all(expression) as {
      id: string
      fact: string
      text: string
      kind: string
      scope: string
      validFrom: number
      rank: number
    }[]
    return found
      .filter((item) => allowed.has(item.id))
      .map((item, index) => ({
        row: rows.find((row) => row.id === item.id)!,
        rank: index + 1,
        score: -item.rank,
      }))
  }

  const storedVectors = new Map<string, Float32Array>()
  if (strategy === 'vector-hash' || strategy === 'hybrid') {
    for (const item of db.prepare('SELECT id,vector FROM evidence_vectors').all() as {
      id: string
      vector: Buffer
    }[]) {
      const bytes = item.vector
      const copy = new Float32Array(bytes.byteLength / 4)
      Buffer.from(copy.buffer).set(bytes)
      storedVectors.set(item.id, copy)
    }
  }

  function vectorHits(query: RetrievalQuery, rows: EvidenceRow[]) {
    const queryVector = hashedVector(query.text)
    return rows
      .map((row) => ({
        row,
        score: dot(queryVector, storedVectors.get(row.id)!),
      }))
      .filter((item) => item.score > 0)
      .sort((left, right) => right.score - left.score)
      .map((item, index) => ({ ...item, rank: index + 1 }))
  }

  function search(query: RetrievalQuery, topK = 5): SearchResult[] {
    const rows = eligibleRows(query)
    const toResults = (
      hits: { row: EvidenceRow; score: number }[],
    ): SearchResult[] =>
      hits
        .sort(
          (left, right) =>
            right.score - left.score ||
            right.row.validFrom - left.row.validFrom ||
            left.row.id.localeCompare(right.row.id),
        )
        .slice(0, topK)
        .map(({ row, score }) => ({
          id: row.id,
          score,
          fact: row.fact,
          text: row.text,
          kind: row.kind,
          scope: row.scope,
          validFrom: row.validFrom,
        }))

    if (strategy === 'structured-keyword') return toResults(keywordHits(query, rows))
    if (strategy === 'segmented-fts5') return toResults(ftsHits(query, rows))
    if (strategy === 'vector-hash') return toResults(vectorHits(query, rows))

    const fts = ftsHits(query, rows)
    const vector = vectorHits(query, rows)
    const ftsRanks = new Map(fts.map((item) => [item.row.id, item.rank]))
    const vectorRanks = new Map(vector.map((item) => [item.row.id, item.rank]))
    const merged = new Map<string, { row: EvidenceRow; score: number }>()
    for (const row of rows) {
      const ftsRank = ftsRanks.get(row.id)
      const vectorRank = vectorRanks.get(row.id)
      const score =
        (ftsRank ? 1 / (rrfK + ftsRank) : 0) +
        (vectorRank ? 1 / (rrfK + vectorRank) : 0)
      if (score > 0) merged.set(row.id, { row, score })
    }
    return toResults([...merged.values()])
  }

  return {
    strategy,
    search,
    indexCost(): IndexCost {
      return { strategy, extraTables, extraRows, extraBytes, buildMs }
    },
    close() {
      db.close()
    },
  }
}

export type RetrievalSession = ReturnType<typeof openRetrieval>
