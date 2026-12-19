import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'

type Row = {
  name: string
  category: 'literal' | 'rewrite' | 'negative'
  expected: string | null
  keyword: string[]
  semantic: { id: string; score: number }[]
}
type Costs = { loadMs: number; buildMs: number; processMs: number; p95Ms: Record<string, number> }
type Timing = Costs & { keywordMs: number[]; vectorMs: number[]; rankingSha256: string }
type Split = {
  rows: Row[]
  guards: { encoded: number; excluded: number; emptyQueriesAfterDelete: number }
  dimension: number
  vectorBytes: number
  timings: Timing[]
  medians: Costs
  metrics: Record<string, unknown>
}
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const report = JSON.parse(read('../../docs/experiments/152-results.json')) as {
  development: Split; holdout: Split; diagnostic: Split; threshold: number; digest: string
}

test('中文语义实验按开发集负样本固定门槛，留出目标与开发目标分离', () => {
  expect(createHash('sha256').update(read('./paraphrases.mjs')).digest('hex')).toBe(report.digest)
  const cutoff = Math.max(...report.development.rows.filter((r) => r.category === 'negative')
    .flatMap((r) => r.semantic.map((hit) => hit.score)))
  expect(report.threshold).toBe(cutoff)
  const names = new Set<string>()
  for (const [split, n] of [[report.development, 10], [report.holdout, 16], [report.diagnostic, 1]] as const) {
    const labels = new Set(split.rows.map((r) => r.name))
    expect(labels.size).toBe(n)
    expect(split.guards).toMatchObject({
      encoded: n, excluded: 6, encodedAfterDelete: 0, otherScopeKept: true,
      unrelatedScopeExcluded: true, emptyQueriesAfterDelete: 3 * n,
    })
    expect(split.vectorBytes).toBe(n * split.dimension * 8)
    for (const name of labels) {
      expect(names.has(name)).toBe(false)
      names.add(name)
      const rows = split.rows.filter((r) => r.name === name)
      expect(rows.map((r) => r.category)).toEqual(['literal', 'rewrite', 'negative'])
      for (const row of rows) {
        expect(row.expected).toBe(row.category === 'negative' ? null : name)
        expect(row.semantic).toHaveLength(Math.min(n, 5))
        expect(new Set(row.semantic.map((hit) => hit.id)).size).toBe(row.semantic.length)
        expect([...row.keyword, ...row.semantic.map((hit) => hit.id)].every((id) => labels.has(id))).toBe(true)
        expect(row.semantic.every((hit, i) => i === 0 || hit.score <= row.semantic[i - 1]!.score)).toBe(true)
      }
    }
  }
})

test('从原始排名独立复算前五、错误候选、负样本误报及五批查询延迟', () => {
  for (const split of [report.development, report.holdout, report.diagnostic]) {
    const digest = createHash('sha256').update(JSON.stringify(split.rows)).digest('hex')
    expect(split.timings).toHaveLength(5)
    for (const timing of split.timings) expect(timing.rankingSha256).toBe(digest)
    const middle = (values: number[]) => values.sort((a, b) => a - b)[2]
    for (const key of ['loadMs', 'buildMs', 'processMs'] as const)
      expect(split.medians[key]).toBe(middle(split.timings.map((t) => t[key])))
    for (const strategy of ['keyword', 'semantic', 'fallback', 'ungated']) {
      const chosen = split.rows.map((row) => {
        if (strategy === 'keyword' || (strategy === 'fallback' && row.keyword.length)) return row.keyword
        return row.semantic.filter((hit) => strategy === 'ungated' || hit.score > report.threshold).map((hit) => hit.id)
      })
      const summarize = (category?: string) => {
        const values = split.rows.flatMap((row, i) => {
          if (!row.expected || (category && row.category !== category)) return []
          const index = chosen[i]!.indexOf(row.expected)
          return [index === -1 ? 0 : 1 / (index + 1)]
        })
        return { n: values.length, top1: values.filter((v) => v === 1).length, top5: values.filter((v) => v > 0).length,
          mrr: values.reduce((sum, v) => sum + v, 0) / values.length }
      }
      const rows = split.rows
      expect(split.metrics[strategy]).toEqual({
        literal: summarize('literal'), rewrite: summarize('rewrite'), positive: summarize(),
        negative: { n: rows.length / 3, falseHits: rows.filter((r, i) => !r.expected && chosen[i]!.length).length },
        wrongOnly: rows.filter((r, i) => r.expected && chosen[i]!.length && !chosen[i]!.includes(r.expected)).length,
        fallbacks: strategy === 'fallback' ? rows.filter((r) => !r.keyword.length).length : 0,
      })
      expect(split.medians.p95Ms[strategy]).toBe(middle(split.timings.map((t) => t.p95Ms[strategy]!)))
      for (const timing of split.timings) {
        const values = rows.map((row, i) => {
          if (strategy === 'keyword') return timing.keywordMs[i]!
          if (strategy !== 'fallback') return timing.vectorMs[i]!
          return timing.keywordMs[i]! + (row.keyword.length ? 0 : timing.vectorMs[i]!)
        }).sort((a, b) => a - b)
        expect(timing.p95Ms[strategy]).toBe(values[Math.ceil(values.length * 0.95) - 1])
      }
    }
  }
})
