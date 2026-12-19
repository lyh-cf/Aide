import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { development, holdout, diagnostic } from './paraphrases.mjs'
import { runCases } from './semantic-cases.mjs'

const executable = process.argv[2]
assert.ok(executable, '请传入编译好的本机句向量实验程序路径')
const digest = createHash('sha256').update(readFileSync(new URL('./paraphrases.mjs', import.meta.url))).digest('hex')
assert.equal(digest, '60c1503e9c22d321bce3e72cfc605bee75f88f611e68dc50be206e23a52b02e7')
const categories = ['literal', 'rewrite', 'negative']
const percentile = (values, p) => [...values].sort((a, b) => a - b)[Math.ceil(p * values.length) - 1]

function evaluate(cases, docs, baseline) {
  const questions = cases.flatMap(([name, , ...texts]) => texts.map((text, index) => ({
    name, text, category: categories[index], expected: index === 2 ? null : name,
  })))
  const input = JSON.stringify({ documents: docs.map((d) => d.text), queries: questions.map((q) => q.text) })
  const start = performance.now()
  const processResult = spawnSync(executable, [], { input, encoding: 'utf8' })
  const processMs = performance.now() - start
  assert.equal(processResult.status, 0, processResult.stderr)
  const { revision, dimension, loadMs, buildMs, scores, queryMs } = JSON.parse(processResult.stdout)
  assert.equal(scores.length, questions.length)
  assert.equal(queryMs.length, questions.length)
  const rows = questions.map(({ text, ...labels }, i) => {
    const begin = performance.now()
    const keyword = baseline(text)
    const keywordMs = performance.now() - begin
    assert.equal(scores[i].length, docs.length)
    const semantic = scores[i].map((score, k) => {
      assert.ok(Number.isFinite(score) && Math.abs(score) <= 1.000001)
      return { id: docs[k].name, score }
    }).sort((a, b) => b.score - a.score).slice(0, 5)
    return { ...labels, keyword, semantic, keywordMs, vectorMs: queryMs[i] }
  })
  return { revision, dimension, loadMs, buildMs, processMs, vectorBytes: docs.length * dimension * 8, rows }
}

function metrics(rows, strategy, threshold) {
  const ranks = { literal: [], rewrite: [], negative: [] }
  const costs = []
  let wrongOnly = 0
  let fallbacks = 0
  for (const row of rows) {
    const vector = row.semantic.filter((hit) => hit.score > threshold).map((hit) => hit.id)
    const supplement = strategy === 'fallback' && !row.keyword.length
    const selected = strategy === 'semantic' || supplement ? vector : row.keyword
    if (supplement) fallbacks++
    if (row.expected && selected.length && !selected.includes(row.expected)) wrongOnly++
    ranks[row.category].push(row.expected ? selected.indexOf(row.expected) + 1 : Number(selected.length > 0))
    costs.push(strategy === 'semantic' ? row.vectorMs : row.keywordMs + (supplement ? row.vectorMs : 0))
  }
  function summarize(values) {
    return { n: values.length, top1: values.filter((v) => v === 1).length, top5: values.filter(Boolean).length,
      mrr: values.reduce((sum, v) => sum + (v ? 1 / v : 0), 0) / values.length }
  }
  return {
    literal: summarize(ranks.literal), rewrite: summarize(ranks.rewrite),
    positive: summarize([...ranks.literal, ...ranks.rewrite]),
    negative: { n: ranks.negative.length, falseHits: ranks.negative.filter(Boolean).length },
    wrongOnly, fallbacks, p95Ms: percentile(costs, 0.95),
  }
}

function collect(cases) {
  return runCases(cases, (docs, baseline) => evaluate(cases, docs, baseline))
}
const dev = collect(development)
const threshold = Math.max(...dev.rows.filter((r) => r.category === 'negative').map((r) => r.semantic[0].score))
const results = { development: dev, holdout: collect(holdout), diagnostic: collect(diagnostic) }
for (const split of Object.values(results)) {
  assert.equal(split.revision, dev.revision)
  assert.equal(split.dimension, dev.dimension)
  split.metrics = {
    keyword: metrics(split.rows, 'keyword', threshold), semantic: metrics(split.rows, 'semantic', threshold),
    fallback: metrics(split.rows, 'fallback', threshold), ungated: metrics(split.rows, 'semantic', -Infinity),
  }
}
assert.equal(dev.metrics.semantic.negative.falseHits, 0)
console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, digest, threshold, results }))
