import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { expect, test, vi } from 'vitest'
import { scriptedServer } from '../e2e/model-fixture.js'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openResources } from '../apps/server/src/modules/resources/index.js'
import { openResearch } from '../apps/server/src/modules/research/index.js'
import { compactContext } from '../apps/server/src/adapters/pi/context.js'

test('结构化上下文卸载旧工具输出，保留配对和进度，并能重新找回早期 SDK 证据', async () => {
  const mock = await scriptedServer((results) => {
    const path = ['a.ts', 'b.ts', 'c.ts', 'd.ts'][results.length]
    if (path) {
      const args: Record<string, string | number> = { path, line: 1 }
      return { name: 'read_source', args }
    }
    if (results.length === 4) {
      const args: Record<string, string | number> = { path: 'a.ts', query: 'EARLY_SDK_EVIDENCE' }
      return { name: 'search_source', args }
    }
    return undefined
  })
  mock.answer =
    '研究草稿：应用调用 SDK，SDK 负责执行；早期证据已重新找回。\n' +
    '[应用] b.ts:1 appCall 应用调用 SDK\n' +
    '[SDK] a.ts:1 runAgentLoop SDK 执行工具'
  vi.stubEnv('AIDE_MODEL_BASE', mock.base)
  vi.stubEnv('AIDE_CALL_MAX_USD', '0.20')
  vi.stubEnv('AIDE_CONTEXT_MAX_CHARS', '5000')
  vi.stubEnv('AIDE_CONTEXT_KEEP_MESSAGES', '4')
  const home = mkdtempSync(join(tmpdir(), 'aide-context-'))
  const db = openDatabase(home)
  const account = openAccount(home, db)
  const tasks = openDelegations(db)
  const origin = randomUUID()
  db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, '请研究源码，区分 SDK 与应用', Date.now())
  tasks.draft(origin, 'research', '请研究源码，区分 SDK 与应用', '')
  const draft = tasks.list()[0]!
  tasks.confirm(draft.id, { ...draft.terms, source: 'context@1', budget: 2 })
  await account.model.verify({ key: 'sample', model: 'test' }, () => true)
  const resources = openResources(db, home, account.model.info)
  const worker = openResearch(db, resources, account.model, tasks)
  const filler = 'x'.repeat(600)
  const files = {
    'a.ts': `runAgentLoop() // EARLY_SDK_EVIDENCE\n${Array(20).fill(filler).join('\n')}`,
    'b.ts': `export function appCall(){ return 'SDK' }\n${Array(20).fill(filler).join('\n')}`,
    'c.ts': `${Array(20).fill(filler).join('\n')}`,
    'd.ts': `${Array(20).fill(filler).join('\n')}`,
  }
  try {
    for (const [name, text] of Object.entries(files))
      await resources.grant({
        delegation: draft.id,
        scope: 'once',
        model: true,
        recipient: account.model.info(),
        file: { name, text },
      })
    worker.ready(
      draft.id,
      resources.list(draft.id).map((item) => item.id),
    )
    await worker.scan()
    const status = worker.status(draft.id)!
    expect(status).toMatchObject({
      state: 'succeeded',
      acceptance: { status: 'complete' },
    })
    const contextEvents = db
      .prepare(
        "SELECT payload FROM run_events WHERE run=? AND kind='context' ORDER BY seq",
      )
      .pluck()
      .all(status.id)
      .map((raw) => JSON.parse(String(raw)) as Record<string, unknown>)
    expect(contextEvents.length).toBeGreaterThanOrEqual(2)
    for (const event of contextEvents) {
      expect(Object.keys(event).sort()).toEqual(
        [
          'afterChars',
          'beforeChars',
          'keptMessages',
          'offloaded',
          'progressChars',
          'reason',
        ].sort(),
      )
      expect(JSON.stringify(event)).not.toContain('EARLY_SDK_EVIDENCE')
      expect(JSON.stringify(event)).not.toContain('xxxx')
      if (event.offloaded === 0) {
        expect(event.afterChars).toBe(event.beforeChars)
        expect(event.progressChars).toBe(0)
      } else {
        expect(event.afterChars as number).toBeLessThan(event.beforeChars as number)
      }
    }
    const firstPair = mock.requests.find((request) => request.includes('EARLY_SDK_EVIDENCE') && request.includes('appCall'))
    expect(firstPair).toBeDefined()
    expect(firstPair).not.toContain('结构化进度')
    const finalRequest = mock.requests.at(-1)!
    expect(finalRequest).toContain('结构化进度')
    expect(finalRequest).toContain('旧工具输出已卸载')
    expect(finalRequest).toContain('EARLY_SDK_EVIDENCE')
    expect(finalRequest).toContain('a.ts:1')
    expect(finalRequest.match(/EARLY_SDK_EVIDENCE/g)?.length ?? 0).toBeGreaterThanOrEqual(1)
    const body = JSON.parse(finalRequest) as {
      messages: {
        role: string
        tool_calls?: { id: string }[]
        tool_call_id?: string
      }[]
    }
    const calls = body.messages.flatMap(
      (message) => message.tool_calls?.map((call) => call.id) ?? [],
    )
    const results = body.messages
      .filter((message) => message.role === 'tool')
      .map((message) => message.tool_call_id!)
    expect(results).toHaveLength(5)
    expect(new Set(calls)).toEqual(new Set(results))
    const sourceEvents = db
      .prepare(
        "SELECT payload FROM run_events WHERE run=? AND kind='source' ORDER BY seq",
      )
      .pluck()
      .all(status.id)
      .map((raw) => JSON.parse(String(raw)) as { path: string })
    expect(sourceEvents.filter((item) => item.path === 'a.ts')).toHaveLength(2)
    const report = worker.report(draft.id)!
    expect(report.citations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ owner: 'SDK', path: 'a.ts', line: 1 }),
      ]),
    )
    expect(worker.evidenceLine(draft.id, report.id, 1)).toContain(
      'runAgentLoop',
    )
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
    mock.close()
    vi.unstubAllEnvs()
  }
})

