import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'

type Probe = {
  interfaces: string[]
  active: string[]
  digest: string
  throttledPeriods?: number
}
type Report = {
  runId: string
  host: string
  control: { input: number; neighbor: boolean }
  ownership: { cancelled: number; otherState: string }
  pairs: { first: Probe; second: Probe; states: string[]; afterPeer: string; cancelled: number; remaining: number }[]
  removed: boolean
}
const load = (name: string): Report => JSON.parse(readFileSync(new URL(`../../docs/experiments/157-${name}.json`, import.meta.url), 'utf8'))
const report = load('results')

test('两个独立批次在同一平台取得一致的隔离结果', () => {
  const repeat = load('repeat')
  expect(report.host).toBe('darwin/arm64')
  expect(report.runId).toBeTruthy()
  expect(repeat.runId).toBeTruthy()
  expect(repeat.runId).not.toBe(report.runId)
  expect({ ...repeat, runId: report.runId }).toEqual(report)
})

function sample(name: string) {
  const bytes = readFileSync(new URL(`../attachments/${name}`, import.meta.url))
  return { size: bytes.length, digest: createHash('sha256').update(bytes).digest('hex') }
}

test('从容器回执核对单件输入、临时工作区、网络状态及进程权限', () => {
  const first = sample('blue.mp4')
  const second = sample('green.webm')
  expect(report.control).toEqual({ input: second.size, neighbor: true })
  expect(report.pairs).toHaveLength(3)
  for (const pair of report.pairs) {
    expect(pair.first.digest).toBe(first.digest)
    expect(pair.afterPeer).toBe(first.digest)
    expect(pair.second.digest).toBe(second.digest)
    for (const task of [pair.first, pair.second]) {
      expect(task.interfaces).toContain('lo')
      expect(task).toMatchObject({
        active: ['lo'], externalRoutes: 0, uid: 65534, gid: 65534, noNewPrivileges: 1, effectiveCaps: 0,
        rootReadOnly: true, inputReadOnly: true, neighborVisible: false,
        scratchInitiallyEmpty: true, scratchReadBack: true, scratchBytes: 1024 * 1024, scratchRestricted: true,
      })
    }
    expect(pair.second).toMatchObject({ full: true })
  }
})

test('核对容器内核配额、限流、并行交付和按批次回收', () => {
  for (const pair of report.pairs) {
    for (const task of [pair.first, pair.second])
      expect(task).toMatchObject({ cpu: '50000 100000', memory: 64 * 1024 * 1024, swap: 0, pids: 16 })
    expect(pair.second.throttledPeriods).toBeGreaterThan(0)
    expect(pair.states).toEqual(['running 0', 'exited 0'])
    expect(pair.cancelled).toBe(137)
    expect(pair.remaining).toBe(0)
  }
  expect(report.ownership).toEqual({ cancelled: 137, otherState: 'created 0' })
  expect(report.removed).toBe(true)
})
