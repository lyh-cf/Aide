import { test, expect } from 'vitest'
import { RUN_MS, run } from './run.js'
for (const mode of ['hooks', 'durable']) {
  test(mode + ' 丢失只读回执时重新执行，记录额外读取', () => {
    const trace = run(mode, 'read')
    expect(trace.finished).toEqual(['B', 'B', 'A'])
    expect(trace.requests).toEqual([[], ['id-A:A', 'id-B:B']])
  }, RUN_MS)
}

for (const mode of ['hooks', 'durable']) {
  test(mode + ' 回执丢失时携带相同的幂等键再次提交，工具端只有一次效果', () => {
    const trace = run(mode, 'keyed')
    expect(trace.finished).toEqual(['B', 'B', 'A'])
    expect(trace.events.filter((e) => e.type === 'effect')).toHaveLength(1)
    expect(trace.requests).toEqual([[], ['id-A:A', 'id-B:B']])
  }, RUN_MS)
}

for (const mode of ['hooks', 'durable']) {
  test(mode + ' 未知效果需要核实，重启不能自动再执行或宣称完成', () => {
    const trace = run(mode, 'unknown')
    expect(trace.finished).toEqual(['B'])
    expect(trace.events.at(-1)).toEqual({ type: 'verify', value: 'id-B' })
    expect(trace.requests).toEqual([[]])
  }, RUN_MS)
}
