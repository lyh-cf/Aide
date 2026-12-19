import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const files = process.argv.slice(2)
assert.equal(files.length, 5, '需要五次独立实验的 JSON 回执')
const runs = files.map((file) => JSON.parse(readFileSync(file, 'utf8')))
const { node, platform, arch, digest, threshold } = runs[0]
const report = { baseline: 'ad719fb', node, platform, arch, digest, threshold, repeats: runs.length }
const median = (values) => [...values].sort((a, b) => a - b)[2]

for (const run of runs) {
  assert.deepEqual([run.node, run.platform, run.arch, run.digest, run.threshold], [node, platform, arch, digest, threshold])
}
for (const name of ['development', 'holdout', 'diagnostic']) {
  const groups = runs.map((r) => r.results[name])
  const { revision, dimension, vectorBytes, guards } = groups[0]
  const ranking = (g) => g.rows.map(({ keywordMs, vectorMs, ...row }) => row)
  const quality = (g) => Object.fromEntries(Object.entries(g.metrics).map(([key, { p95Ms, ...value }]) => [key, value]))
  const rows = ranking(groups[0])
  const metrics = quality(groups[0])
  const timings = groups.map((g) => {
    const current = ranking(g)
    assert.deepEqual(current, rows)
    assert.deepEqual(quality(g), metrics)
    assert.deepEqual([g.revision, g.dimension, g.vectorBytes, g.guards], [revision, dimension, vectorBytes, guards])
    return {
      rankingSha256: createHash('sha256').update(JSON.stringify(current)).digest('hex'),
      loadMs: g.loadMs, buildMs: g.buildMs, processMs: g.processMs,
      keywordMs: g.rows.map((r) => r.keywordMs), vectorMs: g.rows.map((r) => r.vectorMs),
      p95Ms: Object.fromEntries(Object.entries(g.metrics).map(([key, value]) => [key, value.p95Ms])),
    }
  })
  const medians = {
    loadMs: median(timings.map((t) => t.loadMs)), buildMs: median(timings.map((t) => t.buildMs)),
    processMs: median(timings.map((t) => t.processMs)),
    p95Ms: Object.fromEntries(Object.keys(metrics).map((k) => [k, median(timings.map((t) => t.p95Ms[k]))])),
  }
  report[name] = { revision, dimension, vectorBytes, guards, metrics, medians, rows, timings }
}
function format(value, indent = '') {
  if (Array.isArray(value)) return '[\n' + value.map((row) => indent + '  ' + JSON.stringify(row)).join(',\n') + '\n' + indent + ']'
  if (value === null || typeof value !== 'object' || indent.length >= 4) return JSON.stringify(value)
  const lines = Object.entries(value).map(([k, v]) => `${indent}  ${JSON.stringify(k)}: ${format(v, indent + '  ')}`)
  return '{\n' + lines.join(',\n') + '\n' + indent + '}'
}
console.log(format(report))
