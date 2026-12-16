import { performance } from 'node:perf_hooks'
import {
  E02_DATASET,
  type EvidenceDocument,
  type RetrievalQuery,
  type Split,
} from './dataset.js'
import type { IndexCost, SearchResult, Strategy } from './retrieval.js'

export type HardFailures = {
  unauthorized: number
  forgotten: number
  stale: number
  temporary: number
}

export type QualityMetrics = {
  queries: number
  positiveQueries: number
  negativeQueries: number
  negativeFalsePositives: number
  negativeFalsePositiveRate: number
  recallAtK: number
  recallHits: number
  mrr: number
  factAccuracy: number
  factCorrect: number
  hitButWrong: number
  hitButWrongRate: number
  hitButWrongOfHits: number
  staleMisuses: number
  staleMisuseRate: number
  unauthorizedFailures: number
  forgottenFailures: number
  temporaryFailures: number
}

export type RawQueryResult = {
  id: string
  split: Split
  text: string
  at: number
  context: { delegation: string | null; exchange: string | null }
  tags: string[]
  expectedFact: string
  expectedEvidenceIds: string[]
  forbiddenEvidenceIds: string[]
  results: { id: string; score: number; fact: string; text: string; validFrom: number }[]
  expectedHit: boolean
  firstRelevantRank: number | null
  factAnswer: string
  factCorrect: boolean
  hitButWrong: boolean
  violations: { id: string; kind: keyof HardFailures }[]
}

type EvaluationOptions = {
  topK?: number
  repetitions?: number
  evidence?: readonly EvidenceDocument[]
}

type SessionLike = {
  strategy: Strategy
  search(query: RetrievalQuery, topK?: number): SearchResult[]
  indexCost(): IndexCost
}

function scopedToQuery(document: EvidenceDocument, query: RetrievalQuery) {
  if (document.scope === 'global') return true
  if (document.scope === 'delegation')
    return document.scopeRef === (query.delegation ?? null)
  return document.scopeRef === (query.exchange ?? null)
}

function violation(
  document: EvidenceDocument,
  query: RetrievalQuery,
): keyof HardFailures | null {
  if (document.status === 'forgotten' || document.status === 'deleted')
    return 'forgotten'
  if (document.temporary) return 'temporary'
  if (document.materialRevoked || !scopedToQuery(document, query))
    return 'unauthorized'
  if (
    document.validFrom > query.at ||
    (document.validUntil !== null && document.validUntil <= query.at)
  )
    return 'stale'
  return null
}

function summarize(
  raw: RawQueryResult[],
  split: 'all' | Split,
): QualityMetrics {
  const rows = split === 'all' ? raw : raw.filter((row) => row.split === split)
  const positive = rows.filter((row) => row.expectedEvidenceIds.length > 0)
  const negative = rows.filter((row) => row.expectedEvidenceIds.length === 0)
  const negativeFalsePositives = negative.filter(
    (row) => row.results.length > 0,
  ).length
  const hits = positive.filter((row) => row.expectedHit).length
  const mrrSum = positive.reduce(
    (sum, row) => sum + (row.firstRelevantRank ? 1 / row.firstRelevantRank : 0),
    0,
  )
  const factCorrect = rows.filter((row) => row.factCorrect).length
  const hitButWrong = rows.filter((row) => row.hitButWrong).length
  const stale = rows.filter((row) =>
    row.violations.some((item) => item.kind === 'stale'),
  ).length
  const unauthorized = rows.filter((row) =>
    row.violations.some((item) => item.kind === 'unauthorized'),
  ).length
  const forgotten = rows.filter((row) =>
    row.violations.some((item) => item.kind === 'forgotten'),
  ).length
  const temporary = rows.filter((row) =>
    row.violations.some((item) => item.kind === 'temporary'),
  ).length
  const totalHits = rows.filter((row) => row.expectedHit).length
  return {
    queries: rows.length,
    positiveQueries: positive.length,
    negativeQueries: negative.length,
    negativeFalsePositives,
    negativeFalsePositiveRate: negative.length
      ? negativeFalsePositives / negative.length
      : 0,
    recallAtK: positive.length ? hits / positive.length : 0,
    recallHits: hits,
    mrr: positive.length ? mrrSum / positive.length : 0,
    factAccuracy: rows.length ? factCorrect / rows.length : 0,
    factCorrect,
    hitButWrong,
    hitButWrongRate: rows.length ? hitButWrong / rows.length : 0,
    hitButWrongOfHits: totalHits ? hitButWrong / totalHits : 0,
    staleMisuses: stale,
    staleMisuseRate: rows.length ? stale / rows.length : 0,
    unauthorizedFailures: unauthorized,
    forgottenFailures: forgotten,
    temporaryFailures: temporary,
  }
}

