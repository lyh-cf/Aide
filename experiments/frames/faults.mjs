import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { scheduleSamples } from '../schedule.mjs'
import { extract, frameBytes, outputLimit } from './decode.mjs'

function paused(child) {
  assert.ok(child.pid > 1 && child.exitCode === null && child.signalCode === null)
  const state = execFileSync('ps', ['-p', String(child.pid), '-o', 'state='], { encoding: 'utf8' })
  return state.trim().startsWith('T')
}

function retired({ child, home }) {
  assert.ok(child.exitCode !== null || child.signalCode !== null)
  assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' })
  assert.ok(!existsSync(home))
}

export async function trial(samples, home, mode, healthy) {
  const jobs = []
  const started = []
  const cancel = new AbortController()
  const peer = new AbortController()
  const pending = []
  let stoppedAt, clearedAt
  let emitted = 0
  let pausedAt = 0
  const read = scheduleSamples(samples, async (key, signal) => {
    const index = started.push(key) - 1
    if (index === 0) signal.addEventListener('abort', () => { stoppedAt = performance.now() }, { once: true })
    if (index === 2) retired(jobs[0])
    try {
      const sample = { ...samples.get(key), paced: index === 0 }
      return await extract(sample, home, signal, (job) => {
        jobs[index] = job
        if (index === 1) assert.ok(job.child.kill('SIGSTOP'))
        if (index === 0) job.child.stdout.on('data', (chunk) => {
          emitted += chunk.length
          if (!pausedAt && emitted >= frameBytes && job.child.kill('SIGSTOP')) pausedAt = emitted
        })
      })
    } finally {
      if (index === 0) clearedAt = performance.now()
    }
  })
  function submit(key, options) {
    const task = read(key, options).catch((error) => ({ error: error.name, message: error.message }))
    pending.push(task)
    return task
  }
  try {
    const target = submit('1080p', { signal: cancel.signal, timeoutMs: mode === 'timeout' ? 750 : 5000 })
    const other = submit('green.webm', { signal: peer.signal })
    const until = performance.now() + 500
    while (!pausedAt || !jobs[1] || !paused(jobs[0].child) || !paused(jobs[1].child)) {
      if (performance.now() >= until) throw Error('未能确认两个解码进程暂停')
      await delay(5)
    }
    const skipped = new AbortController()
    const skip = submit('short', { signal: skipped.signal })
    const next = submit('blue.mp4')
    const full = await submit('360p')
    assert.equal(full.message, '等待队列已满')
    skipped.abort()
    const cancelled = await skip
    assert.equal(cancelled.error, 'AbortError')
    const expired = await submit('360p', { timeoutMs: 25 })
    assert.equal(expired.error, 'TimeoutError')
    assert.equal(started.length, 2)
    if (mode === 'cancel') cancel.abort()
    const result = await target
    assert.equal(result.error, mode === 'cancel' ? 'AbortError' : 'TimeoutError')
    assert.equal(jobs[0].child.signalCode, 'SIGKILL')
    assert.ok(emitted >= frameBytes && emitted < outputLimit, `中止前收到 ${emitted} 字节`)
    const releaseMs = Number((clearedAt - stoppedAt).toFixed(3))
    assert.ok(releaseMs >= 0 && releaseMs <= 1000)
    const queued = await next
    assert.deepEqual(queued, healthy.get('blue.mp4'))
    assert.ok(paused(jobs[1].child))
    assert.ok(jobs[1].child.kill('SIGCONT'))
    assert.deepEqual(await other, healthy.get('green.webm'))
    assert.deepEqual(started, ['1080p', 'green.webm', 'blue.mp4'])
    for (const job of jobs) retired(job)
    return {
      mode, reason: result.error, releaseMs, emitted, started, exits: jobs.map(({ child }) => child.signalCode ?? child.exitCode),
      queuedCancel: cancelled.error, queuedTimeout: expired.error, overflow: full.message,
      deliveredWhilePeerPaused: true, retired: jobs.length,
    }
  } finally {
    cancel.abort()
    peer.abort()
    await Promise.allSettled(pending)
  }
}
