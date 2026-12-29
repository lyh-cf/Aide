import type Database from 'better-sqlite3'
import { cjkBigrams, ftsQueryTokens, keywordFeatures } from '../../keywords.js'
import { replayClarificationCard, replayClarificationReply } from '../clarification/index.js'
import {
  activeOnnxModelKey,
  LOCAL_MODEL_KEY,
  deserializeEmbedding,
  embedLocalBatchAsync,
  embedLocalTextAsync,
  embedOnnxBatchAsync,
  embedOnnxTextAsync,
  isLocalSemanticAvailable,
  isOnnxSemanticReady,
  scoreVectorSimilarity,
  serializeEmbedding,
  type ParsedEmbedding,
} from '../memory/index.js'

export type SessionSearchInput = {
  query?: string | null
  scope?: 'topic' | 'all' | null
  currentTopic?: number
  excludeTurnId?: string | null
  aroundTurnId?: string | null
  recent?: boolean | null
  window?: number | null
  limit?: number | null
  queryEmbedding?: ParsedEmbedding | null
}

export type SessionSearchHit = {
  turnId: string
  topicId: number
  topicTitle: string
  kind: 'chat' | 'task'
  compacted: boolean
  created: number
  score: number
  questionSnippet: string
  answerSnippet: string
}

export type SessionWindowTurn = {
  turnId: string
  topicId: number
  topicTitle: string
  kind: 'chat' | 'task'
  compacted: boolean
  created: number
  isTarget: boolean
  question: string
  answer: string
}

export type SessionSearchResult = {
  mode: 'query' | 'window'
  hits: SessionSearchHit[]
  windowTurns: SessionWindowTurn[]
}

function normalizeText(text: string) {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

function truncate(text: string, query = '', max = 700) {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= max) return clean
  const lower = clean.toLowerCase()
  const probes = [
    normalizeText(query),
    ...[...keywordFeatures(query)].sort((left, right) => right.length - left.length),
  ].filter((probe) => probe.length >= 2)
  const index = probes.map((probe) => lower.indexOf(probe)).filter((value) => value >= 0)[0]
  if (index === undefined) return clean.slice(0, max)
  const start = Math.max(0, index - 100)
  return (start ? '…' : '') + clean.slice(start, start + max)
}

// Keep replyCardId for provenance even after the parent changes. Only a current card can expand a reply.
export const replayTurns = `(
  SELECT t.rowid AS rowid, t.*, o.partial, o.generation, reply.id AS replyCardId,
    CASE WHEN reply.parent_generation=COALESCE(po.generation,0)
      THEN clarification_reply(t.question,reply.questions_json) ELSE t.question END AS replayQuestion,
    CASE WHEN card.id IS NULL THEN t.answer
      ELSE clarification_card(t.answer,card.questions_json,card.intro) END AS replayAnswer
  FROM turns t LEFT JOIN turn_output o ON o.turn_id=t.id
  LEFT JOIN turn_clarifications card ON card.parent_turn_id=t.id
    AND card.parent_generation=COALESCE(o.generation,0) AND t.state='done'
  LEFT JOIN turn_clarifications reply ON reply.reply_turn_id=t.id
  LEFT JOIN turn_output po ON po.turn_id=reply.parent_turn_id
)`

export type ReplayText = {
  state: string
  stopped: number
  partial: string | null
  replayQuestion: string
  replayAnswer: string
}

export function replayAssistantText(row: ReplayText) {
  if (row.state === 'done') return row.replayAnswer
  const text = (row.replayAnswer || row.partial || '').trim()
  if (!text) return '（这次回答没有完成）'
  const label = row.stopped ? '这次回答被用户停止，以上是停止前写出的部分' : '这次回答没有完成，以上是中断前写出的部分'
  return `${text}\n（${label}）`
}

const searchable = `memoryDisabled=0 AND kind IN ('chat','task') AND state!='writing'`
const outsideFullIndex = `memoryDisabled!=0 OR kind='proposal' OR state!='done'`
const searchRows = `SELECT rowid,id,replayQuestion AS question,
    CASE WHEN state='done' THEN replayAnswer ELSE '' END AS answer
  FROM ${replayTurns} WHERE ${searchable}`
