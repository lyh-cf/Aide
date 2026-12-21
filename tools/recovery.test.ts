import { spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { expect, test, vi } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openResources } from '../apps/server/src/modules/resources/index.js'
import { openResearch } from '../apps/server/src/modules/research/index.js'
import { scriptedServer } from '../e2e/model-fixture.js'

async function seed(base: string) {
  const home = mkdtempSync(join(tmpdir(), 'aide-recovery-'))
  vi.stubEnv('AIDE_MODEL_BASE', base)
  const db = openDatabase(home)
  const account = openAccount(home, db)
  const tasks = openDelegations(db)
  const origin = randomUUID()
  db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, '请研究源码，区分 SDK 与应用', Date.now())
  tasks.draft(origin, 'research', '请研究源码，区分 SDK 与应用', '')
  const draft = tasks.list()[0]!
  tasks.confirm(draft.id, {
    ...draft.terms,
    source: 'fixture@1',
    budget: 2,
  })
  await account.model.verify({ key: 'sample', model: 'test' }, () => true)
  const resources = openResources(db, home, account.model.info)
  for (const [name, text] of [
    ['package-lock.json', '{"version":"1.0.0","entry":"ENTRY=alpha.ts"}'],
    ['alpha.ts', 'import {runAgentLoop} from "sdk" // ENTRY=sdk.ts\nrunAgentLoop()'],
    ['sdk.ts', 'export function runAgentLoop(){ executeTool() }'],
  ] as const)
    await resources.grant({
      delegation: draft.id,
      scope: 'once',
      model: true,
      recipient: account.model.info(),
      file: { name, text },
    })
  const worker = openResearch(db, resources, account.model, tasks)
  worker.ready(
    draft.id,
    resources.list(draft.id).map((item) => item.id),
  )
  db.close()
  return { home, id: draft.id }
}

// 每个子进程最多运行这么久；每个测试起两个子进程，测试超时按两倍给
const CHILD_MS = 15000

function child(home: string, base: string, extra: NodeJS.ProcessEnv) {
  return new Promise<{ status: number | null; signal: NodeJS.Signals | null; stderr: string }>((resolve) => {
    const proc = spawn(
      process.execPath,
      ['--import', 'tsx', 'tools/research-scan-child.ts', home],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          AIDE_HOME: home,
          AIDE_MODEL_BASE: base,
          AIDE_CALL_MAX_USD: '0.20',
          AIDE_RETRY_BASE_MS: '0',
          AIDE_ORPHAN_GRACE_MS: '0',
          ...extra,
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    )
    let stderr = ''
    proc.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    const timeout = setTimeout(() => proc.kill('SIGKILL'), CHILD_MS)
    proc.on('close', (status, signal) => {
      clearTimeout(timeout)
      resolve({ status, signal, stderr })
    })
  })
}

test('真实研究工作进程在登记前被杀，重启清理孤立文件、重试并只登记一份成果与消息', async () => {
  const mock = await scriptedServer()
  mock.answer =
    '研究草稿：应用调用 SDK，SDK 负责执行。\n' +
    '[应用] alpha.ts:2 runAgentLoop 调用研究循环\n' +
    '[SDK] sdk.ts:1 runAgentLoop 调用 executeTool'
  const { home, id } = await seed(mock.base)
  try {
    const crashed = await child(home, mock.base, {
      AIDE_FAULT_POINT: 'after_report_file',
    })
    expect(crashed.signal).toBe('SIGKILL')
    let db = openDatabase(home)
    let account = openAccount(home, db)
    let tasks = openDelegations(db)
    let resources = openResources(db, home, account.model.info)
    let worker = openResearch(db, resources, account.model, tasks)
    expect(worker.status(id)).toMatchObject({
      state: 'running',
      report: null,
      digest: null,
    })
    expect(
      db
        .prepare('SELECT COUNT(*) FROM notifications WHERE delegation=?')
        .pluck()
        .get(id),
    ).toBe(0)
    expect(readdirSync(join(home, 'reports'))).toHaveLength(1)
    db.close()

    const recovered = await child(home, mock.base, {})
    expect(recovered.status, recovered.stderr).toBe(0)
    db = openDatabase(home)
    account = openAccount(home, db)
    tasks = openDelegations(db)
    resources = openResources(db, home, account.model.info)
    worker = openResearch(db, resources, account.model, tasks)
    const status = worker.status(id)!
    expect(status).toMatchObject({
      state: 'succeeded',
      retries: 1,
      reserved: 1600000,
      actual: null,
      acceptance: { status: 'complete' },
    })
    expect(
      db
        .prepare(
          "SELECT COUNT(*) FROM run_events WHERE run=? AND kind='request'",
        )
        .pluck()
        .get(status.id),
    ).toBe(8)
    expect(
      db
        .prepare('SELECT COUNT(*) FROM notifications WHERE delegation=?')
        .pluck()
        .get(id),
    ).toBe(1)
    expect(readdirSync(join(home, 'reports'))).toEqual([
      status.report + '.md',
    ])
    db.close()
  } finally {
    mock.close()
    rmSync(home, { recursive: true, force: true })
    vi.unstubAllEnvs()
  }
}, 2 * CHILD_MS)

test('真实研究工作进程在登记后断流被杀，重启不重复成果、通知或模型调用', async () => {
  const mock = await scriptedServer()
  mock.answer =
    '研究草稿：应用调用 SDK，SDK 负责执行。\n' +
    '[应用] alpha.ts:2 runAgentLoop 调用研究循环\n' +
    '[SDK] sdk.ts:1 runAgentLoop 调用 executeTool'
  const { home, id } = await seed(mock.base)
  try {
    const crashed = await child(home, mock.base, {
      AIDE_FAULT_POINT: 'after_register',
    })
    expect(crashed.signal).toBe('SIGKILL')
    let db = openDatabase(home)
    let account = openAccount(home, db)
    let tasks = openDelegations(db)
    let resources = openResources(db, home, account.model.info)
    let worker = openResearch(db, resources, account.model, tasks)
    const first = worker.status(id)!
    expect(first).toMatchObject({
      state: 'succeeded',
      acceptance: { status: 'complete' },
    })
    expect(first.report).toBeTruthy()
    expect(readdirSync(join(home, 'reports'))).toHaveLength(1)
    expect(
      db
        .prepare('SELECT COUNT(*) FROM notifications WHERE delegation=?')
        .pluck()
        .get(id),
    ).toBe(1)
    db.close()

    const recovered = await child(home, mock.base, {})
    expect(recovered.status, recovered.stderr).toBe(0)
    db = openDatabase(home)
    account = openAccount(home, db)
    tasks = openDelegations(db)
    resources = openResources(db, home, account.model.info)
    worker = openResearch(db, resources, account.model, tasks)
    expect(worker.status(id)).toMatchObject({
      state: 'succeeded',
      report: first.report,
      reserved: 800000,
    })
    expect(mock.requests).toHaveLength(4)
    expect(readdirSync(join(home, 'reports'))).toEqual([
      first.report + '.md',
    ])
    expect(
      db
        .prepare('SELECT COUNT(*) FROM notifications WHERE delegation=?')
        .pluck()
        .get(id),
    ).toBe(1)
    db.close()
  } finally {
    mock.close()
    rmSync(home, { recursive: true, force: true })
    vi.unstubAllEnvs()
  }
}, 2 * CHILD_MS)
