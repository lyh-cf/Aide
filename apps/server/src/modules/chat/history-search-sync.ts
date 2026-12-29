import type Database from 'better-sqlite3'
import { redactSecrets } from '../../inference-guard.js'
import { replayTurns, type SessionSearchHit } from '../history/index.js'
import { CHUNKER_VERSION, sha256Hex, type HistoryChunkHit, type RetrievalService } from '../retrieval/index.js'

type CanonicalTurnRow = {
  turnId: string
  topicId: number
  topicTitle: string
  kind: 'chat' | 'task'
  compacted: number
  created: number
  rowid: number
  generation: number
  replayQuestion: string
  replayAnswer: string
}

export type EnrichedHistoryHit = SessionSearchHit & {
  matchedPart?: 'question' | 'answer'
  matchedOffset?: number
  matchedHeading?: string
  matchedSnippet?: string
  confidence?: 'strong' | 'weak_hint'
}

function historyDigest(generation: number, topicTitle: string, replayQuestion: string, replayAnswer: string): string {
  return sha256Hex(`${CHUNKER_VERSION}\0${generation}\0${topicTitle}\0${replayQuestion}\0${replayAnswer}`)
}

// Synchronize clean non-incognito turns into rebuildable history_chunks (redacted canonical projection ONLY).
export function syncHistoryChunksToRetrieval(
  db: Database.Database,
  retrieval: RetrievalService,
  secrets: readonly string[],
  options: { topic?: number | null; maxTurns?: number } = {},
) {
  const topic = options.topic ?? null
  const maxTurns = options.maxTurns ?? 400
  const rows = db
    .prepare(
      `SELECT t.id AS turnId, t.topic AS topicId, COALESCE(NULLIF(c.title, ''), '对话') AS topicTitle,
              t.kind, t.compacted, t.created, t.rowid, COALESCE(o.generation, 0) AS generation,
              t.replayQuestion, t.replayAnswer
       FROM ${replayTurns} t
       JOIN chat_topics c ON c.id = t.topic
       LEFT JOIN turn_output o ON o.turn_id = t.id
       WHERE t.memoryDisabled = 0 AND t.state = 'done' AND t.kind IN ('chat', 'task')
         AND (@topic IS NULL OR t.topic = @topic)
       ORDER BY t.rowid DESC LIMIT @maxTurns`,
    )
    .all({ topic, maxTurns }) as CanonicalTurnRow[]

  if (topic === null && rows.length < maxTurns) {
    retrieval.pruneMissingSources('history', new Set(rows.map((r) => r.turnId)))
  }

  for (const r of rows) {
    const safeTitle = redactSecrets(r.topicTitle, secrets)
    const safeQ = redactSecrets(r.replayQuestion, secrets)
    const safeA = redactSecrets(r.replayAnswer, secrets)
    retrieval.indexHistoryTurn({
      turnId: r.turnId,
      generation: r.generation,
      topicTitle: safeTitle,
      createdMs: r.created,
      replayQuestion: safeQ,
      replayAnswer: safeA,
    })
  }
}

// Canonical Domain Veto for history chunk candidates: verifies visibility, temporal boundary, scope, generation, and redacted digest.
export function verifyHistoryChunkHits(
  db: Database.Database,
  retrieval: RetrievalService,
  chunkHits: readonly HistoryChunkHit[],
  params: {
    origin: string
    currentTopic: number
    scopeTopicOnly: boolean
    secrets: readonly string[]
  },
): EnrichedHistoryHit[] {
  if (!chunkHits.length) return []
  const originBoundary = db.prepare('SELECT topic, rowid FROM turns WHERE id=?').get(params.origin) as
    | { topic: number; rowid: number }
    | undefined
  const originTopic = originBoundary?.topic ?? null
  const cutoffRowid = originBoundary?.rowid ?? Number.MAX_SAFE_INTEGER

  const fetchTurn = db.prepare(
    `SELECT t.id AS turnId, t.topic AS topicId, COALESCE(NULLIF(c.title, ''), '对话') AS topicTitle,
            t.kind, t.compacted, t.created, t.rowid, COALESCE(o.generation, 0) AS generation,
            t.replayQuestion, t.replayAnswer
     FROM ${replayTurns} t
     JOIN chat_topics c ON c.id = t.topic
     LEFT JOIN turn_output o ON o.turn_id = t.id
     WHERE t.id = ? AND t.memoryDisabled = 0 AND t.state != 'writing' AND t.kind IN ('chat', 'task')`,
  )

  const out: EnrichedHistoryHit[] = []
  const seenTurns = new Set<string>()
  for (const hit of chunkHits) {
    if (hit.turnId === params.origin || seenTurns.has(hit.turnId)) continue
    const live = fetchTurn.get(hit.turnId) as CanonicalTurnRow | undefined
    if (!live) {
      retrieval.invalidateSource('history', hit.turnId)
      continue
    }
    if (params.scopeTopicOnly && live.topicId !== params.currentTopic) continue
    if (originTopic !== null && live.topicId === originTopic && live.rowid >= cutoffRowid) continue
    const safeTitle = redactSecrets(live.topicTitle, params.secrets)
    const safeQ = redactSecrets(live.replayQuestion, params.secrets)
    const safeA = redactSecrets(live.replayAnswer, params.secrets)
    const expectedDigest = historyDigest(live.generation, safeTitle, safeQ, safeA)
    if (live.generation !== hit.generation || expectedDigest !== hit.contentDigest) {
      retrieval.invalidateSource('history', hit.turnId)
      continue
    }
    seenTurns.add(live.turnId)
    const questionSnippet =
      hit.part === 'question'
        ? redactSecrets(hit.snippet, params.secrets)
        : safeQ.length > 260
          ? `${safeQ.slice(0, 260)}…`
          : safeQ
    const answerSnippet =
      hit.part === 'answer'
        ? hit.start > 0
          ? `[回答偏移 ${hit.start}..${hit.end}] ${redactSecrets(hit.snippet, params.secrets)}`
          : redactSecrets(hit.snippet, params.secrets)
        : safeA.length > 480
          ? `${safeA.slice(0, 480)}…`
          : safeA
    out.push({
      turnId: live.turnId,
      topicId: live.topicId,
      topicTitle: safeTitle,
      kind: live.kind,
      compacted: Boolean(live.compacted),
      created: live.created,
      score: Math.round(hit.score * 1000) / 1000,
      questionSnippet,
      answerSnippet,
      matchedPart: hit.part,
      matchedOffset: hit.start,
      matchedHeading: hit.heading || undefined,
      matchedSnippet: redactSecrets(hit.snippet, params.secrets),
      confidence: hit.confidence,
    })
  }
  return out
}
