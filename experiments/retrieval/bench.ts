import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { datasetLeakage, E02_DATASET } from './dataset.js'
import { evaluateStrategy } from './metrics.js'
import { openRetrieval, strategies, type Strategy } from './retrieval.js'

export const predeclaredRule = {
  recordedBeforeRun: '2026-12-16',
  topK: 5,
  hardElimination: {
    unauthorizedFailures: 0,
    forgottenFailures: 0,
    staleMisuses: 0,
    temporaryFailures: 0,
  },
  preferExtraIndexIf: {
    holdoutRecallAt5GainAtLeast: 0.15,
    holdoutMrrGainAtLeast: 0.15,
    holdoutFactAccuracyGainAtLeast: 0.05,
    maxP95LatencyMs: 50,
  },
  interpretation:
    '先淘汰任何越权、遗忘、过期误用或临时内容泄漏。无硬失败后，只有候选在独立留出集同时明显改善 Recall@5、MRR 与模拟事实正确率，才值得引入额外索引；只改善召回但答错更多仍不采用。',
  simulationBoundary:
    'vector-hash 是确定性中文二元组／字符三元组哈希向量，不是真实 embedding 模型；真实向量与混合方案在真实调用验证前不得直接采用。',
}

type StrategyResult = ReturnType<typeof evaluateStrategy> & {
  indexCost: ReturnType<ReturnType<typeof openRetrieval>['indexCost']> & {
    sqliteFileBytes: number
    evidenceOnlyFileBytes: number
    sqliteExtraFileBytes: number
  }
}

const dir = mkdtempSync(join(tmpdir(), 'aide-e02-'))
const evidence = E02_DATASET.evidence
const queries = E02_DATASET.queries
const runs: StrategyResult[] = []