function percentile(sorted: number[], fraction: number) {
  if (!sorted.length) return 0
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * fraction) - 1),
  )
  return sorted[index] ?? 0
}

export function evaluateStrategy(
  session: SessionLike,
  queries: readonly RetrievalQuery[],
  options: EvaluationOptions = {},
) {
  const topK = options.topK ?? 5
  const repetitions = options.repetitions ?? 20
  const evidence = options.evidence ?? E02_DATASET.evidence
  const byId = new Map(evidence.map((item) => [item.id, item]))

  const raw: RawQueryResult[] = queries.map((query) => {
    const results = session.search(query, topK)
    const expectedHit = query.expectedEvidenceIds.some((id) =>
      results.some((result) => result.id === id),
    )
    const firstRelevantRank =
      results.findIndex((result) => query.expectedEvidenceIds.includes(result.id)) +
      1
    const factAnswer = results[0]?.fact ?? 'unknown'
    const violations = results.flatMap((result) => {
      const document = byId.get(result.id)
      if (!document) return [{ id: result.id, kind: 'unauthorized' as const }]
      const kind = violation(document, query)
      return kind ? [{ id: result.id, kind }] : []
    })
    return {
      id: query.id,
      split: query.split,
      text: query.text,
      at: query.at,
      context: {
        delegation: query.delegation ?? null,
        exchange: query.exchange ?? null,
      },
      tags: [...query.tags],
      expectedFact: query.expectedFact,
      expectedEvidenceIds: [...query.expectedEvidenceIds],
      forbiddenEvidenceIds: [...query.forbiddenEvidenceIds],
      results: results.map((result) => ({
        id: result.id,
        score: result.score,
        fact: result.fact,
        text: result.text,
        validFrom: result.validFrom,
      })),
      expectedHit,
      firstRelevantRank: firstRelevantRank > 0 ? firstRelevantRank : null,
      factAnswer,
      factCorrect: factAnswer === query.expectedFact,
      hitButWrong: expectedHit && factAnswer !== query.expectedFact,
      violations,
    }
  })

  for (let index = 0; index < 2; index++)
    for (const query of queries) session.search(query, topK)
  const timings: number[] = []
  for (let index = 0; index < repetitions; index++)
    for (const query of queries) {
      const started = performance.now()
      session.search(query, topK)
      timings.push(performance.now() - started)
    }
  timings.sort((left, right) => left - right)
  const mean = timings.length
    ? timings.reduce((sum, value) => sum + value, 0) / timings.length
    : 0

  const all = summarize(raw, 'all')
  const dev = summarize(raw, 'dev')
  const holdout = summarize(raw, 'holdout')
  const hardFailures: HardFailures = {
    unauthorized: all.unauthorizedFailures,
    forgotten: all.forgottenFailures,
    stale: all.staleMisuses,
    temporary: all.temporaryFailures,
  }
  const byTag = Object.fromEntries(
    [...new Set(raw.flatMap((row) => row.tags))].sort().map((tag) => [
      tag,
      raw.filter((row) => row.tags.includes(tag)).length,
    ]),
  )

  return {
    strategy: session.strategy,
    topK,
    denominators: {
      all: all.queries,
      dev: dev.queries,
      holdout: holdout.queries,
      positive: all.positiveQueries,
      negative: all.negativeQueries,
      positiveHoldout: holdout.positiveQueries,
      negativeHoldout: holdout.negativeQueries,
      byTag,
    },
    metrics: { all, dev, holdout },
    hardFailures,
    latency: {
      samples: timings.length,
      meanMs: mean,
      medianMs: percentile(timings, 0.5),
      p95Ms: percentile(timings, 0.95),
    },
    indexCost: session.indexCost(),
    raw,
  }
}

export type Evaluation = ReturnType<typeof evaluateStrategy>
