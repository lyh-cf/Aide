import { test, expect } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openPublication } from './publication.js'

test('独立连接接管后旧执行者不能再更新进度、登记版本、推进基准或通知，已花预算不变', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aide-owner-'))
  const first = openPublication(dir),
    second = openPublication(dir)
  try {
    expect(first.claim(0)).toBe(1)
    expect(second.claim(0)).toBeNull()
    expect(first.advance(1, 3)).toBe(true)
    expect(second.claim(1)).toBe(2)
    const snapshot = second.status()
    expect(snapshot).toMatchObject({
      spent: 3,
      progress: 1,
      baseline: 0,
      versions: 0,
      notifications: 0,
    })
    expect(first.advance(1, 8)).toBe(false)
    expect(first.publish(1, 'old')).toBe(false)
    expect(second.status()).toEqual(snapshot)
    expect(second.publish(2, 'new')).toBe(true)
    expect(first.publish(1, 'late')).toBe(false)
    expect(second.status()).toMatchObject({
      spent: 3,
      baseline: 2,
      versions: 1,
      notifications: 1,
      report: 'new',
    })
  } finally {
    first.close()
    second.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

import { run } from './run.js'
for (const mode of ['hooks', 'durable']) {
  test(
    mode + ' 写完文件但未登记时，恢复只能看到孤立文件，核验后才能登记',
    () => {
      const trace = run(mode, 'file')
      expect(
        trace.events.find((e) => e.type === 'reopen')?.value,
      ).toMatchObject({
        state: 'running',
        versions: 0,
        notifications: 0,
        orphan: true,
      })
      expect(trace.events.at(-1)?.value).toMatchObject({
        state: 'done',
        accepted: 1,
        versions: 1,
        notifications: 1,
        report: 'done',
      })
    },
  )
}

for (const mode of ['hooks', 'durable']) {
  test(mode + ' 登记完成后、在线推送前崩溃，重开保留唯一版本和通知', () => {
    const trace = run(mode, 'push')
    const before = trace.events.find((e) => e.type === 'reopen')?.value
    expect(before).toMatchObject({
      state: 'done',
      accepted: 1,
      versions: 1,
      notifications: 1,
      orphan: false,
    })
    expect(trace.events.at(-1)?.value).toMatchObject({
      state: 'done',
      versions: 1,
      notifications: 1,
    })
    expect(trace.requests).toHaveLength(2)
  })
}
