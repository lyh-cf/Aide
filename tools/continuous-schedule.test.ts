import { delegationActivity } from '../apps/web/src/agreementStatus.js'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { expect, onTestFinished, test, vi } from 'vitest'
import { Delegation, FollowupTimer, SchedulePlan } from '@aide/contracts'
import { Agreement, DelegationList } from '../apps/web/src/Agreement.js'
import { AwayBrief } from '../apps/web/src/AwayBrief.js'
import { defaultSchedule, fromLocalInput, localInput, ScheduleFields } from '../apps/web/src/Schedule.js'

function timerView() {
  const client = new QueryClient()
  onTestFinished(() => client.clear())
  client.setQueryData(['delegations'], [])
  const timer = (title: string, overrides: Partial<FollowupTimer> = {}) => FollowupTimer.parse({
    id: crypto.randomUUID(), topic: 1, mode: 'remind', title, fireAt: Date.parse('2031-04-23T02:00:00Z'),
    timezone: 'Asia/Shanghai', status: 'pending', memoryDisabled: false, onTime: true, attempts: 0,
    retryAt: 0, resultTurnId: null, ...overrides,
  })
  function render(component: React.ReactElement, timers: FollowupTimer[]) {
    client.setQueryData(['timers'], timers)
    return renderToStaticMarkup(React.createElement(QueryClientProvider, { client }, component))
  }
  return { client, timer, render }
}

test('委托页无跟进时保留空态，仅有跟进时显示本地时刻和状态，只有未结束项可以取消', () => {
  const { render, timer } = timerView()
  const page = React.createElement(DelegationList, { locate: () => {} })
  const empty = render(page, [])
  expect(empty).not.toContain('提醒与跟进')
  expect(empty).toContain('还没有委托')
  for (const status of FollowupTimer.shape.status.options) {
    const live = ['pending', 'running', 'deferred', 'retry'].includes(status)
    const html = render(page, [timer('测试标题', { status, mode: live ? 'remind' : 'check' })])
    expect(html).not.toContain('还没有委托')
    for (const text of ['测试标题', '10:00', 'Asia/Shanghai', live ? '准时提醒' : '自动跟进'])
      expect(html).toContain(text)
    expect(html.includes('取消跟进')).toBe(live)
  }
})

test('主对话简报仅列出主话题非无痕的下次跟进，独立话题有查看入口但不展示内容', () => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) })
  onTestFinished(() => { vi.unstubAllGlobals() })
  const { render, timer, client } = timerView()
  client.setQueryData(['notifications'], { unread: 1, items: [{
    topic: 2, id: crypto.randomUUID(), title: '私有标题', body: '私有正文', action: crypto.randomUUID(), created: 1,
  }] })
  const timers = [
    timer('私有话题', { topic: 2 }), timer('私有跟进', { memoryDisabled: true }),
    timer('已取消', { status: 'cancelled' }), timer('主话题提醒', { fireAt: Date.parse('2031-04-24T02:00:00Z') }),
  ]
  const html = render(React.createElement(AwayBrief, delegationActivity([], timers)), timers)
  expect(html).toContain('下一次：主话题提醒')
  expect(html).toContain('>查看<')
  expect(html).not.toMatch(/私有|已取消/)
})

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

function expiredItem(runState: string, state: 'Active' | 'Paused' | 'Cancelled' = 'Active') {
  return Delegation.parse({
    id: crypto.randomUUID(), origin: crypto.randomUUID(), state, runState, revision: 1,
    terms: { goal: '示例', source: '', budget: 0, deliverable: '整理', acceptance: '列出来源', stop: '结束' },
    schedule: { kind: 'fixed_interval', everyMs: 600_000, nextRun: null, lastRun: 100, status: 'expired', missed: 0 },
    futureStopped: false, revisions: [],
  })
}

test('后台活动共用委托文案，运行中的私密跟进仅计数，简报只显示公开主话题标题', () => {
  vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) })
  onTestFinished(() => { vi.unstubAllGlobals() })
  const { render, timer } = timerView()
  const item = expiredItem('running')
  expect(delegationActivity([item]).label).toBe('1 项委托后台执行中')
  const timers = [timer('私有跟进', { status: 'running', memoryDisabled: true }),
    timer('私有话题', { status: 'running', topic: 2 }), timer('未运行')]
  expect(delegationActivity([item], timers).label).toBe('3 项后台执行中')
  const brief = () => render(React.createElement(AwayBrief, delegationActivity([], timers)), timers)
  expect(brief()).toContain('2 项后台执行中')
  expect(brief()).not.toMatch(/私有|未运行/)
  timers.push(timer('主话题进度', { status: 'running' }))
  expect(brief()).toContain('正在执行 · 主话题进度')
  expect(brief()).not.toMatch(/私有|未运行/)
})

function expiredControls(runState: string, state: 'Active' | 'Paused' | 'Cancelled' = 'Active') {
  const item = expiredItem(runState, state)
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
