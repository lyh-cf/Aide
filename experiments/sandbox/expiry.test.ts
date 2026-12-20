import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'

type Timing = {
  events: { action: string; atMs: number; code?: string }[]
  runMs: number
  removedMs: number
}
type Trial = {
  action: string
  signal: string
  stopped?: boolean
  before: string
  observed: string
  timing: Timing | null
  remaining: number
  first: { removed: number; previouslyRetired: boolean }
  repeat: { removed: number; previouslyRetired: boolean }
}
type Report = {
  runId: string
  controls: Trial[]
  normal: Timing & { digest: string }
  trials: { pair: Trial[]; after: string }[]
  cleaned: boolean
}
const results = ['results', 'repeat'].map((name): Report =>
  JSON.parse(readFileSync(new URL(`../../docs/experiments/159-${name}.json`, import.meta.url), 'utf8')),
)
const digest = createHash('sha256').update(readFileSync(new URL('../attachments/blue.mp4', import.meta.url))).digest('hex')

function events(timing: Timing, code: string) {
  expect(timing.events.map((event) => event.action)).toEqual(['start', 'die', 'destroy'])
  const [start, die, destroy] = timing.events
  expect(die!.code).toBe(code)
  expect(timing.runMs).toBe(die!.atMs - start!.atMs)
  expect(timing.removedMs).toBe(destroy!.atMs - start!.atMs)
  expect(timing.removedMs).toBeGreaterThanOrEqual(timing.runMs)
  expect(timing.removedMs).toBeLessThanOrEqual(5000)
}

test('核对只开自动删除、只设时限与未启动三类残留，区分登记恢复与引擎自动移除', () => {
  expect(new Set(results.map((result) => result.runId)).size).toBe(2)
  for (const result of results) {
    expect(result.controls.map((row) => [row.action, row.observed])).toEqual([
      ['running', 'running 0'], ['auto', 'running 0'], ['timer', 'exited 124'], ['unstarted', 'created 0'],
    ])
    for (const row of result.controls) {
      expect(row.signal).toBe('SIGKILL')
      expect(row.remaining).toBe(1)
      expect(row.first.removed).toBe(1)
      expect(row.repeat.removed).toBe(0)
    }
  }
})

test('监督者退出后两类任务均有超时和销毁事件，正常任务与同伴摘要保持正确', () => {
  for (const result of results) {
    events(result.normal, '0')
    expect(result.normal.digest).toBe(digest)
    expect(result.cleaned).toBe(true)
    expect(result.trials).toHaveLength(3)
    for (const { pair, after } of result.trials) {
      expect(after).toBe(digest)
      expect(pair.map((row) => [row.action, row.stopped])).toEqual([['bounded', false], ['stalled', true]])
      for (const row of pair) {
        expect(row).toMatchObject({
          signal: 'SIGKILL', before: 'running 0', observed: 'removed', remaining: 0,
          first: { removed: 0, previouslyRetired: false }, repeat: { removed: 0, previouslyRetired: true },
        })
        events(row.timing!, '124')
        expect(row.timing!.runMs).toBeGreaterThanOrEqual(1950)
      }
    }
  }
})
