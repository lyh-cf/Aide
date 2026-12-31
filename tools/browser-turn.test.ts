import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openBrowser } from '../apps/server/src/modules/browser/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { responseBudget } from '../apps/server/src/modules/chat/response-budget.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'

test('人工接管只暂停实际等待时间，交还后使用剩余预算，等待中仍能停止', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  onTestFinished(() => { vi.useRealTimers() })
  const limits = { hardMs: 100, softMs: 70, maxTurns: 3 }
  const stop = new AbortController()
  const active = responseBudget(stop.signal, limits)
  vi.advanceTimersByTime(40)
  active.onWaiting(true)
  vi.advanceTimersByTime(500)
  expect(active.signal.aborted).toBe(false)
  active.onWaiting(false)
  expect(active.limits.softMs).toBe(570)
  vi.advanceTimersByTime(59)
  expect(active.signal.aborted).toBe(false)
  vi.advanceTimersByTime(1)
  expect(active.signal.reason.name).toBe('TimeoutError')
  active.dispose()

  const waiting = responseBudget(stop.signal, limits)
  waiting.onWaiting(true)
  stop.abort()
  expect(waiting.signal.aborted).toBe(true)
  waiting.dispose()
})

function fixture(actions: Record<string, string>[]) {
  const home = mkdtempSync(join(tmpdir(), 'aide-browser-turn-'))
  const db = openDatabase(home)
  const browser = openBrowser({ db, home })
  onTestFinished(async () => {
    vi.unstubAllGlobals()
    await browser.shutdown()
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: 'https://model.invalid/v1', model: 'fixture', key: 'test' }))
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const { messages } = JSON.parse(String(init.body)) as { messages: { role: string; content: string }[] }
    const results = messages.slice(messages.findLastIndex((m) => m.role === 'user') + 1).filter((m) => m.role === 'tool')
    const next = actions[results.length]
    const delta = next
      ? { tool_calls: [{ index: 0, id: 'call_' + results.length, type: 'function', function: { name: 'browser', arguments: JSON.stringify(next) } }] }
      : { content: results.map((m) => m.content).join('\n') }
    const choices = [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: next ? 'tool_calls' : 'stop' }]
    return new Response('data: ' + JSON.stringify({ choices }) + '\n\ndata: [DONE]\n\n', {
      headers: { 'Content-Type': 'text/event-stream' },
    })
  })
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db), undefined, undefined, {
    home,
    browser,
    permissions: {
      evaluateClassifier: async () => ({
        verdict: 'allow', stage: 1, reason: 'test', stage1Flagged: false, stage1Ms: 0, stage2Ms: 0,
      }),
    },
  })
  return { chat, browser }
}

test('浏览器操作在活动和轨迹中都使用具体动作标签', async () => {
  const { chat, browser } = fixture([
    { action: 'wait' }, { action: 'extract' }, { action: 'press', key: 'Enter' },
    { action: 'select', ref: 'e1', value: 'b' },
  ])
  vi.spyOn(browser, 'executeAction').mockResolvedValue({ text: '页面摘要' })
  const { turn } = await chat.askAndWait({ id: randomUUID(), question: '查看网页' })
  expect(turn?.activity.map(a => a.label)).toEqual([
    '受控浏览器等待', '受控浏览器提取正文', '受控浏览器按键：Enter', '受控浏览器选择',
  ])
  expect(turn?.progress.flatMap(step => step.toolCalls)).toEqual(turn?.activity)
})

test('同轮工具挂起时立即可见接管卡片，交还后卡片状态随本轮回答更新', async () => {
  const { chat, browser } = fixture([{ action: 'request_human_takeover', reason: '需验证' }])
  const id = randomUUID()
  let release!: () => void
  const ready = new Promise<void>((resolve) => { release = resolve })
  vi.spyOn(browser, 'executeAction').mockImplementation(async ({ onActivity, onWaiting }) => {
    const tab = {
      sessionId: 'tab', url: 'https://fixture.invalid', title: '搜索', domain: 'fixture.invalid',
      siteLabel: '示例站', actionLabel: '请求接管',
    }
    onActivity?.({ ...tab, controlState: 'NEEDS_HUMAN', gateKind: 'verification_required', gateReason: '需验证' })
    onWaiting?.(true)
    await ready
    onWaiting?.(false)
    onActivity?.({ ...tab, controlState: 'AGENT_CONTROL', gateKind: 'none', gateReason: null })
    return { text: '新快照' }
  })
  const pending = chat.askAndWait({ id, question: '请查找资料' })
  try {
    await expect.poll(() => chat.get(id)?.activity).toMatchObject([
      { status: 'running', browser: { sessionId: 'tab', controlState: 'NEEDS_HUMAN' } },
    ])
  } finally {
    release()
  }
  const { turn } = await pending
  expect(turn?.answer).toContain('新快照')
  expect(turn?.tainted).toBe(true)
  expect(turn?.activity).toMatchObject([{ status: 'done', browser: { sessionId: 'tab', controlState: 'AGENT_CONTROL' } }])
})

test('飞书同一轮不重复访问需要验证的域名，下一轮允许再次检查', async () => {
  const url = 'https://gated.invalid/search'
  const { chat, browser } = fixture([
    { action: 'open', url }, { action: 'open', url: 'https://GATED.invalid/news' }, { action: 'snapshot' },
  ])
  const site = browser.addCustomSite({ domainOrUrl: url })
  const execute = vi.spyOn(browser, 'executeAction').mockResolvedValue({
    text: '待验证', gated: { site, mode: 'remote_fallback', kind: 'verification_required' },
  })
  for (let count = 1; count <= 2; count++) {
    const { turn } = await chat.askAndWait({ id: randomUUID(), question: '请查看资料' }, { sourceChannel: 'feishu' })
    expect(execute).toHaveBeenCalledTimes(count)
    expect(execute.mock.calls.at(-1)?.[0]).toMatchObject({ unattended: true, onWaiting: undefined })
    expect(turn?.answer?.match(/web_search/g)).toHaveLength(2)
  }
})
