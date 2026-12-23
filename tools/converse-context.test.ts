import { test, expect, vi, onTestFinished } from 'vitest'
import { clearOldToolResults, converseResult, type ConverseTask } from '../apps/server/src/adapters/pi/converse.js'

function scriptedConversation(steps: Array<400 | { name: string; args: object } | string>) {
  const requests: { messages: { role: string; content: unknown }[]; tool_choice?: string }[] = []
  const activity: string[] = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const step = steps[requests.length]!
    requests.push(JSON.parse(String(init.body)))
    if (step === 400) return Response.json({ error: { message: 'Model does not support image input' } }, { status: 400 })
    const delta = typeof step === 'string' ? { content: step } : { tool_calls: [{
      id: 'same_id', index: 0, type: 'function', function: { name: step.name, arguments: JSON.stringify(step.args) },
    }] }
    const choices = [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: 'content' in delta ? 'stop' : 'tool_calls' }]
    return new Response('data: ' + JSON.stringify({ choices }) + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    })
  })
  onTestFinished(() => { vi.unstubAllGlobals() })
  const task: ConverseTask = {
    system: '保持相同前缀', history: [], prompt: '核实后交付', signal: new AbortController().signal,
    config: { base: 'https://model.invalid/v1', key: 'test', model: 'sample' },
    tools: ['search', 'create_artifact'].map(name => ({
      name, label: name, description: name,
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      execute: async () => '成功',
    })),
    onTool: event => activity.push(event.tool + '/' + event.status),
  }
  return { task, requests, activity }
}

test('图片被拒后 OCR 重试不占逻辑轮次，满额交付后仍执行禁用工具的最终回答', async () => {
  const { task, requests, activity } = scriptedConversation([
    400, { name: 'search', args: { text: '检索' } }, { name: 'create_artifact', args: { text: '交付' } }, '最终结论',
  ])
  const drafts: unknown[] = []
  const result = await converseResult({
    ...task, jpeg: 'AA==', downgradeImagePart: async () => '已识别', limits: { maxTurns: 1, softMs: 60_000 },
    onDraft: draft => { if (draft?.text) drafts.push(draft) },
  })
  expect(JSON.stringify(requests[1])).toContain('已识别')
  expect(activity).toEqual(['search/running', 'search/done', 'create_artifact/running', 'create_artifact/done'])
  expect(result).toEqual({ text: '最终结论', stopReason: 'stop' })
  expect(requests.map(r => r.tool_choice)).toEqual([undefined, undefined, undefined, 'none'])
  expect(drafts.at(-1)).toMatchObject({ text: '最终结论', phase: 'final' })
})

test('下一轮复用工具编号但参数无效时不发布虚假结束事件', async () => {
  const { task, activity, requests } = scriptedConversation([
    { name: 'search', args: { text: '检索' } }, { name: 'search', args: {} }, '完成',
  ])
  expect((await converseResult(task)).text).toBe('完成')
  expect(requests).toHaveLength(3)
  expect(activity).toEqual(['search/running', 'search/done'])
})

test.each(['update_artifact', 'remember'])('软超时保留一次合规写入 %s，忽略强行追加的最终工具调用', async winner => {
  const choices: unknown[] = []
  const events: string[] = []
  const executed: string[] = []
  const prepareMemory = vi.fn(async () => true)
  const rounds = [['search'], ['search', 'remember', 'create_artifact', 'update_artifact'], ['search', 'remember']]
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const input = JSON.parse(String(init.body))
    const calls = rounds[choices.length]!
    choices.push(input.tool_choice)
    const delta = { role: 'assistant', content: '过渡语', tool_calls: calls.map((name, index) => ({
      id: 'call_' + index, index, type: 'function', function: { name, arguments: '{}' },
    })) }
    const payload = { choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] }
    return new Response('data: ' + JSON.stringify(payload) + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    })
  })
  onTestFinished(() => { vi.unstubAllGlobals() })
  const task: ConverseTask = {
    system: '测试', history: [], prompt: '核实后交付', signal: new AbortController().signal,
    config: { base: 'https://model.invalid/v1', key: 'test', model: 'sample' },
    limits: { softMs: 0, maxTurns: 20 },
    tools: rounds[1]!.map(name => ({
      name, label: name, description: name, parameters: { type: 'object', properties: {} },
      acceptsDelivery: name === 'remember' ? prepareMemory : async () => name !== 'create_artifact',
      execute: async () => { executed.push(name); return '成功' },
    })),
    authorizeToolCall: info => info.toolName === 'update_artifact' && winner === 'remember'
      ? { block: true, reason: '拒绝更新' } : undefined,
    onTool: event => events.push(event.tool + '/' + event.status),
  }
  const result = await converseResult(task)
  expect(choices).toEqual([undefined, undefined, 'none'])
  expect(executed).toEqual(['search', winner])
  expect(prepareMemory).toHaveBeenCalledTimes(winner === 'remember' ? 1 : 0)
  expect(events).toEqual(['search/running', 'search/done', winner + '/running', winner + '/done'])
  expect(result).toEqual({ text: '', stopReason: 'toolUse' })
})

