import { test, expect } from 'vitest'
import { describeCadence } from '@aide/contracts'

test('执行规律用中文写清：每天、每周几、每隔多久、只执行一次', () => {
  expect(describeCadence({ kind: 'calendar', timeOfDay: '08:00', weekdays: null })).toBe('每天 08:00')
  expect(describeCadence({ kind: 'calendar', timeOfDay: '17:00', weekdays: [5] })).toBe('每周五 17:00')
  expect(describeCadence({ kind: 'calendar', timeOfDay: '09:30', weekdays: [1, 3, 5] })).toBe('每周一、三、五 09:30')
  expect(describeCadence({ kind: 'calendar', timeOfDay: '07:00', weekdays: [0, 6] })).toBe('每周六、日 07:00')
  expect(describeCadence({ kind: 'fixed_interval', everyMs: 30 * 60000 })).toBe('每隔 30 分钟')
  expect(describeCadence({ kind: 'fixed_interval', everyMs: 6 * 3600000 })).toBe('每隔 6 小时')
  expect(describeCadence({ kind: 'after_completion', everyMs: 24 * 3600000 })).toBe('每次完成后隔 1 天')
  expect(describeCadence({ kind: 'once' })).toBe('执行一次')
  expect(describeCadence({ kind: 'at', at: 1 })).toBe('执行一次')
})
