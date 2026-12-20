import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'

type Probe = {
  interfaces: string[]
  active: string[]
  digest: string
  throttledPeriods?: number
}
const report = JSON.parse(readFileSync(new URL('../../docs/experiments/157-results.json', import.meta.url), 'utf8')) as {
  control: { input: number; neighbor: boolean }
  ownership: { cancelled: number; otherState: string }
  pairs: { first: Probe; second: Probe; states: string[]; cancelled: number; remaining: number }[]
  removed: boolean
}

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
