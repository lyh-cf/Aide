import type Database from 'better-sqlite3'
import type { ArtifactRow } from './rows.js'

export type ArtifactPointer = Pick<ArtifactRow, 'id' | 'title' | 'currentVersion'> & {
  attachmentId: string | null
  tainted: number
  head: number
}

export type HistoryArtifactPointer = ArtifactPointer & {
  turnId: string
  linkedVersion: number
  linkedTitle: string
  linkedSummary: string
  summary: string
}

const links = `links(turnId,id,version) AS (
  SELECT t.id,a.id,1 FROM eligible t JOIN artifacts a ON a.turnId=t.id
  UNION SELECT t.id,v.artifactId,v.version FROM eligible t JOIN artifact_versions v ON v.turnId=t.id
  UNION SELECT t.id,ref.value->>'id',COALESCE(ref.value->>'version',1)
    FROM eligible t,json_each(t.artifacts) ref WHERE t.artifacts!='[]'
)`

// A revision may retain every byte of its predecessors. Visibility and taint therefore
// follow the version chain. A hidden revision cannot be used as the base for a write.
const visibleVersions = `
  sources AS (
    SELECT a.id,a.currentVersion AS head,v.version,v.summary,v.attachmentId,v.createdAt,v.turnGeneration,
      v.priorTurnRowid,v.delegationId,
      CASE WHEN v.version=a.currentVersion THEN a.title ELSE COALESCE(v.title,'历史产物') END AS title,
      COALESCE(v.turnId,CASE WHEN v.version=1 THEN a.turnId END,(
        SELECT t.id FROM turns t,json_each(t.artifacts) r
        WHERE t.artifacts!='[]' AND r.value->>'id'=a.id AND r.value->>'version'=v.version ORDER BY t.rowid LIMIT 1
      )) AS source
    FROM artifacts a JOIN artifact_versions v ON v.artifactId=a.id AND v.version<=a.currentVersion
    WHERE a.id IN (SELECT id FROM candidates)
  ),
  checked AS (
    SELECT s.*,
      MAX(CASE WHEN s.source IS NULL THEN s.priorTurnRowid>@prior
        WHEN t.id IS NULL OR t.rowid>@cutoff OR t.kind NOT IN ('chat','task')
          OR (t.memoryDisabled=1 AND t.topic IS NOT @privateTopic)
          OR (t.state='writing' AND t.id IS NOT @writer)
          OR COALESCE(o.generation,0)!=s.turnGeneration THEN 1 ELSE 0 END) OVER chain AS hidden,
      MAX(COALESCE(t.tainted OR t.history_tainted,0)) OVER chain AS tainted
    FROM sources s LEFT JOIN turns t ON t.id=s.source LEFT JOIN turn_output o ON o.turn_id=t.id
    WINDOW chain AS (PARTITION BY s.id ORDER BY s.version)
  ),
  visible AS (
    SELECT c.*,last.version AS currentVersion FROM checked c JOIN
      (SELECT id,MAX(version) AS version FROM checked WHERE hidden=0 GROUP BY id) last USING(id,version)
  )`

function boundary(db: Database.Database, turnId?: string) {
  const cutoff = turnId
    ? Number(db.prepare('SELECT rowid FROM turns WHERE id=?').pluck().get(turnId) ?? 0)
    : Number.MAX_SAFE_INTEGER
  // A version without a source turn was created *after* its recorded prior turn.
  return { cutoff, prior: cutoff - 1, writer: turnId ?? null }
}

export function visibleArtifact(
  db: Database.Database, id: string, topic: number | null, cutoffTurnId?: string,
) {
  return db.prepare(`WITH candidates(id) AS (VALUES(@id)), ${visibleVersions}
    SELECT id,title,currentVersion,head,attachmentId,tainted FROM visible`)
    .get({ id, privateTopic: topic, ...boundary(db, cutoffTurnId) }) as ArtifactPointer | undefined
}