function sourceResult(id: string, text: string) {
  return {
    role: 'toolResult' as const, toolCallId: id, toolName: 'read_source',
    content: [{ type: 'text' as const, text }], isError: false, timestamp: 1,
  }
}

test('计入进度后才判断是否达标，短结果保留，达到阈值后保留较新原文', () => {
  const progress = '已读 a.ts:1\n'.repeat(40)
  const messages = [
    { role: 'user' as const, content: '只读 A', timestamp: 0 },
    sourceResult('miss', '未找到符号'),
    ...['a', 'b', 'c', 'd', 'e'].map((id) => sourceResult(id, id.repeat(1000))),
  ]
  const original = JSON.stringify(messages)
  const result = compactContext(messages, progress, { maxChars: 4400, keepMessages: 2 })
  const actual = result.messages.reduce((sum, { content }) =>
    sum + (typeof content === 'string' ? content.length : JSON.stringify(content).length), 0)
  expect(actual).toBeLessThanOrEqual(4400)
  expect(result.stats).toMatchObject({ afterChars: actual, offloaded: 2, progressChars: progress.length })
  expect(result.messages[0]?.content).toContain(progress)
  expect(result.messages[1]).toEqual(messages[1])
  expect(result.messages.slice(4)).toEqual(messages.slice(4))
  expect(JSON.stringify(messages)).toBe(original)
})

test('旧结果省下的空间放不下进度时，保留原文且不计入卸载', () => {
  const messages = [
    { role: 'user' as const, content: '仅研究 A', timestamp: 0 },
    sourceResult('a', 'a'.repeat(200)),
    sourceResult('b', 'b'.repeat(500)),
    sourceResult('c', 'c'.repeat(500)),
  ]
  const result = compactContext(messages, '进度'.repeat(200), { maxChars: 900, keepMessages: 2 })
  expect(result.stats).toMatchObject({ offloaded: 0, progressChars: 0, afterChars: result.stats.beforeChars })
  expect(result.messages).toEqual(messages)
})

test('上下文压缩只替换旧工具正文并保留首条约束和调用配对', () => {
  const long = 'x'.repeat(3000)
  const messages = [
    { role: 'user', content: '约定：取消 B，保留 A；交付必须引用 SDK 原文', timestamp: 1 },
    { role: 'assistant', content: [], stopReason: 'toolUse', api: 'x', provider: 'x', model: 'x', usage: {}, timestamp: 2 },
    { role: 'toolResult', toolCallId: 'call-1', toolName: 'read_source', content: [{ type: 'text', text: long }], isError: false, timestamp: 3 },
    { role: 'assistant', content: [], stopReason: 'toolUse', api: 'x', provider: 'x', model: 'x', usage: {}, timestamp: 4 },
    { role: 'toolResult', toolCallId: 'call-2', toolName: 'read_source', content: [{ type: 'text', text: long }], isError: false, timestamp: 5 },
    { role: 'assistant', content: [], stopReason: 'toolUse', api: 'x', provider: 'x', model: 'x', usage: {}, timestamp: 6 },
    { role: 'toolResult', toolCallId: 'call-3', toolName: 'read_source', content: [{ type: 'text', text: long }], isError: false, timestamp: 7 },
  ] as any
  const compacted = compactContext(messages, '结构化进度：已读取 a.ts:1', {
    maxChars: 5000,
    keepMessages: 3,
  })
  expect(compacted.stats).toMatchObject({ reason: 'threshold', offloaded: 1 })
  expect(compacted.stats.afterChars).toBeLessThan(compacted.stats.beforeChars)
  expect(JSON.stringify(compacted.messages[0])).toContain('取消 B，保留 A')
  expect(JSON.stringify(compacted.messages[0])).toContain('结构化进度')
  expect(
    compacted.messages
      .map((item: any) => item.toolCallId)
      .filter(Boolean),
  ).toEqual(['call-1', 'call-2', 'call-3'])
  expect(JSON.stringify(compacted.messages)).toContain('read_source call-1')
  expect(JSON.stringify(compacted.messages)).toContain('call-3')
})

test('超过阈值时只卸载最早的工具正文直到回到阈值内，同一批并行读取的较新结果保留原文', () => {
  const long = 'x'.repeat(3000)
  const messages = [
    { role: 'user', content: '约定：研究 SDK 与应用', timestamp: 1 },
    { role: 'assistant', content: [], stopReason: 'toolUse', api: 'x', provider: 'x', model: 'x', usage: {}, timestamp: 2 },
    ...[1, 2, 3, 4, 5, 6].map((n) => ({
      role: 'toolResult',
      toolCallId: `call-${n}`,
      toolName: 'read_source',
      content: [{ type: 'text', text: long }],
      isError: false,
      timestamp: 2 + n,
    })),
  ] as any
  expect(compactContext(messages, '结构化进度').stats.reason).toBe('none')
  const compacted = compactContext(messages, '结构化进度', { maxChars: 10000, keepMessages: 2 })
  expect(compacted.stats).toMatchObject({ reason: 'threshold', offloaded: 3 })
  expect(compacted.stats.afterChars).toBeLessThanOrEqual(10000)
  expect(
    compacted.messages
      .filter((m: any) => m.role === 'toolResult' && JSON.stringify(m.content).includes('xxxx'))
      .map((m: any) => m.toolCallId),
  ).toEqual(['call-4', 'call-5', 'call-6'])
})
