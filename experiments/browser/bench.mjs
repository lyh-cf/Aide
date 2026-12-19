import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, expect } from '@playwright/test'
import { htmlToText } from '../../apps/server/dist/modules/chat/page.js'
import { headline, origin, pages } from './fixtures.mjs'
import { createReader } from './reader.mjs'

const home = mkdtempSync(join(tmpdir(), 'aide-render-'))
const report = { node: process.version, pages: [] }
let browser
try {
  browser = await chromium.launch({
    headless: true,
    chromiumSandbox: true,
    downloadsPath: home,
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: home },
  })
  const counts = []
  const read = createReader({
    async newContext(options) {
      const context = await browser.newContext(options)
      counts.push(browser.contexts().length)
      return context
    },
  })
  report.chromium = browser.version()
  for (const key of ['static', 'dynamic']) {
    const plain = htmlToText(pages.get(key)).text
    const result = await read(key)
    assert.equal(plain, key === 'static' ? headline : '')
    assert.deepEqual(result, { source: `${origin}/${key}`, text: headline, truncated: false, denied: [] })
    report.pages.push({ key, plain, rendered: result.text })
  }
  const exact = await read('exact')
  assert.equal(exact.text, '乙'.repeat(8000))
  assert.equal(exact.truncated, false)
  const long = await read('long')
  assert.equal(long.text, '甲'.repeat(7999))
  assert.equal(long.truncated, true)
  const blocked = await read('blocked')
  assert.equal(blocked.text, 'rejected,rejected')
  assert.deepEqual(blocked.denied.sort(), ['GET', 'POST'])
  const failures = {}
  async function checkFailure(key, promise, expected) {
    await assert.rejects(promise, (error) => {
      failures[key] = error.name === 'Error' ? error.message : error.name
      return failures[key] === expected
    })
  }
  await checkFailure('empty', read('empty'), '未取得可见正文')
  const beforeInvalid = counts.length
  await checkFailure('unknown', read('https://outside.invalid/'), '未登记的样本')
  assert.equal(counts.length, beforeInvalid)
  assert.equal(browser.contexts().length, 0)
  report.limits = {
    exactLength: exact.text.length, exactTruncated: exact.truncated,
    excerptLength: long.text.length, truncated: long.truncated, denied: blocked.denied,
    observedByPage: blocked.text,
  }

  async function waiting(count) {
    await expect.poll(async () => {
      const active = browser.contexts().map((ctx) => ctx.pages()[0]).filter(Boolean)
      const ready = await Promise.all(active.map((page) => page.locator('body[data-ready="yes"]').count()))
      return ready.filter(Boolean).length
    }, { timeout: 3000 }).toBe(count)
  }
  const first = new AbortController()
  const second = new AbortController()
  const a = checkFailure('runningA', read('waiting', { signal: first.signal, timeoutMs: 15000 }), 'AbortError')
  await waiting(1)
  const owner = browser.contexts()[0].pages()[0]
  assert.equal(await owner.evaluate(() => localStorage.getItem('sample')), '仅本任务')
  const sibling = await owner.context().newPage()
  await sibling.goto(`${origin}/waiting`)
  assert.equal(await owner.evaluate(() => document.body.dataset.previous), '独立存储')
  const shared = await sibling.evaluate(() => document.body.dataset.previous)
  assert.equal(shared, '仅本任务')
  const isolated = await read('storage')
  assert.equal(isolated.text, '独立存储')
  assert.equal(await owner.evaluate(() => localStorage.getItem('sample')), '仅本任务')
  report.storage = { shared, simultaneous: isolated.text, ownerStillOpen: !owner.isClosed() }

  const b = checkFailure('runningB', read('waiting', { signal: second.signal, timeoutMs: 15000 }), 'AbortError')
  await waiting(2)
  const opened = counts.length
  const queued = new AbortController()
  const skipped = checkFailure('queuedCancel', read('static', { signal: queued.signal }), 'AbortError')
  const next = read('dynamic')
  await checkFailure('overflow', read('static'), '等待队列已满')
  queued.abort()
  await skipped
  await checkFailure('queuedTimeout', read('static', { timeoutMs: 100 }), 'TimeoutError')
  const openedWhileWaiting = counts.length - opened
  assert.equal(openedWhileWaiting, 0)
  first.abort()
  await a
  assert.equal(owner.isClosed(), true)
  assert.equal(sibling.isClosed(), true)
  const resumed = await next
  assert.equal(resumed.text, headline)
  assert.equal(counts.length, opened + 1)
  await waiting(1)
  second.abort()
  await b
  assert.equal(browser.contexts().length, 0)
  const timeout = checkFailure('runningTimeout', read('waiting', { timeoutMs: 4000 }), 'TimeoutError')
  await waiting(1)
  await timeout
  assert.equal(browser.contexts().length, 0)
  const after = await read('storage')
  assert.equal(after.text, '独立存储')
  assert.equal(browser.contexts().length, 0)
  assert.equal(Math.max(...counts), 2)
  report.scheduling = {
    contextCountsAtOpen: counts, openedWhileWaiting, resumed: resumed.text,
    closedTogether: owner.isClosed() && sibling.isClosed(),
    remaining: browser.contexts().length, afterTimeout: after.text,
  }
  report.failures = failures
} finally {
  try {
    await browser?.close()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}
report.cleanup = { disconnected: !browser.isConnected(), removed: !existsSync(home) }
assert.deepEqual(report.cleanup, { disconnected: true, removed: true })
console.log(JSON.stringify(report, null, 2))