const result = (id: string, chars: number) => ({
  role: 'toolResult' as const,
  toolCallId: id,
  toolName: 'fetch_page',
  content: [{ type: 'text' as const, text: 'x'.repeat(chars) }],
  isError: false,
  timestamp: 0,
})

test('工具结果超出预算时，从最早的开始替换为占位说明，保留最近的结果与调用配对', () => {
  const messages = [
    { role: 'user' as const, content: '研究', timestamp: 0 },
    result('a', 30000),
    result('b', 30000),
    result('c', 10000),
  ]
  const trimmed = clearOldToolResults(messages as any, 48000)
  const texts = trimmed.map((m: any) => (m.role === 'toolResult' ? m.content[0].text : m.content))
  expect(texts[0]).toBe('研究')
  expect(texts[1]).toContain('已移出上下文')
  expect(texts[1]).toContain('原 30000 字')
  expect(texts[2]).toHaveLength(30000)
  expect(texts[3]).toHaveLength(10000)
  expect(trimmed.map((m: any) => m.toolCallId ?? null)).toEqual([null, 'a', 'b', 'c'])
  expect((messages[1] as any).content[0].text).toHaveLength(30000)
})

test('占位说明也占预算，保留短结果和最新证据，不把写操作提示为重做', () => {
  const original = [result('a', 1), { ...result('b', 40000), toolName: 'remember' }, result('c', 48000)]
  const trimmed = clearOldToolResults(original)
  const texts = trimmed.map((m) => m.role === 'toolResult' && m.content[0]?.type === 'text' ? m.content[0].text : '')
  expect(texts.join('').length).toBeLessThanOrEqual(48000)
  expect(texts[0]).toBe('x')
  expect(texts[1]).toContain('已移出上下文')
  expect(texts[1]).not.toContain('重新调用')
  expect(texts[2]?.startsWith('x'.repeat(47800))).toBe(true)
  expect(texts[2]).toContain('尾部已省略')
  expect(original[2]!.content[0]!.text.length).toBe(48000)
})

test('单项超限保留可用前缀和省略说明，表情字符不被截成半个代理对', () => {
  for (const prefix of ['', '甲']) {
    const message = result('a', 0)
    message.content[0]!.text = prefix + '🌊'.repeat(30000)
    const [trimmed] = clearOldToolResults([message])
    const text = trimmed?.role === 'toolResult' && trimmed.content[0]?.type === 'text' ? trimmed.content[0].text : ''
    expect(text.length).toBeLessThanOrEqual(48000)
    expect(text.length).toBeGreaterThan(47900)
    expect(text).toContain('尾部已省略')
    expect(text).not.toMatch(/[\uD800-\uDFFF]/u)
  }
})

test('长结果后接短确认，不因短确认挤掉整份证据', () => {
  const trimmed = clearOldToolResults([result('a', 48000), result('b', 8)])
  const texts = trimmed.map((m) => m.role === 'toolResult' && m.content[0]?.type === 'text' ? m.content[0].text : '')
  expect(texts[0]?.length).toBeGreaterThan(47900)
  expect(texts[0]).toContain('尾部已省略')
  expect(texts[1]).toBe('xxxxxxxx')
  expect(texts.join('').length).toBeLessThanOrEqual(48000)
})

test('工具结果最小占位也装不下时不发送破损的工具配对', () => {
  expect(() => clearOldToolResults([result('a', 200), result('b', 200)], 10)).toThrow('工具结果过多')
})

test('未超出预算时上下文保持原样', () => {
  const messages = [result('a', 1000), result('b', 2000)]
  expect(clearOldToolResults(messages as any, 48000)).toEqual(messages)
})
