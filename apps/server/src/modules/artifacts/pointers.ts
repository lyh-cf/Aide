import type Database from 'better-sqlite3'
import type { ArtifactRow } from './rows.js'

type Pointer = Pick<ArtifactRow, 'id' | 'title' | 'currentVersion'> & {
  attachmentId: string | null
  tainted: number
  head: number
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
    .get({ id, privateTopic: topic, ...boundary(db, cutoffTurnId) }) as Pointer | undefined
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
  const result = new Map<string, Pointer[]>()
  if (!turnIds.length) return result
  const rows = db.prepare(`WITH eligible AS (SELECT id,artifacts FROM turns WHERE id IN (SELECT value FROM json_each(@ids))),
    ${links}, candidates AS (SELECT id FROM links), ${visibleVersions}
    SELECT DISTINCT l.turnId,v.id,v.title,v.currentVersion,v.head,v.attachmentId,v.tainted
    FROM visible v JOIN links l ON l.id=v.id AND l.version<=v.currentVersion ORDER BY v.createdAt,v.id`)
    .iterate({ ids: JSON.stringify(turnIds), privateTopic: topic, cutoff, prior: cutoff - 1, writer: null }) as Iterable<Pointer & { turnId: string }>
  for (const row of rows) {
    const items = result.get(row.turnId) ?? []
    items.push(row)
    result.set(row.turnId, items)
  }
  return result
}

export function searchArtifactPointers(
  db: Database.Database, query: string, origin: string, topic: number, topicOnly: boolean, limit: number,
) {
  const { prior } = boundary(db, origin)
  return db.prepare(`WITH eligible AS (
    SELECT id,artifacts FROM turns WHERE topic=@topic AND rowid<=@cutoff
      AND memoryDisabled=0 AND state!='writing' AND kind IN ('chat','task')
    ), ${links}, candidates AS (
      SELECT artifactId AS id FROM artifact_versions
      WHERE instr(lower(title),lower(@query)) OR instr(lower(summary),lower(@query))
      UNION SELECT id FROM artifacts WHERE instr(lower(title),lower(@query))
    ), ${visibleVersions}
    SELECT v.id,v.title,v.currentVersion,v.head,v.attachmentId,v.tainted,
      EXISTS (SELECT 1 FROM links l WHERE l.id=v.id AND l.version<=v.currentVersion) AS local,
      instr(lower(v.title),lower(@query))>0 AS titleMatch
    FROM visible v WHERE (titleMatch OR instr(lower(v.summary),lower(@query))) AND (@topicOnly=0 OR local)
    ORDER BY local DESC,titleMatch DESC,v.createdAt DESC,v.id LIMIT @limit`)
    .all({ query, topic, topicOnly: Number(topicOnly), limit, cutoff: prior, prior,
      privateTopic: null, writer: null }) as (Pointer & { local: number; titleMatch: number })[]
}
