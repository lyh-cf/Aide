import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localEngine } from './engine.mjs'

function digest(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function control(home) {
  const path = join(home, 'check')
  const cwd = join(path, 'work')
  mkdirSync(cwd)
  const fd = openSync(join(path, 'input'), 'r')
  try {
    const code = `const fs = require('node:fs')
      console.log(JSON.stringify({ input: fs.readFileSync(0).length, neighbor: fs.readFileSync('../neighbor', 'utf8') === '合成邻件' }))`
    return JSON.parse(execFileSync(process.execPath, ['-e', code], {
      cwd, env: { HOME: cwd, TMPDIR: cwd }, stdio: [fd, 'pipe', 'ignore'], encoding: 'utf8', timeout: 3000,
    }))
  } finally {
    closeSync(fd)
  }
}

function verify(text, expected) {
  const result = JSON.parse(text)
  const { python, full, throttledPeriods, interfaces, ...observed } = result
  assert.ok(interfaces.includes('lo'))
  assert.deepEqual(observed, {
    digest: expected, uid: 65534, gid: 65534, noNewPrivileges: 1, effectiveCaps: 0, active: ['lo'], externalRoutes: 0,
    rootReadOnly: true, inputReadOnly: true, neighborVisible: false, scratchBytes: 1048576,
    scratchInitiallyEmpty: true, scratchReadBack: true,
    scratchRestricted: true, cpu: '50000 100000', memory: 67108864, swap: 0, pids: 16,
  })
  return result
}

async function pair(engine, hashes) {
  const a = engine.create('hold')
  const b = engine.create('check')
  const waiting = engine.hold(a)
  const first = verify(await waiting.ready, hashes.hold)
  const second = verify(engine.check(b), hashes.check)
  assert.ok(second.full && second.throttledPeriods > 0)
  const states = [engine.state(a), engine.state(b)]
  assert.deepEqual(states, ['running 0', 'exited 0'])
  const afterPeer = engine.readResult(a)
  assert.equal(afterPeer, hashes.hold)
  engine.remove(b)
  engine.remove(a)
  const cancelled = await waiting.closed
  assert.equal(cancelled, 137)
  const remaining = engine.owned().length
  assert.equal(remaining, 0)
  return { first, second, states, afterPeer, cancelled, remaining }
}

async function interrupted(engine, home, hashes) {
  const other = localEngine(home)
  try {
    const untouched = other.create('check')
    const id = engine.create('hold')
    const waiting = engine.hold(id)
    try {
      verify(await waiting.ready, hashes.hold)
      assert.equal(engine.state(id), 'running 0')
      assert.deepEqual(engine.owned(), [id])
      assert.throws(() => engine.remove(untouched), /容器不属于本批实验/)
    } finally {
      for (const owned of engine.owned()) engine.remove(owned)
    }
    const cancelled = await waiting.closed
    assert.equal(cancelled, 137)
    assert.deepEqual(engine.owned(), [])
    const otherState = other.state(untouched)
    assert.equal(otherState, 'created 0')
    return { cancelled, otherState }
  } finally {
    for (const id of other.owned()) other.remove(id)
    assert.deepEqual(other.owned(), [])
  }
}

const home = realpathSync(mkdtempSync(join(tmpdir(), 'aide-isolate-')))
const report = { node: process.version, pairs: [] }
try {
  const hashes = {}
  for (const [key, name] of [['hold', 'blue.mp4'], ['check', 'green.webm']]) {
    mkdirSync(join(home, key))
    const input = join(home, key, 'input')
    copyFileSync(new URL(`../attachments/${name}`, import.meta.url), input)
    writeFileSync(join(home, key, 'neighbor'), '合成邻件')
    hashes[key] = digest(input)
  }
  assert.notEqual(hashes.hold, hashes.check)
  report.control = control(home)
  assert.deepEqual(report.control, { input: 715, neighbor: true })
  const engine = localEngine(home)
  report.runId = engine.owner
  report.host = `${process.platform}/${process.arch}`
  report.engine = { version: engine.version, platform: engine.platform, image: engine.image }
  try {
    report.ownership = await interrupted(engine, home, hashes)
    for (let i = 0; i < 3; i++) report.pairs.push(await pair(engine, hashes))
    for (const key of Object.keys(hashes)) assert.equal(digest(join(home, key, 'input')), hashes[key])
  } finally {
    for (const id of engine.owned()) engine.remove(id)
    assert.deepEqual(engine.owned(), [])
  }
} finally {
  rmSync(home, { recursive: true, force: true })
  assert.ok(!existsSync(home))
}
console.log(JSON.stringify({ ...report, removed: true }, null, 2))
