import { expect, test } from 'vitest'
import { formatClock } from '../apps/web/src/time.js'

test('对话里每轮旁边的时间是 24 小时制，不随浏览器语言变成 10:16 PM', () => {
  const at = Date.parse('2026-12-18T22:16:28+08:00')
  expect(formatClock(at, 'Asia/Shanghai')).toBe('22:16')
  expect(formatClock(Date.parse('2026-12-18T09:05:00+08:00'), 'Asia/Shanghai')).toBe('09:05')
  // 浏览器是英文环境时，原先按浏览器语言显示的写法会得到 10:16 PM
  expect(new Date(at).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Shanghai' })).toBe('10:16 PM')
  expect(formatClock(Date.parse('2026-12-18T00:30:00+08:00'), 'Asia/Shanghai')).toBe('00:30')
})
