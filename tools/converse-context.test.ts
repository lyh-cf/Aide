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

test('未超出预算时上下文保持原样', () => {
  const messages = [result('a', 1000), result('b', 2000)]
  expect(clearOldToolResults(messages as any, 48000)).toEqual(messages)
})
