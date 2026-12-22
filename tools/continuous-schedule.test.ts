import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { expect, test } from 'vitest'
import { Delegation, SchedulePlan } from '@aide/contracts'
import { Agreement } from '../apps/web/src/Agreement.js'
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
  expect(plan.firstBehavior).toBe('notify')
  expect(SchedulePlan.parse({ kind: 'calendar', timeOfDay: '08:00' }).firstBehavior).toBe('notify')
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
    purpose: 'agent',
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

function expiredControls(runState: string, state: 'Active' | 'Paused' | 'Cancelled' = 'Active') {
  const item = Delegation.parse({
    id: crypto.randomUUID(), origin: crypto.randomUUID(), state, runState, revision: 1,
    terms: { goal: '示例', source: '', budget: 0, deliverable: '整理', acceptance: '列出来源', stop: '结束' },
    schedule: { kind: 'fixed_interval', everyMs: 600_000, nextRun: null, lastRun: 100, status: 'expired', missed: 0 },
    futureStopped: false, revisions: [],
  })
  const client = new QueryClient()
  try {
    return renderToStaticMarkup(React.createElement(QueryClientProvider, { client }, React.createElement(Agreement, { item })))
  } finally {
    client.clear()
  }
}

test.each(['queued', 'running', 'retry', 'retry_scheduled'])('到期但仍有 %s 尝试，保留暂停和结束控制', (runState) => {
  const html = expiredControls(runState)
  expect(html).toContain('>暂停</button>')
  expect(html).toContain('>结束委托</button>')
  expect(html).not.toContain('>已结束<')
})

test('暂停在途尝试后仍能恢复或结束，结算或取消后不再显示结束入口', () => {
  const paused = expiredControls('paused', 'Paused')
  expect(paused).toContain('>恢复</button>')
  expect(paused).toContain('>结束委托</button>')
  for (const html of [expiredControls('succeeded'), expiredControls('failed'), expiredControls('running', 'Cancelled')]) {
    expect(html).not.toContain('>结束委托</button>')
    expect(html).not.toContain('>暂停</button>')
  }
})
