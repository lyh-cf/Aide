import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { expect } from '@playwright/test'
import { existsSync } from 'node:fs'
import { createReader, scheduleReads } from './reader.mjs'
import { openBrowser, removeHome, supervisedRead } from './process.mjs'
import { headline } from './fixtures.mjs'

if (!['darwin', 'linux'].includes(process.platform)) throw Error('本实验需要 macOS 或 Linux')

function group(pid) {
  const rows = execFileSync('ps', ['-A', '-o', 'pid=,pgid=,rss=,state='], { encoding: 'utf8' })
  return rows.trim().split('\n').map((line) => line.trim().split(/\s+/))
    .filter(([, pgid]) => Number(pgid) === pid)
}

async function ready(browser) {
  await expect.poll(async () => {
    const page = browser.contexts()[0]?.pages()[0]
    return page && await page.locator('body[data-ready="yes"]').count()
  }, { timeout: 4000 }).toBe(1)
  return browser.contexts()[0].pages()[0]
}

async function freeze(server) {
  const child = server.process()
  assert.equal(child.exitCode, null)
  assert.equal(child.signalCode, null)
  const pid = child.pid
  assert.ok(pid > 1 && group(pid).some(([id]) => Number(id) === pid))
  process.kill(pid, 'SIGSTOP')
  await expect.poll(() => group(pid).some(([id, , , state]) => Number(id) === pid && state.startsWith('T'))).toBe(true)
}

async function baseline() {
  const { browser, server, home } = await openBrowser()
  const controller = new AbortController()
  const reading = createReader(browser)('waiting', { signal: controller.signal, timeoutMs: 15000 })
    .then(() => 'unexpected', (error) => error.name)
  try {
    await ready(browser)
    await freeze(server)
    controller.abort()
    return await Promise.race([reading, delay(500, 'pending')])
  } finally {
    await server.kill()
    await reading
    removeHome(home)
    await expect.poll(() => group(server.process().pid).length).toBe(0)
  }
}

function assertRetired({ server, home }) {
  const child = server.process()
  assert.ok(child.exitCode !== null || child.signalCode !== null)
  assert.equal(group(child.pid).length, 0)
  assert.equal(existsSync(home), false)
}

async function trial(mode) {
  const jobs = []
  const controller = new AbortController()
  const other = new AbortController()
  let stoppedAt
  let clearedAt
  let started = 0
  const read = scheduleReads(async (key, signal) => {
    const index = started++
    if (index === 0) signal.addEventListener('abort', () => { stoppedAt = performance.now() }, { once: true })
    if (index === 2) assertRetired(jobs[0])
    try {
      return await supervisedRead(key, signal, (job) => { jobs[index] = job })
    } finally {
      if (index === 0) clearedAt = performance.now()
    }
  })
  const pending = []
  const submit = (key, options) => {
    const result = read(key, options).catch((error) => ({ error: error.name, message: error.message }))
    pending.push(result)
    return result
  }
  try {
    await assert.rejects(read('unregistered'), /未登记的样本/)
    assert.equal(started, 0)
    const first = submit('waiting', { signal: controller.signal, timeoutMs: mode === 'timeout' ? 4000 : 15000 })
    const second = submit('delayed', { signal: other.signal, timeoutMs: 20000 })
    await expect.poll(() => Boolean(jobs[0] && jobs[1])).toBe(true)
    const [a, b] = jobs
    const [, healthy] = await Promise.all([ready(a.browser), ready(b.browser)])
    const groups = jobs.map((job) => group(job.server.process().pid))
    assert.ok(groups.every((rows) => rows.length > 0))
    const rssKiB = groups.map((rows) => rows.reduce((total, row) => total + Number(row[2]), 0))
    assert.ok(rssKiB.every((size) => Number.isFinite(size) && size > 0))
    const next = submit('dynamic', { timeoutMs: 12000 })
    assert.equal(started, 2)
    await freeze(a.server)
    const probe = () => healthy.evaluate(() => document.body.dataset.ready)
    assert.equal(await probe(), 'yes')
    assert.equal(stoppedAt, undefined)
    if (mode === 'cancel') controller.abort()
    const failed = await first
    assert.equal(failed.error, mode === 'cancel' ? 'AbortError' : 'TimeoutError')
    const releaseMs = Math.round(clearedAt - stoppedAt)
    assert.ok(releaseMs >= 0 && releaseMs < 3000)
    assert.equal(a.server.process().signalCode, 'SIGKILL')
    assertRetired(a)
    const queued = await next
    assert.equal(queued.text, headline)
    assert.equal(await probe(), 'yes')
    await healthy.evaluate(() => window.dispatchEvent(new Event('publish')))
    const peer = await second
    assert.equal(peer.text, '展览预约将在周五开放')
    assert.equal(started, 3)
    for (const job of jobs) assertRetired(job)
    const exits = jobs.map(({ server }) => server.process().signalCode ?? server.process().exitCode)
    assert.deepEqual(exits, ['SIGKILL', 0, 0])
    return {
      mode, reason: failed.error, releaseMs, rssKiB, exits,
      peer: peer.text, next: queued.text, chromium: b.browser.version(),
      remaining: jobs.map(({ server }) => group(server.process().pid).length),
      homesRemoved: jobs.every(({ home }) => !existsSync(home)),
    }
  } finally {
    controller.abort()
    other.abort()
    await Promise.allSettled(pending)
  }
}

async function deliverDuringFreeze() {
  const stop = new AbortController()
  let stalled
  const read = scheduleReads((key, signal) => supervisedRead(key, signal, (job) => {
    if (key === 'waiting') stalled = job
  }))
  const waiting = assert.rejects(read('waiting', { signal: stop.signal, timeoutMs: 15000 }), { name: 'AbortError' })
  try {
    await expect.poll(() => Boolean(stalled)).toBe(true)
    await ready(stalled.browser)
    await freeze(stalled.server)
    const peer = await read('dynamic')
    assert.equal(peer.text, headline)
    const pid = stalled.server.process().pid
    const paused = group(pid).some(([id, , , state]) => Number(id) === pid && state.startsWith('T'))
    assert.ok(paused)
    return { text: peer.text, paused }
  } finally {
    stop.abort()
    await waiting
    assertRetired(stalled)
  }
}

const control = await baseline()
assert.equal(control, 'pending')
const trials = []
for (let i = 0; i < 5; i++) {
  for (const mode of (i % 2 ? ['timeout', 'cancel'] : ['cancel', 'timeout'])) {
    trials.push(await trial(mode))
  }
}
const duringFreeze = await deliverDuringFreeze()
console.log(JSON.stringify({ node: process.version, platform: process.platform, control, trials, duringFreeze }, null, 2))
