import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'

type Row = [number, number, number, number, number, number, number, number, number, number, number, number]
type Groups = Record<string, { rows: Row[]; lastParts: Record<string, number[]> }>
const report = JSON.parse(readFileSync(new URL('../../docs/experiments/162-results.json', import.meta.url), 'utf8')) as {
  reference: number; before: Groups; after: Groups; encodings: string[]
}

test('完整请求回放按两套编码独立核对超线与估算偏差', () => {
  expect(report.reference).toBe(128000 - 16384 - 4096)
  expect(report.encodings).toEqual(['cl100k_base', 'o200k_base'])
  for (const groups of [report.before, report.after]) {
    expect(Object.keys(groups)).toHaveLength(11)
    const rows = Object.values(groups).flatMap(({ rows }) => rows)
    expect(rows).toHaveLength(88)
    for (const row of rows) {
      const [, units, bytes, toolUnits, cl, o, byUnits, byBytes, upper] = row
      expect(toolUnits).toBeLessThanOrEqual(48000)
      expect(byUnits).toBe(Math.ceil(units / 3.5))
      expect(byBytes).toBe(Math.ceil(bytes / 3))
      expect(upper).toBe(bytes)
      expect(Math.max(cl, o)).toBeLessThanOrEqual(bytes)
    }
    for (const token of [4, 5] as const) {
      const over = rows.filter((row) => row[token] > report.reference)
      expect(over.length).toBeGreaterThan(0)
      expect(over.every((row) => row[6] <= report.reference)).toBe(true)
      expect(over.some((row) => row[7] <= report.reference)).toBe(true)
      expect(rows.some((row) => row[token] <= report.reference && row[8] > report.reference)).toBe(true)
    }
  }
})

test('缩减旧回答能改善长回答样本，用户问题本身过长仍有未解决的反例', () => {
  for (const [key, group] of Object.entries(report.after)) {
    expect(group.rows.map((row) => row[0])).toEqual([0, 1, 2, 3, 4, 5, 6, 7])
    expect(group.lastParts.definitions?.every((n) => n > 0)).toBe(true)
    expect(group.lastParts.results?.every((n) => n > 0)).toBe(true)
    for (const row of group.rows) {
      const over = Math.max(row[4], row[5]) > report.reference
      expect(row[9] > 0).toBe(over)
      if (!over) expect([row[10], row[11]]).toEqual([row[4], row[5]])
      if (key === 'chat/longQuestions') {
        expect(row[9]).toBe(20)
        expect(Math.max(row[10], row[11])).toBeGreaterThan(report.reference)
      } else {
        expect(Math.max(row[10], row[11])).toBeLessThanOrEqual(report.reference)
      }
    }
  }
})
