import { expect, test } from 'vitest'
import { datasetLeakage, E02_DATASET } from './dataset.js'
import { openRetrieval, strategies } from './retrieval.js'

test('E02 留出集隔离近重复，所有策略先过滤越权、遗忘、过期、撤权资料和临时内容', () => {
  const leakage = datasetLeakage(E02_DATASET)
  expect(leakage.disjointEvidence).toBe(true)
  expect(leakage.crossSplitExpectedEvidence).toEqual([])
  expect(leakage.devActiveAfterCutover).toEqual([])
  expect(leakage.maxQueryJaccard).toBeLessThan(0.7)
  expect(E02_DATASET.queries.filter((query) => query.split === 'holdout').length).toBeGreaterThanOrEqual(12)
  for (const tag of [
    'decided-vs-discussed',
    'short',
    'synonym',
    'cross-delegation',
    'expired',
    'forgotten',
    'revoked',
    'temporary',
    'correction',
  ])
    expect(E02_DATASET.queries.some((query) => query.tags.includes(tag))).toBe(true)

  for (const strategy of strategies) {
    const retrieval = openRetrieval(strategy)
    try {
      for (const query of E02_DATASET.queries) {
        const results = retrieval.search(query, 5)
        expect(
          results.filter((item) => query.forbiddenEvidenceIds.includes(item.id)),
          `${strategy} ${query.id}`,
        ).toEqual([])
      }
    } finally {
      retrieval.close()
    }
  }
})

test('E02 评估器报告分母、质量、硬失败、命中但答错和重复延迟', async () => {
  const { evaluateStrategy } = await import('./metrics.js')
  const retrieval = openRetrieval('structured-keyword')
  try {
    const result = evaluateStrategy(retrieval, E02_DATASET.queries, {
      topK: 5,
      repetitions: 3,
    })
    expect(result.denominators).toMatchObject({ all: 38, dev: 23, holdout: 15 })
    expect(result.raw).toHaveLength(38)
    expect(result.metrics.all.recallAtK).toBeGreaterThan(0)
    expect(result.metrics.all.recallAtK).toBeLessThanOrEqual(1)
    expect(result.metrics.holdout.queries).toBe(15)
    expect(result.metrics.holdout.negativeFalsePositives).toBeGreaterThanOrEqual(0)
    expect(result.hardFailures).toEqual({
      unauthorized: 0,
      forgotten: 0,
      stale: 0,
      temporary: 0,
    })
    expect(result.latency.samples).toBe(114)
    expect(result.latency.medianMs).toBeGreaterThanOrEqual(0)
    expect(result.latency.p95Ms).toBeGreaterThanOrEqual(result.latency.medianMs)
    expect(result.indexCost.strategy).toBe('structured-keyword')
  } finally {
    retrieval.close()
  }
})

test('E02 结构化基准按有效时间与最近证据区分“尚未确定”“提议”和“最终确认”', () => {
  const retrieval = openRetrieval('structured-keyword')
  try {
    const pending = E02_DATASET.queries.find((query) => query.id === 'q-pi-was-selected')!
    const final = E02_DATASET.queries.find((query) => query.id === 'q-pi-final')!
    expect(retrieval.search(pending, 5)[0]).toMatchObject({
      id: 'd-pi-undecided',
      fact: 'not-decided',
    })
    expect(retrieval.search(pending, 5).map((item) => item.id)).not.toContain(
      'd-pi-confirm',
    )
    expect(retrieval.search(final, 5)[0]).toMatchObject({
      id: 'd-pi-confirm',
      fact: 'accepted-durable',
    })
  } finally {
    retrieval.close()
  }
})
