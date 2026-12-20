import { test, expect } from 'vitest'
import { clearOldToolResults } from '../apps/server/src/adapters/pi/converse.js'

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