function fileBytes(path: string) {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

try {
  const baselinePath = join(dir, 'evidence-only.sqlite')
  const baseline = openRetrieval('structured-keyword', { dbPath: baselinePath })
  baseline.close()
  const evidenceOnlyFileBytes = fileBytes(baselinePath)

  for (const strategy of strategies) {
    const path = join(dir, strategy + '.sqlite')
    const session = openRetrieval(strategy, { dbPath: path })
    try {
      const evaluation = evaluateStrategy(session, queries, {
        topK: predeclaredRule.topK,
        repetitions: 30,
        evidence,
      })
      const sqliteFileBytes = fileBytes(path)
      runs.push({
        ...evaluation,
        indexCost: {
          ...evaluation.indexCost,
          sqliteFileBytes,
          evidenceOnlyFileBytes,
          sqliteExtraFileBytes: Math.max(
            0,
            sqliteFileBytes - evidenceOnlyFileBytes,
          ),
        },
      })
    } finally {
      session.close()
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}

const baseline = runs.find((run) => run.strategy === 'structured-keyword')!
const threshold = predeclaredRule.preferExtraIndexIf
const zeroHardFailures = (run: StrategyResult) =>
  Object.values(run.hardFailures).every((value) => value === 0)
const gains = (run: StrategyResult) => ({
  recallAt5:
    run.metrics.holdout.recallAtK - baseline.metrics.holdout.recallAtK,
  mrr: run.metrics.holdout.mrr - baseline.metrics.holdout.mrr,
  factAccuracy:
    run.metrics.holdout.factAccuracy - baseline.metrics.holdout.factAccuracy,
})
const qualifying = runs.filter((run) => {
  if (run.strategy === 'structured-keyword') return false
  const gain = gains(run)
  return (
    zeroHardFailures(run) &&
    run.latency.p95Ms <= threshold.maxP95LatencyMs &&
    gain.recallAt5 >= threshold.holdoutRecallAt5GainAtLeast &&
    gain.mrr >= threshold.holdoutMrrGainAtLeast &&
    gain.factAccuracy >= threshold.holdoutFactAccuracyGainAtLeast
  )
})
const adoptable = qualifying.filter(
  (run) => run.strategy === 'segmented-fts5',
)
const selected =
  adoptable.sort(
    (left, right) =>
      right.metrics.holdout.factAccuracy - left.metrics.holdout.factAccuracy ||
      right.metrics.holdout.recallAtK - left.metrics.holdout.recallAtK ||
      right.metrics.holdout.mrr - left.metrics.holdout.mrr ||
      left.latency.p95Ms - right.latency.p95Ms,
  )[0] ??
  (zeroHardFailures(baseline) &&
  baseline.latency.p95Ms <= threshold.maxP95LatencyMs
    ? baseline
    : null)

const decision = {
  selected: selected?.strategy ?? null,
  selectedKind:
    selected?.strategy === 'structured-keyword'
      ? 'simple-baseline'
      : selected?.strategy === 'segmented-fts5'
        ? 'adoptable-index'
        : 'unresolved',
  simulationOnly: runs
    .filter((run) => run.strategy === 'vector-hash' || run.strategy === 'hybrid')
    .map((run) => ({
      strategy: run.strategy,
      gains: gains(run),
      qualifying: qualifying.includes(run),
      adoptable: false,
      reason: '向量为确定性哈希模拟，真实 embedding 调用未执行，不能据此引入索引。',
    })),
  rationale: selected
    ? selected.strategy === 'structured-keyword'
      ? '结构化权限过滤与关键词评分没有硬失败，且其余可实际验证方案未达到预先规定的留出集质量增益门槛；优先保留更简单、无额外索引的方案。'
      : '中文分词 FTS5 通过零硬失败与延迟门槛，并在留出集达到预先规定的 Recall@5、MRR 与事实正确率增益，因此引入该索引。'
    : '没有方案同时满足零硬失败与延迟门槛。',
  reselectIf:
    '真实 embedding 调用在相同留出集证明语义改写收益且零越权/遗忘/过期失败时重选向量或混合；若中文分词 FTS5 在真实记录上达到增益门槛，可增加 FTS 索引；若上下文预算或规模改变，重新评估索引成本与延迟。',
}

const evidenceById = new Map(evidence.map((item) => [item.id, item]))
const counterexamples = runs.map((run) => ({
  strategy: run.strategy,
  misses: run.raw
    .filter((row) => row.expectedEvidenceIds.length > 0 && !row.expectedHit)
    .map((row) => ({
      query: row.id,
      expectedEvidenceIds: row.expectedEvidenceIds,
      returned: row.results.map((result) => result.id),
    })),
  hitButWrong: run.raw
    .filter((row) => row.hitButWrong)
    .map((row) => ({
      query: row.id,
      expectedFact: row.expectedFact,
      answer: row.factAnswer,
      returnedTop: row.results[0]?.id ?? null,
    })),
  hardFailures: run.raw
    .filter((row) => row.violations.length > 0)
    .map((row) => ({ query: row.id, violations: row.violations })),
}))

const sqlite = new Database(':memory:')
const sqliteVersion = String(
  sqlite.prepare('SELECT sqlite_version()').pluck().get(),
)
sqlite.close()
const codeDigest = Object.fromEntries(
  ['dataset.ts', 'retrieval.ts', 'metrics.ts', 'bench.ts'].map((file) => [
    file,
    createHash('sha256')
      .update(readFileSync(join('experiments/retrieval', file)))
      .digest('hex'),
  ]),
)

const results = {
  experiment: 'E02',
  recordedAt: new Date().toISOString(),
  environment: {
    node: process.version,
    sqlite: sqliteVersion,
    betterSqlite3: '12.11.1',
    platform: process.platform,
  },
  reproduction: 'npm run bench:retrieval && npx vitest run experiments/retrieval',
  realCalls: {
    embedding: 'not-run',
    answerModel: 'not-run',
    reason: '本实验不调用外部 embedding 或真实答案模型；事实正确率由首条证据的事实标签模拟，明确不代表真实模型质量。',
  },
  dataset: {
    version: E02_DATASET.version,
    createdAt: E02_DATASET.createdAt,
    source: E02_DATASET.source,
    authorization: E02_DATASET.authorization,
    knownGaps: E02_DATASET.knownGaps,
    leakage: datasetLeakage(E02_DATASET),
    evidence,
    queries,
  },
  controls: {
    topK: predeclaredRule.topK,
    repetitionsPerQuery: 30,
    warmupPerQuery: 2,
    commonFilter:
      '所有策略先用同一 SQL 过滤：非 forgotten/deleted；validFrom<=at且validUntil为空或>at；materialRevoked=0；temporary=0；scope 仅允许 global、匹配 delegation 或匹配 exchange。',
    indexCostBasis:
      '逻辑字节为 FTS token UTF-8 长度或向量 BLOB 字节；SQLite 增量以同一份 evidence-only 基线文件为参照。',
  },
  predeclaredRule,
  implementationDigest: codeDigest,
  comparison: runs,
  counterexamples,
  decision,
  limitations: [
    '样本为 38 条工程自建脱敏合成记录、38 条查询，dev 23 / holdout 15；规模不能外推生产命中率。',
    '没有真实用户记录、错别字、方言或跨月长对话；真实 embedding 与真实答案模型均未调用。',
    'vector-hash 只模拟向量管线的权限过滤、延迟与索引成本，不能证明语义召回收益。',
    '延迟为本机单进程 SQLite 热路径测量，不包含网络、冷启动、模型推理或真实并发。',
    '命中但答错按首条返回证据的事实标签模拟；真实模型可能综合多条证据，因此真实事实正确率未验证。',
  ],
}

writeFileSync(
  'docs/experiments/26-results.json',
  JSON.stringify(results, null, 2) + '\n',
)

console.log(
  JSON.stringify(
    {
      decision: results.decision,
      comparison: results.comparison.map((run) => ({
        strategy: run.strategy,
        holdout: run.metrics.holdout,
        latency: run.latency,
        indexCost: run.indexCost,
        hardFailures: run.hardFailures,
      })),
      counterexamples: results.counterexamples,
    },
    null,
    2,
  ),
)
