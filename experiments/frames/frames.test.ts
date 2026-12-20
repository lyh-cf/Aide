import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'

const report = JSON.parse(readFileSync(new URL('../../docs/experiments/156-results.json', import.meta.url), 'utf8')) as {
  baseline: { bytes: number; colors: string }
  frames: { key: string; bytes: number; colors: string }[]
  memory: { key: string; peakBytes: number; bytes: number }[]
  faults: { mode: string; releaseMs: number; emitted: number }[]
  pixelControl: { maxPixels: number; rejected: boolean; bytes: number }[]
  unchanged: number
  removed: boolean
}

function median(values: number[]) {
  expect(values).toHaveLength(5)
  return values.sort((a, b) => a - b)[2]!
}

test('从抽帧回执核对三段颜色、实际输出、像素对照和两组峰值中位数', () => {
  const bytes = 160 * 90 * 3
  expect(report.baseline).toEqual({ colors: 'RRR', bytes: 640 * 360 * 3 * 3 })
  expect(report.frames.map(({ key, colors }) => [key, colors])).toEqual([
    ['360p', 'RGB'], ['1080p', 'RGB'], ['blue.mp4', 'BB'], ['green.webm', 'GG'], ['short', 'R'],
  ])
  for (const frame of report.frames) expect(frame.bytes).toBe(frame.colors.length * bytes)
  expect(report.pixelControl).toMatchObject([
    { maxPixels: 2304000, rejected: true, bytes: 0 },
    { maxPixels: 9000000, rejected: false, bytes },
  ])
  for (const [key, expected] of [['360p', '26.05'], ['1080p', '38.20']] as const) {
    const samples = report.memory.filter((row) => row.key === key)
    for (const sample of samples) expect(sample.bytes).toBe(3 * bytes)
    const peak = median(samples.map((row) => row.peakBytes))
    expect((peak / 1048576).toFixed(2)).toBe(expected)
  }
})

test('从故障回执区分收到半成品后的终止、排队取消和超时，核对执行顺序与清理', () => {
  expect(report.faults).toHaveLength(10)
  for (const [mode, expected] of [['cancel', 1.218], ['timeout', 2.614]] as const) {
    const samples = report.faults.filter((row) => row.mode === mode)
    expect(median(samples.map((row) => row.releaseMs))).toBe(expected)
    for (const row of samples) {
      expect(row.releaseMs).toBeGreaterThanOrEqual(0)
      expect(row.releaseMs).toBeLessThanOrEqual(1000)
      expect(row).toMatchObject({
        reason: mode === 'cancel' ? 'AbortError' : 'TimeoutError', emitted: 160 * 90 * 3,
        started: ['1080p', 'green.webm', 'blue.mp4'], exits: ['SIGKILL', 0, 0],
        queuedCancel: 'AbortError', queuedTimeout: 'TimeoutError', overflow: '等待队列已满',
        deliveredWhilePeerPaused: true, retired: 3,
      })
    }
  }
  expect(report.unchanged).toBe(7)
  expect(report.removed).toBe(true)
})
