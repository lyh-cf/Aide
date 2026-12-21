import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test } from 'vitest'
import { SchedulePlan } from '@aide/contracts'
import { defaultSchedule, fromLocalInput, localInput, ScheduleFields } from '../apps/web/src/Schedule.js'

test('计划日期输入按所选 IANA 时区双向换算并拒绝非法时区', () => {
  const newYorkWinter = Date.parse('2026-12-20T14:00:00Z')
  expect(fromLocalInput('2026-12-20T09:00', 'America/New_York')).toBe(
    newYorkWinter,
  )
  expect(localInput(newYorkWinter, 'America/New_York')).toBe(
    '2026-12-20T09:00',
  )
  expect(fromLocalInput('2026-12-20T09:00', 'Asia/Shanghai')).toBe(
    Date.parse('2026-12-20T01:00:00Z'),
  )
  expect(fromLocalInput('2026-07-01T09:00', 'America/New_York')).toBe(
    Date.parse('2026-07-01T13:00:00Z'),
  )
  expect(localInput(newYorkWinter, 'Invalid/Zone')).toBe('')
  expect(fromLocalInput('2026-12-20T09:00', 'Invalid/Zone')).toBeNull()
  expect(fromLocalInput('', 'America/New_York')).toBeNull()
})

test('计划表单默认归属后台委托，不暴露已退役的运行用途枚举', () => {
  const plan = defaultSchedule()
  expect(plan.purpose).toBe('agent')
  const html = renderToStaticMarkup(
    React.createElement(ScheduleFields, {
      value: plan,
      onChange: () => undefined,
    }),
  )
  expect(html).not.toContain('运行用途')
  expect(html).not.toContain('value="research"')
  expect(html).not.toContain('value="observe"')
  expect(html).not.toContain('value="jobs"')
  expect(html).not.toContain('value="track"')
})


test('计划契约拒绝非法 IANA 时区', () => {
  const base = {
    purpose: 'observe',
    kind: 'at',
    timezone: 'America/New_York',
    at: Date.parse('2026-12-20T14:00:00Z'),
    everyMs: null,
    timeOfDay: null,
    weekdays: null,
    expiresAt: null,
    firstBehavior: 'baseline',
  } as const
  expect(SchedulePlan.safeParse(base).success).toBe(true)
  for (const timezone of ['Invalid/Zone', '']) {
    expect(SchedulePlan.safeParse({ ...base, timezone }).success, timezone).toBe(false)
    expect(
      SchedulePlan.safeParse({
        ...base,
        kind: 'fixed_interval',
        at: null,
        everyMs: 60_000,
        timezone,
      }).success,
      timezone,
    ).toBe(false)
  }
})
