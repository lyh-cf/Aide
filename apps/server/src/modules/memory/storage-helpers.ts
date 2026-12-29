import type Database from 'better-sqlite3'
import { MemoryDeletionImpact, MemoryRecord } from '@aide/contracts'

export interface MemoryRow extends Omit<typeof MemoryRecord._output, 'triggers' | 'evidence'> {
  triggers: string
  embedding: Buffer | null
  embeddingModel: string | null
}

export const parseMemoryRow = (row: MemoryRow) => MemoryRecord.parse(row)

export function currentMemoryRecord(row: MemoryRow, now: number) {
  const item = parseMemoryRow(row)
  if (item.status === 'active' && item.validUntil !== null && item.validUntil <= now) item.status = 'expired'
  return item
}

const memorySearchRows = `SELECT rowid,id,text,triggers_text,cjk_bigrams(text||char(10)||triggers_text) AS bigrams
  FROM (SELECT rowid,id,text,COALESCE((
    SELECT group_concat(value,' ') FROM json_each(CASE WHEN json_valid(triggers) THEN triggers ELSE '[]' END)
    WHERE type='text' AND typeof(key)='integer'
  ),'') AS triggers_text FROM memories)`

const indexMemoryRows = `INSERT INTO memories_fts(rowid,memory_id,text,triggers_text,bigrams) ${memorySearchRows}`

export function syncMemoryFtsRow(db: Database.Database, id: string) {
  db.prepare('DELETE FROM memories_fts WHERE memory_id=?').run(id)
  db.prepare(indexMemoryRows + ' WHERE id=?').run(id)
}

export function reconcileMemorySearchIndex(db: Database.Database) {
  return db.transaction(() => {
    const drift = db.prepare(`SELECT 1 FROM (${memorySearchRows}) expected
      LEFT JOIN memories_fts f ON f.rowid=expected.rowid
      WHERE f.rowid IS NULL OR (f.memory_id,f.text,f.triggers_text,f.bigrams) IS NOT
        (expected.id,expected.text,expected.triggers_text,expected.bigrams)
      UNION ALL
      SELECT 1 FROM memories_fts f LEFT JOIN memories m ON m.rowid=f.rowid
      WHERE m.rowid IS NULL LIMIT 1`).get()
    if (!drift) return false
    db.exec(`DELETE FROM memories_fts; ${indexMemoryRows}`)
    return true
  }).immediate()
}

export function scopeMemoryRows(
  db: Database.Database,
  input: { scope: 'exchange' | 'delegation' | 'global'; scopeRef?: string | null },
) {
  if (input.scope === 'global')
    return input.scopeRef
      ? []
      : db.prepare<[], MemoryRow>("SELECT * FROM memories WHERE scope='global' AND scopeRef IS NULL").all()
  if (!input.scopeRef) return []
  return db.prepare<[string, string], MemoryRow>('SELECT * FROM memories WHERE scope=? AND scopeRef=?')
    .all(input.scope, input.scopeRef)
}

export function computeMemoryImpact(
  db: Database.Database,
  input: { scope: 'exchange' | 'delegation' | 'global'; scopeRef?: string | null },
  now: number,
) {
  const rows = scopeMemoryRows(db, input).map((row) => currentMemoryRecord(row, now))
  const count = (status: string) => rows.filter((row) => row.status === status).length
  const active = count('active')
  const expired = count('expired')
  const superseded = count('superseded')
  const forgotten = count('forgotten')
  const sourceTurns = new Set(rows.map((row) => row.sourceTurn).filter(Boolean)).size
  const supersessions = rows.filter((row) => row.supersedes).length
  const label = input.scope === 'global' ? '长期' : input.scope === 'delegation' ? '委托' : '交流'
  const scopeRef = input.scope === 'global' ? null : (input.scopeRef ?? null)
  return MemoryDeletionImpact.parse({
    scope: input.scope,
    scopeRef,
    canDelete: rows.length > 0,
    reason: rows.length > 0 ? null : '该范围内没有可删除的记忆',
    memories: rows.length,
    active,
    expired,
    superseded,
    forgotten,
    sourceTurns,
    supersessions,
    effects: [
      `原始记忆：永久删除 ${rows.length} 条${label}记忆的原文与原话依据（生效 ${active}、已过期 ${expired}、已取代 ${superseded}、已遗忘 ${forgotten}）。`,
      `引用：删除 ${rows.length} 条原始记忆与 ${supersessions} 条取代关系；保留 ${sourceTurns} 个来源对话和委托本身，不修改其他范围的记忆。`,
      '索引：同步清理对应的全文与语义向量索引；之后重建只会读取剩余有效记忆。',
      '备份：不修改已导出的外部备份，其中副本按原备份保留策略处理；已发送给模型提供方的请求无法撤回。',
      '对话：保留原消息与附件，只删除所选范围的个人记忆原文。',
      '防重建：保留不可逆的事实抑制指纹，使迟到提取任务不能重新写入这些记忆。',
    ],
  })
}
