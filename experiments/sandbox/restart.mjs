import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createRequire } from 'node:module'
import { localEngine } from './engine.mjs'
import { recover } from './recovery.mjs'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'aide-restart-')))
const source = new URL('../attachments/blue.mp4', import.meta.url)
const digest = createHash('sha256').update(readFileSync(source)).digest('hex')
const engines = []
const children = new Set()

function sample(base = root) {
  const home = join(base, randomUUID())
  mkdirSync(join(home, 'hold'), { recursive: true })
  copyFileSync(source, join(home, 'hold', 'input'))
  const engine = localEngine(home, basename(home))
  engines.push(engine)
  return { home, engine }
}

function worker(home, action) {
  const child = fork(new URL('./supervisor.mjs', import.meta.url), [home, action], {
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: root }, execArgv: [],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'], timeout: 30000, killSignal: 'SIGKILL',
  })
  children.add(child)
  const closed = once(child, 'close').then((status) => { children.delete(child); return status })
  const message = once(child, 'message').then(([data]) => data)
  const reply = Promise.race([message, closed.then(() => null)])
  return { child, closed, reply }
}

async function run(home, action = 'recover') {
  const task = worker(home, action)
  const result = await task.reply
  assert.deepEqual(await task.closed, [0, null])
  assert.ok(result)
  return result
}

async function crash(task, stage) {
  assert.deepEqual(await task.reply, { stage })
  assert.ok(task.child.kill('SIGKILL'))
  assert.deepEqual(await task.closed, [null, 'SIGKILL'])
}

async function trial(stage) {
  const { home, engine } = sample()
  await crash(worker(home, stage), stage)
  const ids = engine.owned()
  const before = ids.map(engine.state)
  assert.deepEqual(before, stage === 'registered' ? [] : [`${stage} 0`])
  const reopened = localEngine(home).owned().length
  assert.equal(reopened, 0)
  const first = await run(home)
  assert.deepEqual(first, { status: 'retired', removed: ids.length, previouslyRetired: false })
  const repeat = await run(home)
  assert.deepEqual(repeat, { status: 'retired', removed: 0, previouslyRetired: true })
  assert.deepEqual(engine.owned(), [])
  return { stage, before, reopened, first, repeat }
}

async function discovery() {
  const base = join(root, 'discovery')
  const live = sample(base)
  const lost = sample(base)
  const broken = sample(base)
  const unknown = sample(base)
  writeFileSync(join(broken.home, 'owner.sqlite'), '无效登记')
  const keep = broken.engine.create('hold')
  const other = unknown.engine.create('hold')
  const peer = worker(live.home, 'running')
  assert.deepEqual(await peer.reply, { stage: 'running' })
  const [id] = live.engine.owned()
  await crash(worker(lost.home, 'running'), 'running')
  assert.equal(lost.engine.owned().length, 1)
  const results = await run(base, 'scan')
  const observed = {
    live: results[live.engine.owner], lost: results[lost.engine.owner],
    broken: results[broken.engine.owner], unknown: results[unknown.engine.owner],
  }
  assert.deepEqual(observed, {
    live: { status: 'busy', removed: 0 }, lost: { status: 'retired', removed: 1, previouslyRetired: false },
    broken: { status: 'unconfirmed' }, unknown: { status: 'unconfirmed' },
  })
  assert.deepEqual(lost.engine.owned(), [])
  assert.equal(live.engine.readResult(id), digest)
  assert.equal(broken.engine.state(keep), 'created 0')
  assert.equal(unknown.engine.state(other), 'created 0')
  peer.child.send('close')
  assert.deepEqual(await peer.closed, [0, null])
  broken.engine.remove(keep)
  unknown.engine.remove(other)
  return observed
}

async function competition() {
  const { home, engine } = sample()
  await crash(worker(home, 'running'), 'running')
  const [id] = engine.owned()
  assert.equal(engine.state(id), 'running 0')
  const results = await Promise.all([run(home), run(home)])
  results.sort((a, b) => a.removed - b.removed)
  assert.equal(results[0].removed, 0)
  assert.ok(results[0].status === 'busy' || results[0].previouslyRetired)
  assert.deepEqual(results[1], { status: 'retired', removed: 1, previouslyRetired: false })
  assert.deepEqual(engine.owned(), [])
  return results
}

