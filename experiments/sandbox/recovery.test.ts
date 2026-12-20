import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'

type Recovery = { status: string; removed?: number; previouslyRetired?: boolean }
type Report = {
  runId: string
  replacement: { sameLabel: boolean; state: string }
  active: Recovery
  after: string
  trials: { stage: string; before: string[]; reopened: number; first: Recovery; repeat: Recovery }[]
  discovery: Record<string, Recovery>
  competition: Recovery[]
  interrupted: Recovery
  mismatch: { unregisteredRejected: boolean; foreignPreserved: boolean; duplicatePreserved: number; late: Recovery }
  deadline: { before: string; outcome: string; clientExit: number; remaining: number }
  cleaned: boolean
}
const load = (name: string): Report => JSON.parse(readFileSync(new URL(`../../docs/experiments/158-${name}.json`, import.meta.url), 'utf8'))
const samples = [load('results'), load('repeat')]
const digest = createHash('sha256').update(readFileSync(new URL('../attachments/blue.mp4', import.meta.url))).digest('hex')

test('从两个独立批次复核三个退出边界与重复恢复，活跃任务交付原始摘要', () => {
  expect(new Set(samples.map((sample) => sample.runId)).size).toBe(2)
  for (const sample of samples) {
    expect(sample.trials.map((trial) => trial.stage)).toEqual(['registered', 'created', 'running'])
    for (const trial of sample.trials) {
      const before = trial.stage === 'registered' ? [] : [`${trial.stage} 0`]
      expect(trial.before).toEqual(before)
      expect(trial.reopened).toBe(0)
      expect(trial.first).toEqual({ status: 'retired', removed: before.length, previouslyRetired: false })
      expect(trial.repeat).toEqual({ status: 'retired', removed: 0, previouslyRetired: true })
    }
    expect(sample.after).toBe(digest)
    expect(sample.active).toEqual({ status: 'busy', removed: 0 })
    expect(sample.cleaned).toBe(true)
  }
})

test('复核目录扫描、竞争接管、回收中断、归属不确定与超时清理', () => {
  for (const sample of samples) {
    expect(sample.discovery).toEqual({
      live: { status: 'busy', removed: 0 }, lost: { status: 'retired', removed: 1, previouslyRetired: false },
      broken: { status: 'unconfirmed' }, unknown: { status: 'unconfirmed' },
    })
    expect(sample.replacement).toEqual({ sameLabel: true, state: 'created 0' })
    expect(sample.competition.map((result) => result.removed)).toEqual([0, 1])
    expect(sample.interrupted).toEqual({ status: 'retired', removed: 0, previouslyRetired: false })
    expect(sample.mismatch).toEqual({
      unregisteredRejected: true, foreignPreserved: true, unrecordedState: 'running 0', duplicatePreserved: 2,
      late: { status: 'retired', removed: 1, previouslyRetired: true },
    })
    expect(sample.deadline).toEqual({ before: 'running 0', outcome: 'timeout', clientExit: 137, remaining: 0 })
  }
})