// A blob ID grants no wider access than its version. Raw attachment reads also
// require a link to the requesting topic or the same delegation.
export function canReadArtifactFile(
  db: Database.Database, id: string, privateTopic: number | null, cutoffTurnId?: string, delegation?: string,
) {
  return Boolean(db.prepare(`WITH candidates(id) AS (
      SELECT artifactId FROM artifact_versions WHERE attachmentId=@id
    ), ${visibleVersions}
    SELECT 1 FROM checked c
    WHERE c.attachmentId=@id AND c.hidden=0 AND (
      c.delegationId=@delegation OR (@delegation IS NULL AND EXISTS (
        SELECT 1 FROM turns t WHERE t.topic=@privateTopic AND t.rowid<=@cutoff AND (
          t.id=c.source OR (t.artifacts!='[]' AND EXISTS (
            SELECT 1 FROM json_each(t.artifacts) r WHERE r.value->>'id'=c.id
              AND r.value->>'version'=c.version AND r.value->>'attachmentId'=@id
          ))
        )
      ))) LIMIT 1`)
    .get({ id, privateTopic, ...boundary(db, cutoffTurnId), delegation: delegation ?? null }))
}

export function linkedArtifacts(db: Database.Database, turnIds: string[], topic: number, cutoff: number) {
  const result = new Map<string, ArtifactPointer[]>()
  if (!turnIds.length) return result
  const rows = db.prepare(`WITH eligible AS (SELECT id,artifacts FROM turns WHERE id IN (SELECT value FROM json_each(@ids))),
    ${links}, candidates AS (SELECT id FROM links), ${visibleVersions}
    SELECT DISTINCT l.turnId,v.id,v.title,v.currentVersion,v.head,v.attachmentId,v.tainted
    FROM visible v JOIN links l ON l.id=v.id AND l.version<=v.currentVersion ORDER BY v.createdAt,v.id`)
    .iterate({ ids: JSON.stringify(turnIds), privateTopic: topic, cutoff, prior: cutoff - 1, writer: null }) as Iterable<ArtifactPointer & { turnId: string }>
  for (const row of rows) {
    const items = result.get(row.turnId) ?? []
    items.push(row)
    result.set(row.turnId, items)
  }
  return result
}

// Strictly non-incognito (privateTopic: null) linked artifact pointers for cross-turn history & checkpoints.
export function linkedHistoryArtifacts(
  db: Database.Database,
  turnIds: readonly string[],
  options: { origin?: string; cutoff?: number } = {},
): Map<string, HistoryArtifactPointer[]> {
  const result = new Map<string, HistoryArtifactPointer[]>()
  if (!turnIds.length) return result
  const b = options.origin
    ? { cutoff: boundary(db, options.origin).prior, prior: boundary(db, options.origin).prior, writer: null }
    : { cutoff: options.cutoff ?? Number.MAX_SAFE_INTEGER, prior: (options.cutoff ?? Number.MAX_SAFE_INTEGER) - 1, writer: null }
  const rows = db.prepare(`WITH eligible AS (
      SELECT id,artifacts FROM turns
      WHERE id IN (SELECT value FROM json_each(@ids))
        AND memoryDisabled=0 AND state!='writing' AND kind IN ('chat','task') AND rowid<=@cutoff
    ), ${links}, candidates AS (SELECT id FROM links), ${visibleVersions}
    SELECT l.turnId, v.id, v.title, v.currentVersion, v.head, v.attachmentId, v.tainted,
           v.summary, l.version AS linkedVersion,
           CASE WHEN l.version = v.head THEN v.title ELSE COALESCE(lv.title, v.title) END AS linkedTitle,
           COALESCE(lv.summary, v.summary) AS linkedSummary
    FROM visible v
    JOIN links l ON l.id=v.id AND l.version<=v.currentVersion
    LEFT JOIN artifact_versions lv ON lv.artifactId=v.id AND lv.version=l.version
    ORDER BY v.createdAt, v.id, l.version DESC`)
    .all({ ids: JSON.stringify(turnIds), privateTopic: null, ...b }) as HistoryArtifactPointer[]
  for (const row of rows) {
    const items = result.get(row.turnId) ?? []
    if (!items.some((existing) => existing.id === row.id)) items.push(row)
    result.set(row.turnId, items)
  }
  return result
}

