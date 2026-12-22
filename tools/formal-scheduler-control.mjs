#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SPEC_DIR = join(ROOT, 'formal', 'scheduler-control')
const TLA_VERSION = 'v1.8.0'
const TLA_URL = `https://github.com/tlaplus/tlaplus/releases/download/${TLA_VERSION}/tla2tools.jar`
const TLA_SHA256 = 'b6cd3c359d6b9f5ee8af6699fb8e0e87606cbbff644954fbe79fd8f4b68da6f7'
const CACHE_DIR = join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'aide-formal')
const JAR = join(CACHE_DIR, `tla2tools-${TLA_VERSION}.jar`)

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function ensureTlaTools() {
  if (existsSync(JAR)) {
    const bytes = readFileSync(JAR)
    if (sha256(bytes) === TLA_SHA256) return JAR
  }
  mkdirSync(CACHE_DIR, { recursive: true })
  const response = await fetch(TLA_URL, {
    headers: { 'user-agent': 'aide-formal-scheduler-control' },
  })
  if (!response.ok) throw new Error(`Could not download TLA+ ${TLA_VERSION}: HTTP ${response.status}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  const actual = sha256(bytes)
  if (actual !== TLA_SHA256) {
    throw new Error(`TLA+ archive checksum mismatch: expected ${TLA_SHA256}, got ${actual}`)
  }
  const temporary = `${JAR}.download-${process.pid}`
  writeFileSync(temporary, bytes)
  renameSync(temporary, JAR)
  return JAR
}

function javaMajor(candidate) {
  const result = spawnSync(candidate, ['-version'], { encoding: 'utf8' })
  if (result.error || result.status !== 0) return 0
  const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  const version = text.match(/version "([^"]+)"/)?.[1]
  if (!version) return 0
  const parts = version.split('.')
  return parts[0] === '1' ? Number(parts[1]) : Number(parts[0])
}

function findJava() {
  const candidates = new Set()
  if (process.env.JAVA) candidates.add(process.env.JAVA)
  if (process.env.JAVA_HOME) {
    candidates.add(join(process.env.JAVA_HOME, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'))
  }
  if (process.platform === 'darwin' && existsSync('/usr/libexec/java_home')) {
    for (const version of ['21', '17', '11']) {
      const result = spawnSync('/usr/libexec/java_home', ['-v', version], { encoding: 'utf8' })
      if (result.status === 0 && result.stdout.trim()) {
        candidates.add(join(result.stdout.trim(), 'bin', 'java'))
      }
    }
  }
  candidates.add('java')
  for (const candidate of candidates) {
    if (javaMajor(candidate) >= 11) return candidate
  }
  throw new Error('Java 11 or later is required. Install a JDK or set JAVA/JAVA_HOME, then rerun.')
}

async function main() {
  const jar = await ensureTlaTools()
  const java = findJava()
  const work = mkdtempSync(join(tmpdir(), 'aide-scheduler-control-'))
  try {
    copyFileSync(join(SPEC_DIR, 'SchedulerControl.tla'), join(work, 'SchedulerControl.tla'))
    copyFileSync(join(SPEC_DIR, 'SchedulerControl.cfg'), join(work, 'SchedulerControl.cfg'))
    const result = spawnSync(
      java,
      [
        '-XX:+UseParallelGC',
        '-cp',
        jar,
        'tlc2.TLC',
        '-cleanup',
        '-workers',
        '1',
        '-noGenerateSpecTE',
        '-config',
        'SchedulerControl.cfg',
        '-metadir',
        join(work, 'states'),
        'SchedulerControl.tla',
      ],
      { cwd: work, stdio: 'inherit' },
    )
    if (result.error) throw result.error
    if (result.status === 12) {
      console.error('\nTLC found a violation of NoDispatchAfterAgentStop or NoStaleDispatchAfterReconfigure (see the trace above).')
      console.error('Read this trace with the pstack /statechart skill, then replay it with the live reproducer.')
      return 1
    }
    if (result.status !== 0) {
      console.error(`\nTLC could not complete the model check (exit ${result.status ?? 'signal'}).`)
      return 2
    }
    return 0
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

main().then(
  (code) => {
    process.exitCode = code
  },
  (error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 2
  },
)