const indexRows = `INSERT INTO turns_fts(rowid,turn_id,question,answer,bigrams)
  SELECT rowid,id,question,answer,cjk_bigrams(question || CASE WHEN answer!='' THEN char(10)||answer ELSE '' END)
  FROM (${searchRows})`
// Save the exact projection in the same transaction as each canonical write. Direct FTS edits
// cannot change this copy, so a clean open compares bytes without re-tokenizing every answer.
const saveBigrams = `INSERT INTO turn_search_bigrams(turn_id,bigrams) SELECT turn_id,bigrams FROM turns_fts`

export function reconcileTurnSearchIndex(db: Database.Database) {
  return db.transaction(() => {
    const drift = db.prepare(`SELECT 1 FROM (${searchRows}) expected
      LEFT JOIN turns_fts f ON f.rowid=expected.rowid
      LEFT JOIN turn_search_bigrams b ON b.turn_id=expected.id
      WHERE f.rowid IS NULL OR b.turn_id IS NULL OR (f.turn_id,f.question,f.answer,f.bigrams) IS NOT
        (expected.id,expected.question,expected.answer,b.bigrams)
      UNION ALL
      SELECT 1 FROM turns_fts f LEFT JOIN turns t ON t.rowid=f.rowid AND ${searchable}
      WHERE t.rowid IS NULL LIMIT 1`).get()
    if (!drift) return false
    rebuildTurnSearchIndex(db)
    return true
  }).immediate()
}

export function installTurnSearchIndex(db: Database.Database) {
  db.function('clarification_reply', { deterministic: true }, replayClarificationReply)
  db.function('clarification_card', { deterministic: true }, replayClarificationCard)
  db.function('timeline_lower', { deterministic: true }, (text: string) => text.toLowerCase())
  db.exec(`CREATE INDEX IF NOT EXISTS turns_timeline_extra ON turns(id) WHERE ${outsideFullIndex}`)
  reconcileTurnSearchIndex(db)
  db.exec(`DROP TRIGGER IF EXISTS turns_fts_insert;
    DROP TRIGGER IF EXISTS turns_fts_update;`)
  for (const [name, event] of [
    ['insert', 'INSERT'],
    ['update', 'UPDATE OF question,answer,kind,state,memoryDisabled'],
  ]) {
    const when = name === 'update' ? "WHEN OLD.state!='writing' OR NEW.state!='writing'" : ''
    db.exec(`CREATE TRIGGER turns_fts_${name} AFTER ${event} ON turns ${when} BEGIN
      DELETE FROM turns_fts WHERE rowid=NEW.rowid;
      DELETE FROM turn_search_bigrams WHERE turn_id=NEW.id;
      ${indexRows} WHERE rowid=NEW.rowid;
      ${saveBigrams} WHERE rowid=NEW.rowid;
    END;`)
  }
}

// Timeline includes private and unfinished turns. Only use tokens guaranteed by an exact substring.
export function timelineCandidates(db: Database.Database, needle: string) {
  const pairs = cjkBigrams(needle).split(' ').filter(token => token.length === 2).slice(0, 8)
  const prefix = /[ \t\n\r._\-/]([a-z0-9]{2,})/u.exec(needle)?.[1]
  const match = pairs.length ? pairs.map(pair => `bigrams:"${pair}"`).join(' AND ') : prefix && `"${prefix}"*`
  const folded = `CASE WHEN octet_length(question)>length(question) OR octet_length(answer)>length(answer)
    THEN timeline_lower(question || ' ' || answer) ELSE lower(question || ' ' || answer) END`
  const probe = match ? 'turns_fts MATCH ?' : `instr(${folded}, ?) > 0`
  return db.prepare(`SELECT id,topic,created,replayQuestion AS question,replayAnswer AS answer
    FROM ${replayTurns} WHERE rowid IN (
      SELECT rowid FROM turns_fts WHERE ${probe}
      UNION ALL SELECT rowid FROM turns WHERE ${outsideFullIndex}
    ) ORDER BY rowid DESC`).iterate(match ?? needle)
}