// Single-phrase queries require exact NFKC-normalized phrase matches (preventing partial-suffix collisions like
// "新标题" -> "旧标题" or "干净报告" -> "污染报告"). Whitespace-separated multi-term queries rank by distinct term coverage.
export function searchArtifactPointers(
  db: Database.Database, query: string, origin: string, topic: number, topicOnly: boolean, limit: number,
) {
  const { prior } = boundary(db, origin)
  const needle = query.normalize('NFKC').toLowerCase().trim()
  if (!needle) return []
  const explicitTerms = [...new Set(needle.split(/\s+/u).map((t) => t.trim()).filter((t) => t.length >= 1))].slice(0, 8)
  const multiTerm = explicitTerms.length >= 2

  // Resolve cutoff-visible artifact versions directly in SQLite (with privateTopic: null), then apply full
  // NFKC + Unicode case-folded matching in JS so mixed-case full-width titles (e.g. ＤｅＦ随记) never miss.
  const rows = db.prepare(`WITH eligible AS (
    SELECT id,artifacts FROM turns WHERE topic=@topic AND rowid<=@cutoff
      AND memoryDisabled=0 AND state!='writing' AND kind IN ('chat','task')
    ), ${links}, candidates AS (SELECT id FROM artifacts), ${visibleVersions}
    SELECT v.id,v.title,v.currentVersion,v.head,v.attachmentId,v.tainted,v.summary,v.createdAt,
      EXISTS (SELECT 1 FROM links l WHERE l.id=v.id AND l.version<=v.currentVersion) AS local
    FROM visible v WHERE (@topicOnly=0 OR local)`)
    .all({ topic, topicOnly: Number(topicOnly), cutoff: prior, prior,
      privateTopic: null, writer: null }) as (ArtifactPointer & { summary: string; createdAt: number; local: number })[]

  const termMatches = (text: string, term: string): 0 | 1 | 2 => {
    if (text.includes(term)) return 2
    if (/^[a-z0-9][a-z0-9._-]+$/u.test(term)) {
      const parts = term.split(/[._-]+/).filter((p) => p.length >= 2)
      return parts.length >= 2 && parts.every((p) => text.includes(p)) ? 1 : 0
    }
    return 0
  }

  const scored = rows.flatMap((row) => {
    const titleLower = row.title.normalize('NFKC').toLowerCase()
    const summaryLower = (row.summary ?? '').normalize('NFKC').toLowerCase()
    const exactTitle = Number(titleLower.includes(needle))
    const exactSummary = Number(summaryLower.includes(needle))
    if (!multiTerm) {
      if (!exactTitle && !exactSummary) return []
      return [{ ...row, titleMatch: exactTitle, distinctHits: 1, score: exactTitle * 40 + exactSummary * 24 }]
    }
    let distinctHits = 0
    let titleHits = 0
    let summaryHits = 0
    let termPrecision = 0
    for (const term of explicitTerms) {
      const inTitle = termMatches(titleLower, term)
      const inSummary = termMatches(summaryLower, term)
      if (inTitle || inSummary) {
        distinctHits++
        termPrecision += Math.max(inTitle, inSummary)
      }
      if (inTitle) titleHits++
      else if (inSummary) summaryHits++
    }
    const minNeeded = Math.min(2, explicitTerms.length)
    if (!exactTitle && !exactSummary && distinctHits < minNeeded) return []
    const score = exactTitle * 40 + exactSummary * 24 + distinctHits * 10 + termPrecision * 4 + titleHits * 3 + summaryHits
    return [{ ...row, titleMatch: exactTitle || Number(titleHits > 0), distinctHits, score }]
  })

  scored.sort(
    (a, b) =>
      b.local - a.local ||
      b.distinctHits - a.distinctHits ||
      b.score - a.score ||
      b.createdAt - a.createdAt ||
      a.id.localeCompare(b.id),
  )
  return scored.slice(0, limit).map(({ score: _score, distinctHits: _distinctHits, createdAt: _createdAt, ...rest }) => rest)
}