async function interruptedCleanup() {
  const { home, engine } = sample()
  await crash(worker(home, 'created'), 'created')
  assert.equal(engine.owned().length, 1)
  const interrupted = worker(home, 'interrupt')
  assert.deepEqual(await interrupted.closed, [null, 'SIGKILL'])
  assert.deepEqual(engine.owned(), [])
  const retry = await run(home)
  assert.deepEqual(retry, { status: 'retired', removed: 0, previouslyRetired: false })
  return retry
}

async function replacement() {
  const { home, engine } = sample()
  await crash(worker(home, 'running'), 'running')
  const [original] = engine.owned()
  engine.remove(original)
  const next = engine.create('hold')
  assert.notEqual(next, original)
  assert.throws(() => recover(home), /容器编号与登记不符/)
  const state = engine.state(next)
  assert.equal(state, 'created 0')
  engine.remove(next)
  return { sameLabel: true, state }
}

async function mismatch() {
  const { home, engine } = sample()
  assert.throws(() => recover(home), { code: 'SQLITE_CANTOPEN' })
  await crash(worker(home, 'registered'), 'registered')
  const other = localEngine(sample().home, engine.owner)
  try {
    const foreign = other.create('hold')
    assert.throws(() => recover(home), /挂载来源与登记不符/)
    assert.equal(other.state(foreign), 'created 0')
    other.remove(foreign)
  } finally {
    for (const id of other.owned()) other.remove(id)
  }
  const unrecorded = engine.create('hold')
  engine.start(unrecorded)
  assert.throws(() => recover(home), /缺少可核对的编号/)
  const unrecordedState = engine.state(unrecorded)
  assert.equal(unrecordedState, 'running 0')
  engine.remove(unrecorded)
  const duplicate = [engine.create('hold'), engine.create('hold')]
  assert.throws(() => recover(home), /归属不明确/)
  assert.deepEqual(engine.owned().sort(), duplicate.sort())
  for (const id of duplicate) engine.remove(id)
  const empty = await run(home)
  assert.equal(empty.removed, 0)
  const late = engine.create('hold')
  const retry = await run(home)
  assert.deepEqual(retry, { status: 'retired', removed: 1, previouslyRetired: true })
  assert.ok(!engine.owned().includes(late))
  return { unregisteredRejected: true, foreignPreserved: true, unrecordedState, duplicatePreserved: duplicate.length, late: retry }
}

const report = {
  runId: randomUUID(), node: process.version, host: `${process.platform}/${process.arch}`,
  sqliteDriver: createRequire(import.meta.url)('better-sqlite3/package.json').version,
}
try {
  report.replacement = await replacement()
  const peer = sample()
  const active = worker(peer.home, 'running')
  assert.deepEqual(await active.reply, { stage: 'running' })
  const [id] = peer.engine.owned()
  report.engine = { version: peer.engine.version, image: peer.engine.image, platform: peer.engine.platform }
  report.active = await run(peer.home)
  assert.deepEqual(report.active, { status: 'busy', removed: 0 })
  assert.equal(peer.engine.readResult(id), digest)
  report.trials = []
  for (const stage of ['registered', 'created', 'running']) report.trials.push(await trial(stage))
  assert.equal(peer.engine.state(id), 'running 0')
  report.after = peer.engine.readResult(id)
  assert.equal(report.after, digest)
  active.child.send('close')
  assert.deepEqual(await active.closed, [0, null])
  assert.deepEqual(peer.engine.owned(), [])
  report.discovery = await discovery()
  report.competition = await competition()
  report.interrupted = await interruptedCleanup()
  report.mismatch = await mismatch()
  const timed = sample()
  report.deadline = await run(timed.home, 'deadline')
  assert.deepEqual(report.deadline, { before: 'running 0', outcome: 'timeout', clientExit: 137, remaining: 0 })
  assert.deepEqual(timed.engine.owned(), [])
} finally {
  await Promise.all([...children].map((child) => {
    const done = once(child, 'close')
    child.kill('SIGKILL')
    return done
  }))
  for (const engine of engines) {
    for (const id of engine.owned()) engine.remove(id)
    assert.deepEqual(engine.owned(), [])
  }
  rmSync(root, { recursive: true, force: true })
  assert.ok(!existsSync(root))
}
console.log(JSON.stringify({ ...report, cleaned: true }, null, 2))