export function syncTurnSearchIndex(db: Database.Database, turnId: string) {
  db.transaction(() => {
    db.prepare('DELETE FROM turns_fts WHERE turn_id=?').run(turnId)
    db.prepare('DELETE FROM turn_search_bigrams WHERE turn_id=?').run(turnId)
    db.prepare(indexRows + ' WHERE id=?').run(turnId)
    db.prepare(saveBigrams + ' WHERE rowid=(SELECT rowid FROM turns WHERE id=?)').run(turnId)
  })()
}

export function rebuildTurnSearchIndex(db: Database.Database) {
  db.transaction(() => {
    db.exec('DELETE FROM turns_fts; DELETE FROM turn_search_bigrams')
    db.exec(indexRows)
    db.exec(saveBigrams)
  })()
}

type Row = Omit<SessionWindowTurn, 'compacted' | 'isTarget'> & { rowid: number; compacted: number }
const fields = `t.rowid,t.id AS turnId,t.topic AS topicId,c.title AS topicTitle,
  t.kind,t.compacted,t.created,turns_fts.question AS question,
  CASE WHEN t.state='done' THEN turns_fts.answer ELSE '（该轮回答未完成）' END AS answer`
const indexed = `FROM turns_fts JOIN turns t ON t.rowid=turns_fts.rowid JOIN chat_topics c ON c.id=t.topic`

