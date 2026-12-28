#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SPEC_DIR = join(ROOT, 'formal', 'outbox-dispatch')
const TLA_VERSION = 'v1.7.4'
const TLA_URL = `https://github.com/tlaplus/tlaplus/releases/download/${TLA_VERSION}/tla2tools.jar`
const TLA_SHA256 = '936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88'
const CACHE_DIR = join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'aide-formal')
const JAR = join(CACHE_DIR, `tla2tools-${TLA_VERSION}.jar`)

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function ensureTlaTools() {
  if (existsSync(JAR) && sha256(readFileSync(JAR)) === TLA_SHA256) return JAR
  mkdirSync(CACHE_DIR, { recursive: true })
  const response = await fetch(TLA_URL, { headers: { 'user-agent': 'aide-formal-outbox-dispatch' } })
  if (!response.ok) throw new Error(`Could not download TLA+ ${TLA_VERSION}: HTTP ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  if (sha256(bytes) !== TLA_SHA256) throw new Error('TLA+ archive checksum mismatch')
  const tmp = `${JAR}.download-${process.pid}`
  writeFileSync(tmp, bytes)
  renameSync(tmp, JAR)
  return JAR
}

function javaMajor(candidate) {
  const result = spawnSync(candidate, ['-version'], { encoding: 'utf8' })
  if (result.error || result.status !== 0) return 0
  const version = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.match(/version "([^"]+)"/)?.[1]
  if (!version) return 0
  const parts = version.split('.')
  return parts[0] === '1' ? Number(parts[1]) : Number(parts[0])
}

function findJava() {
  const candidates = new Set()
  if (process.env.JAVA) candidates.add(process.env.JAVA)
  if (process.env.JAVA_HOME) candidates.add(join(process.env.JAVA_HOME, 'bin', 'java'))
  if (process.platform === 'darwin' && existsSync('/usr/libexec/java_home')) {
    for (const v of ['21', '17', '11']) {
      const r = spawnSync('/usr/libexec/java_home', ['-v', v], { encoding: 'utf8' })
      if (r.status === 0 && r.stdout.trim()) candidates.add(join(r.stdout.trim(), 'bin', 'java'))
    }
  }
  candidates.add('java')
  for (const c of candidates) if (javaMajor(c) >= 11) return c
  throw new Error('Java 11 or later is required')
}

// Optional negative controls. Only the temporary copy is ever modified.
const mutations = [
  ['LaneExclusive', '  /\\ Free(i)', '  /\\ TRUE'],
  ['PerRecipientFifo', '  /\\ Ordered(i)', '  /\\ TRUE'],
  ['DndHonoredExceptOnTime', '  /\\ Allowed(i)', '  /\\ TRUE'],
  ['NoDuplicateConfirmedParts', 'p = rows[i].ack + 1', 'p <= rows[i].ack + 1'],
  ['UnsettledLocksLane', '!.ack = @ + 1, !.phase = "retry"', '!.ack = @, !.phase = "retry"'],
  ['RevocationFence', 'IF AcceptCallback(i,0) THEN', 'IF TRUE THEN'],
  ['AtomicWebProjection', "projections' = projections \\cup groups", "projections' = projections"],
  ['LaneExclusive', 'Cardinality(Workers(Surface(i))) < 4', 'Cardinality(Workers(Surface(i))) < 5', 'OutboxLanes'],
]

async function main() {
  const jar = await ensureTlaTools()
  const java = findJava()
  const model = 'OutboxDispatch.tla'
  const source = readFileSync(join(SPEC_DIR, model), 'utf8')
  function check(cfg, spec, invariant) {
    const work = mkdtempSync(join(tmpdir(), 'aide-outbox-'))
    try {
      copyFileSync(join(SPEC_DIR, cfg + '.cfg'), join(work, cfg + '.cfg'))
      writeFileSync(join(work, model), spec)
      const result = spawnSync(java,
        ['-XX:+UseParallelGC', '-cp', jar, 'tlc2.TLC', '-cleanup', '-workers', '1',
          '-config', cfg + '.cfg', '-metadir', join(work, 'states'), model],
        { cwd: work, encoding: 'utf8', stdio: invariant ? 'pipe' : 'inherit' })
      if (result.error) throw result.error
      if (invariant) {
        if (result.status === 0 || !result.stdout.includes('Invariant ' + invariant + ' is violated'))
          throw Error(invariant + ' did not produce its expected counterexample\n' + result.stdout + result.stderr)
        console.log(cfg, invariant, 'counterexample detected')
      } else if (result.status !== 0) throw Error(cfg + ' TLC exit ' + result.status)
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }
  if (process.argv.includes('--mutations')) {
    for (const [invariant, guard, broken, cfg = 'OutboxDispatch'] of mutations) {
      if (source.split(guard).length !== 2) throw Error('Expected exactly one guard ' + guard)
      check(cfg, source.replace(guard, broken), invariant)
    }
  } else {
    for (const cfg of ['OutboxDispatch', 'OutboxLanes']) check(cfg, source)
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
