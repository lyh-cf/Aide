import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { localEngine } from './engine.mjs'
import { recover } from './recovery.mjs'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'aide-expiry-')))
const source = new URL('../attachments/blue.mp4', import.meta.url)
const hash = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')
const digest = hash(source)
const report = { runId: randomUUID(), node: process.version, host: `${process.platform}/${process.arch}`, trials: [] }

function sample(mode = 'hold') {
  const owner = randomUUID()
  const home = join(root, owner)
  mkdirSync(join(home, mode), { recursive: true })
  const input = join(home, mode, 'input')
  copyFileSync(source, input)
  const engine = localEngine(home, owner)
  return { home, input, engine }
}

async function crash(home, action) {
  const child = fork(new URL('./supervisor.mjs', import.meta.url), [home, action], {
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: root }, execArgv: [],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'], timeout: 20000, killSignal: 'SIGKILL',
  })
  const closed = once(child, 'close')
  try {
    const [message] = await Promise.race([once(child, 'message'), closed])
    assert.equal(message?.stage, action)
    if (action !== 'unstarted' && action !== 'running') {
      assert.equal(message.digest, digest)
      assert.equal(message.stopped, action === 'stalled')
    }
    assert.ok(child.kill('SIGKILL'))
    const [code, signal] = await closed
    assert.equal(code, null)
    assert.equal(signal, 'SIGKILL')
    return { signal, stopped: message.stopped }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
  }
}

async function lifecycle(engine, id, expectedCode) {
  const until = performance.now() + 5000
  while (engine.owned().includes(id)) {
    assert.ok(performance.now() < until, '容器没有自行移除')
    await delay(100)
  }
  const events = engine.events(id)
  assert.deepEqual(events.map((e) => e.action), ['start', 'die', 'destroy'])
  const [start, die, destroy] = events
  assert.equal(die.code, String(expectedCode))
  const runMs = die.atMs - start.atMs
  const removedMs = destroy.atMs - start.atMs
  assert.ok(removedMs >= runMs && runMs >= 0 && removedMs <= 5000)
  if (expectedCode === 124) assert.ok(runMs >= 1950)
  return { events, runMs, removedMs }
}

async function trial(action) {
  const { home, input, engine } = sample()
  try {
    const failure = await crash(home, action)
    const id = readFileSync(join(home, 'container.id'), 'utf8')
    const before = engine.state(id)
    assert.equal(before, action === 'unstarted' ? 'created 0' : 'running 0')
    const automatic = action === 'bounded' || action === 'stalled'
    const timing = automatic ? await lifecycle(engine, id, 124) : null
    if (!automatic) await delay(3000)
    const remaining = engine.owned()
    assert.deepEqual(remaining, automatic ? [] : [id])
    const observed = remaining.length ? engine.state(id) : 'removed'
    if (!automatic) assert.equal(observed, action === 'timer' ? 'exited 124' : before)
    const first = recover(home)
    const repeat = recover(home)
    assert.deepEqual(first, { status: 'retired', removed: remaining.length, previouslyRetired: false })
    assert.deepEqual(repeat, { status: 'retired', removed: 0, previouslyRetired: true })
    assert.equal(hash(input), digest)
    return { action, ...failure, before, observed, timing, remaining: remaining.length, first, repeat }
  } finally {
    for (const id of engine.owned()) engine.remove(id)
  }
}

async function normal() {
  const { input, engine } = sample('check')
  try {
    const id = engine.create('check', 'bounded')
    const result = JSON.parse(engine.check(id))
    assert.equal(result.digest, digest)
    assert.equal(hash(input), digest)
    return { digest: result.digest, ...await lifecycle(engine, id, 0) }
  } finally {
    for (const id of engine.owned()) engine.remove(id)
  }
}

try {
  report.controls = [await trial('running'), await trial('auto'), await trial('timer'), await trial('unstarted')]
  report.normal = await normal()
  for (let i = 0; i < 3; i++) {
    const { engine } = sample()
    report.engine = { version: engine.version, platform: engine.platform, image: engine.image }
    try {
      const peer = engine.create('hold')
      engine.start(peer)
      assert.equal(engine.readResult(peer), digest)
      const pair = [await trial('bounded'), await trial('stalled')]
      assert.equal(engine.state(peer), 'running 0')
      const after = engine.readResult(peer)
      assert.equal(after, digest)
      report.trials.push({ pair, after })
    } finally {
      for (const id of engine.owned()) engine.remove(id)
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true })
  assert.ok(!existsSync(root))
}
console.log(JSON.stringify({ ...report, cleaned: true }, null, 2))