export function sessionSearch(
  db: Database.Database, input: SessionSearchInput, redact: (text: string) => string = text => text,
): SessionSearchResult {
  const topic = input.scope === 'topic' ? (input.currentTopic ?? null) : null
  const exclude = input.excludeTurnId ?? ''
  const originBoundary = exclude
    ? (db.prepare('SELECT topic, rowid FROM turns WHERE id=?').get(exclude) as { topic: number; rowid: number } | undefined)
    : undefined
  const originTopic = originBoundary?.topic ?? null
  const cutoffRowid = originBoundary?.rowid ?? Number.MAX_SAFE_INTEGER
  const temporalGuard = '(@originTopic IS NULL OR t.topic!=@originTopic OR t.rowid<@cutoffRowid)'
  const targetId = input.aroundTurnId?.trim()
  if (targetId) {
    const win = Math.min(5, Math.max(1, Math.trunc(input.window ?? 2)))
    const target = db
      .prepare(`SELECT ${fields} ${indexed} WHERE t.id=@targetId AND t.id!=@exclude AND ${temporalGuard}`)
      .get({ targetId, exclude, originTopic, cutoffRowid }) as Row | undefined
    if (!target || (topic !== null && target.topicId !== topic)) return { mode: 'window', hits: [], windowTurns: [] }
    function neighbors(side: 'before' | 'after', center: Row) {
      const [op, direction] = side === 'before' ? ['<', 'DESC'] : ['>', 'ASC']
      return db
        .prepare(
          `SELECT ${fields} ${indexed}
        WHERE t.topic=@centerTopic AND t.rowid ${op} @centerRowid AND t.id!=@exclude AND ${temporalGuard}
        ORDER BY t.rowid ${direction} LIMIT @win`,
        )
        .all({
          centerTopic: center.topicId,
          centerRowid: center.rowid,
          exclude,
          originTopic,
          cutoffRowid,
          win,
        }) as Row[]
    }
    const rows = [...neighbors('before', target).reverse(), target, ...neighbors('after', target)]
    return {
      mode: 'window',
      hits: [],
      windowTurns: rows.map(({ rowid, compacted, ...row }) => ({
        ...row,
        topicTitle: redact(row.topicTitle),
        question: redact(row.question),
        answer: redact(row.answer),
        compacted: Boolean(compacted),
        isTarget: rowid === target.rowid,
      })),
    }
  }

  const rawQuery = input.query?.trim()
  const limit = Math.min(20, Math.max(1, Math.trunc(input.limit ?? 8)))
  if (!rawQuery) {
    if (!input.recent) return { mode: 'query', hits: [], windowTurns: [] }
    const recentRows = db
      .prepare(
        `SELECT ${fields} ${indexed}
         WHERE (@topic IS NULL OR t.topic=@topic) AND t.id!=@exclude AND ${temporalGuard}
           AND t.memoryDisabled=0 AND t.state='done'
         ORDER BY t.created DESC, t.rowid DESC LIMIT @limit`,
      )
      .all({ topic, exclude, originTopic, cutoffRowid, limit }) as Row[]
    const hits: SessionSearchHit[] = recentRows.map((row) => ({
      turnId: row.turnId,
      topicId: row.topicId,
      topicTitle: redact(row.topicTitle),
      kind: row.kind,
      compacted: Boolean(row.compacted),
      created: row.created,
      score: 1,
      questionSnippet: redact(row.question).replace(/\s+/g, ' ').trim().slice(0, 220),
      answerSnippet: redact(row.answer).replace(/\s+/g, ' ').trim().slice(0, 260),
    }))
    return { mode: 'query', hits, windowTurns: [] }
  }
  const compoundIds = rawQuery.toLowerCase().match(/[a-z0-9]+(?:[_-][a-z0-9]+)+/g) ?? []
  const uniqueCompounds = [...new Set(compoundIds)].slice(0, 4)
  const tokens = ftsQueryTokens(rawQuery)
  const singleCjkTokens = tokens.filter((tok) => /^[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]$/.test(tok)).slice(0, 4)
  const hasSingleCharToken = tokens.some((tok) => tok.length === 1)
  type Candidate = Row & { bm25Score: number }
  const candidatesById = new Map<string, Candidate>()
  for (const kind of ["t.kind!='task'", "t.kind='task'"]) {
    const filter = `(@topic IS NULL OR t.topic=@topic) AND t.id!=@exclude AND ${temporalGuard} AND ${kind}`
    const priorSize = candidatesById.size
    if (tokens.length) {
      const match = tokens.map((token) => `"${token}"`).join(' OR ')
      const rows = db
        .prepare(
          `SELECT ${fields}, -bm25(turns_fts,0,2.5,1.5,1.2) AS bm25Score
        ${indexed} WHERE turns_fts MATCH @match AND ${filter} ORDER BY bm25Score DESC,t.created DESC,t.rowid DESC LIMIT 200`,
        )
        .all({ match, topic, exclude, originTopic, cutoffRowid }) as Candidate[]
      for (const row of rows) candidatesById.set(row.turnId, row)
    }
    const probeStmt = db.prepare(
      `SELECT ${fields}, 1.0 AS bm25Score ${indexed} WHERE ${filter}
        AND (instr(lower(turns_fts.question), @probe) OR instr(lower(turns_fts.answer), @probe))
        ORDER BY t.rowid DESC LIMIT 60`,
    )
    const runProbeBatch = (probes: readonly string[]) => {
      for (const probe of probes) {
        const rows = probeStmt.all({ topic, exclude, originTopic, cutoffRowid, probe }) as Candidate[]
        for (const row of rows) if (!candidatesById.has(row.turnId)) candidatesById.set(row.turnId, row)
      }
    }
    runProbeBatch(uniqueCompounds)
    runProbeBatch(singleCjkTokens)
    const ftsFound = candidatesById.size - priorSize
    if (ftsFound < limit || hasSingleCharToken) {
      const rows = db
        .prepare(
          `SELECT ${fields}, 1.0 AS bm25Score ${indexed} WHERE ${filter}
        AND (instr(lower(turns_fts.question), @needle) OR instr(lower(turns_fts.answer), @needle))
        ORDER BY t.rowid DESC LIMIT 60`,
        )
        .all({ topic, exclude, originTopic, cutoffRowid, needle: rawQuery.toLowerCase() }) as Candidate[]
      for (const row of rows) if (!candidatesById.has(row.turnId)) candidatesById.set(row.turnId, row)
    }
  }

  const normalizedPhrase = normalizeText(rawQuery)
  const rawLower = rawQuery.toLowerCase()
  const singleCompoundOnly = compoundIds.length === 1 && compoundIds[0] === rawLower
  const semanticById = new Map<string, number>()

  if (input.queryEmbedding && input.queryEmbedding.kind !== 'ngram_fallback' && !singleCompoundOnly) {
    const qEmb = input.queryEmbedding
    const semFilter = `(@topic IS NULL OR t.topic=@topic) AND t.id!=@exclude AND ${temporalGuard} AND t.kind='chat' AND t.state='done' AND t.memoryDisabled=0 AND t.embedding IS NOT NULL AND t.embeddingModel=@modelKey`
    const semRows = db
      .prepare(
        `SELECT ${fields}, t.embedding AS embBlob, t.embeddingModel AS embModel, t.embeddingRev AS embRev, COALESCE(o.generation,0) AS gen
         ${indexed} LEFT JOIN turn_output o ON o.turn_id=t.id
         WHERE ${semFilter}
         ORDER BY t.rowid DESC`,
      )
      .all({ topic, exclude, originTopic, cutoffRowid, modelKey: qEmb.modelKey }) as (Row & {
      embBlob: Buffer | null
      embModel: string | null
      embRev: number | null
      gen: number
    })[]
    for (const row of semRows) {
      if (row.embRev !== null && row.embRev !== row.gen) continue
      const docEmb = deserializeEmbedding(row.embBlob, row.embModel)
      if (!docEmb) continue
      const sim = scoreVectorSimilarity(qEmb, docEmb)
      const minSem = qEmb.kind === 'onnx_dense' ? 0.24 : 0.35
      if (sim >= minSem) {
        semanticById.set(row.turnId, sim)
        if (!candidatesById.has(row.turnId)) {
          candidatesById.set(row.turnId, { ...row, bm25Score: 0 })
        }
      }
    }
  }

  const scored = [...candidatesById.values()].flatMap((row) => {
    const qLower = row.question.toLowerCase()
    const aLower = row.answer.toLowerCase()
    const combinedLower = `${qLower}\n${aLower}`
    if (singleCompoundOnly && !combinedLower.includes(compoundIds[0]!)) {
      return []
    }
    const matchedTokens = tokens.filter((tok) => combinedLower.includes(tok)).length
    const coverage = tokens.length > 0 ? matchedTokens / tokens.length : 1
    const semSim = semanticById.get(row.turnId) ?? 0
    let lexical =
      (row.bm25Score > 0 ? Math.max(0.1, Number.isFinite(row.bm25Score) ? row.bm25Score : 0.5) + coverage * 10 : 0) +
      semSim * 22
    for (const cid of compoundIds) {
      if (combinedLower.includes(cid)) lexical += 14
    }
    if (qLower.includes(rawLower)) lexical += 6
    if (aLower.includes(rawLower)) lexical += 4
    if (normalizedPhrase.length >= 2) {
      if (normalizeText(row.question).includes(normalizedPhrase)) lexical += 12
      if (normalizeText(row.answer).includes(normalizedPhrase)) lexical += 8
    }
    if (input.scope !== 'topic' && input.currentTopic !== undefined && row.topicId === input.currentTopic) {
      lexical += 1.5
    }
    const kindMultiplier = row.kind === 'task' ? 0.35 : 1.0
    const score = lexical * kindMultiplier
    return [{ row, score }]
  })

  scored.sort(
    (left, right) =>
      right.score - left.score ||
      (left.row.kind === right.row.kind ? 0 : left.row.kind === 'chat' ? -1 : 1) ||
      right.row.created - left.row.created ||
      right.row.rowid - left.row.rowid,
  )

  const hits: SessionSearchHit[] = []
  const taskGroupCounts = new Map<string, number>()
  for (const { row, score } of scored) {
    if (hits.length >= limit) break
    if (row.kind === 'task') {
      const taskKey = row.question
        .replace(/（第 \d+ 次尝试）$/, '')
        .trim()
        .slice(0, 48)
      const seen = taskGroupCounts.get(taskKey) ?? 0
      if (seen >= 2) continue
      taskGroupCounts.set(taskKey, seen + 1)
    }
    hits.push({
      turnId: row.turnId,
      topicId: row.topicId,
      topicTitle: redact(row.topicTitle),
      kind: row.kind,
      compacted: Boolean(row.compacted),
      created: row.created,
      score: Math.round(score * 1000) / 1000,
      questionSnippet: truncate(redact(row.question), rawQuery, 260),
      answerSnippet: truncate(redact(row.answer), rawQuery, 420),
    })
  }

  return { mode: 'query', hits, windowTurns: [] }
}

