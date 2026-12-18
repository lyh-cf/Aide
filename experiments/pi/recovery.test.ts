import { expect, test } from 'vitest'
import { RUN_MS, run } from './run.js'

test('Core 并行读取先完成 B，下一次模型输入仍按调用 A、B 配对', async () => {
  const trace = await run('hooks', 'none')
  expect(trace.finished).toEqual(['B', 'A'])
  expect(trace.requests).toEqual([[], ['id-A:A', 'id-B:B']])
}, RUN_MS)

test('B 回执落盘时进程被杀，重开后只补读 A，完整响应不再推理', () => {
  const trace = run('hooks', 'receipt')
  expect(
    trace.events.filter((e) => e.type === 'start').map((e) => e.value),
  ).toEqual(['A', 'B', 'A'])
  expect(trace.finished).toEqual(['B', 'A'])
  expect(trace.requests).toEqual([[], ['id-A:A', 'id-B:B']])
}, RUN_MS)

test('流式响应在首个增量中断后，重开仅带原始用户消息重试', () => {
  const trace = run('hooks', 'stream')
  expect(
    trace.events
      .filter((e) => e.type === 'input')
      .map((e) => e.value.filter((role: string) => role !== 'system')),
  ).toEqual([
    ['user'],
    ['user'],
    ['user', 'assistant', 'toolResult', 'toolResult'],
  ])
  expect(trace.finished).toEqual(['B', 'A'])
}, RUN_MS)

test('已落盘的模型决策在重启后直接交给工具', () => {
  const result = run('hooks', 'decision')
  expect(result.requests).toEqual([[], ['id-A:A', 'id-B:B']])
  expect(result.finished).toEqual(['B', 'A'])
}, RUN_MS)

test('只保存完整 Turn 的对照组在 B 结束时没有回执，需要重做推理和 B', () => {
  const result = run('turn', 'receipt')
  expect(result.requests).toEqual([[], [], ['id-A:A', 'id-B:B']])
  expect(result.finished).toEqual(['B', 'B', 'A'])
}, RUN_MS)

test('Durable 用自身 SQLite 会话恢复已提交 B 的任务', () => {
  const result = run('durable', 'receipt')
  expect(result.events.some((e) => e.type === 'durable-open')).toBe(true)
  expect(result.requests).toEqual([[], ['id-A:A', 'id-B:B']])
  expect(result.finished).toEqual(['B', 'A'])
}, RUN_MS)

test('Durable 在流中断后重试，不把中断的片段送入下一次请求', () => {
  const trace = run('durable', 'stream')
  expect(trace.requests).toEqual([[], [], ['id-A:A', 'id-B:B']])
  expect(trace.events.filter((e) => e.type === 'input')[1].value).not.toContain(
    'assistant',
  )
}, RUN_MS)

test('Durable 持久化意图后重启无需重复推理', () => {
  const result = run('durable', 'decision')
  expect(result.requests).toEqual([[], ['id-A:A', 'id-B:B']])
  expect(result.finished).toEqual(['B', 'A'])
}, RUN_MS)

test('逐轮控制在调用工具前可以暂停，重启后从完整模型决策继续', () => {
  const result = run('manual', 'decision')
  expect(result.events.map((e) => e.type)).toContain('manual-turn')
  expect(result.requests).toEqual([[], ['id-A:A', 'id-B:B']])
  expect(result.finished).toEqual(['B', 'A'])
}, RUN_MS)

test('无故障及三种故障的四条路径都到达完整答复，记录重开的输入和已提交写入', () => {
  for (const mode of ['turn', 'hooks', 'manual', 'durable']) {
    for (const fault of ['none', 'stream', 'decision', 'receipt']) {
      const result = run(mode, fault)
      expect(
        result.events.filter((e) => e.type === 'answer').map((e) => e.value),
        mode + '/' + fault,
      ).toEqual(['done'])
      expect(result.requests.at(-1)).toEqual(['id-A:A', 'id-B:B'])
      expect(result.finished).toEqual(
        mode === 'turn' && fault === 'receipt' ? ['B', 'B', 'A'] : ['B', 'A'],
      )
      expect(result.requests).toHaveLength(
        fault === 'stream' || (mode === 'turn' && fault !== 'none') ? 3 : 2,
      )
    }
  }
}, 30000)