// Dedicated local/ONNX query encoder for history semantic search so cloud memory embeddings never desync turn vectors.
export async function encodeHistoryQueryAsync(
  query: string,
  onnxModelDir?: string | null,
): Promise<ParsedEmbedding | null> {
  const trimmed = query.trim()
  if (!trimmed) return null
  if (onnxModelDir && isOnnxSemanticReady(onnxModelDir)) {
    const onnx = await embedOnnxTextAsync(trimmed, onnxModelDir, { role: 'query', priority: 'foreground' })
    if (onnx) return onnx
  }
  const local = await embedLocalTextAsync(trimmed)
  return local.kind === 'ngram_fallback' ? null : local
}

// Lazily backfill rebuildable semantic embeddings on clean non-incognito chat turns for hybrid session_search.
export async function backfillTurnEmbeddingsAsync(
  db: Database.Database,
  options: {
    onnxModelDir?: string | null
    scope?: 'topic' | 'all' | null
    currentTopic?: number
    limit?: number
  } = {},
): Promise<number> {
  if (!db.open) return 0
  const useOnnx = Boolean(options.onnxModelDir && isOnnxSemanticReady(options.onnxModelDir))
  const targetModel = useOnnx
    ? activeOnnxModelKey(options.onnxModelDir)
    : isLocalSemanticAvailable()
      ? LOCAL_MODEL_KEY
      : null
  if (!targetModel) return 0
  const topic = options.scope === 'topic' ? (options.currentTopic ?? null) : null
  const limit = Math.min(32, Math.max(1, options.limit ?? 16))
  const pending = db
    .prepare(
      `SELECT t.id, t.question, t.answer, COALESCE(o.generation, 0) AS gen
       FROM turns t LEFT JOIN turn_output o ON o.turn_id = t.id
       WHERE t.kind = 'chat' AND t.state = 'done' AND t.memoryDisabled = 0
         AND (@topic IS NULL OR t.topic = @topic)
         AND (t.embedding IS NULL OR t.embeddingModel IS NOT @targetModel OR t.embeddingRev IS NOT COALESCE(o.generation, 0))
       ORDER BY t.rowid DESC LIMIT @limit`,
    )
    .all({ topic, targetModel, limit }) as { id: string; question: string; answer: string; gen: number }[]
  if (!pending.length) return 0
  const texts = pending.map((r) => `${r.question.slice(0, 600)}\n${r.answer.slice(0, 600)}`.trim())
  const vectors = useOnnx
    ? await embedOnnxBatchAsync(texts, options.onnxModelDir!, { cache: false, role: 'document', priority: 'background' })
    : await embedLocalBatchAsync(texts, { cache: false })
  if (!db.open || !vectors || vectors.length !== pending.length) return 0
  const update = db.prepare(
    `UPDATE turns SET embedding = ?, embeddingModel = ?, embeddingRev = ?
     WHERE id = ? AND memoryDisabled = 0 AND state = 'done'
       AND COALESCE((SELECT generation FROM turn_output WHERE turn_id = turns.id), 0) = ?`,
  )
  let saved = 0
  db.transaction(() => {
    for (let i = 0; i < pending.length; i++) {
      const row = pending[i]!
      const emb = vectors[i]!
      if (emb.kind === 'ngram_fallback') continue
      saved += update.run(serializeEmbedding(emb), emb.modelKey, row.gen, row.id, row.gen).changes
    }
  }).immediate()
  return saved
}
