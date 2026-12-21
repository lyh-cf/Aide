import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { expect, test, vi } from 'vitest'
import { scriptedServer } from '../e2e/model-fixture.js'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openResources } from '../apps/server/src/modules/resources/index.js'
import { openResearch } from '../apps/server/src/modules/research/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'

test('两项慢研究互不阻塞，资料预算与成果隔离，重复扫描不重复领取且失败项不饿死其他项', async () => {
  const mock = await scriptedServer((results, raw) => {
    if (raw.includes('普通聊天问题')) return undefined
    const path = ['package-lock.json', 'alpha.ts', 'sdk.ts'][results.length]
    return path ? { name: 'read_source', args: { path, line: 1 } } : undefined
  })
  mock.answer =
    '研究草稿：应用调用 SDK，SDK 负责执行。\n' +
    '[应用] alpha.ts:2 runAgentLoop 调用研究循环\n' +
    '[SDK] sdk.ts:1 runAgentLoop 调用 executeTool'
  vi.stubEnv('AIDE_MODEL_BASE', mock.base)
  vi.stubEnv('AIDE_CALL_MAX_USD', '0.20')
  const home = mkdtempSync(join(tmpdir(), 'aide-concurrency-'))
  const db = openDatabase(home)
  const account = openAccount(home, db)
  const tasks = openDelegations(db)
  const resources = openResources(db, home, account.model.info)
  const worker = openResearch(db, resources, account.model, tasks)
  const chat = openChat(db, account.model, tasks)
  let releaseSlow!: () => void
  const slow = new Promise<void>((resolve) => {
    releaseSlow = resolve
  })
  mock.gateFor = (raw) => (raw.includes('isolate-a@1') ? slow : Promise.resolve())
  mock.answerFor = (raw) => {
    if (!raw.includes('isolate-a@1') && !raw.includes('isolate-b@1'))
      return '聊天正常回答'
    return (
      '研究草稿：应用调用 SDK，SDK 负责执行。\n' +
      '[应用] alpha.ts:2 runAgentLoop 调用研究循环\n' +
      '[SDK] sdk.ts:1 runAgentLoop 调用 executeTool'
    )
  }
  const ids: string[] = []
  try {
    await account.model.verify({ key: 'sample', model: 'test' }, () => true)
    for (const source of ['isolate-a@1', 'isolate-b@1']) {
      const existing = new Set(tasks.list().map((item) => item.id))
      const origin = randomUUID()
      db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, '请研究源码，区分 SDK 与应用', Date.now())
      tasks.draft(origin, 'research', '请研究源码，区分 SDK 与应用', '')
      const draft = tasks.list().find((item) => !existing.has(item.id))!
      tasks.confirm(draft.id, {
        ...draft.terms,
        source,
        budget: 1,
      })
      ids.push(draft.id)
    }
    for (const [index, id] of ids.entries()) {
      const secret = index === 0 ? 'SECRET_A' : 'SECRET_B'
      for (const [name, text] of [
        ['package-lock.json', '{"entry":"ENTRY=alpha.ts"}'],
        [
          'alpha.ts',
          `import {runAgentLoop} from "sdk" // ENTRY=sdk.ts\nrunAgentLoop() // ${secret}`,
        ],
        [
          'sdk.ts',
          `export function runAgentLoop(){ executeTool() } // ${secret}`,
        ],
      ] as const)
        await resources.grant({
          delegation: id,
          scope: 'once',
          model: true,
          recipient: account.model.info(),
          file: { name, text },
        })
      worker.ready(
        id,
        resources.list(id).map((item) => item.id),
      )
    }
    const existing = new Set(tasks.list().map((item) => item.id))
    const missingOrigin = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(missingOrigin, '请研究源码，区分 SDK 与应用', Date.now())
    tasks.draft(missingOrigin, 'research', '请研究源码，区分 SDK 与应用', '')
    const missing = tasks.list().find((item) => !existing.has(item.id))!
    tasks.confirm(missing.id, {
      ...missing.terms,
      source: 'missing@1',
      budget: 1,
    })
    ids.push(missing.id)

    const scans = Promise.all([worker.scan(), worker.scan()])
    await expect
      .poll(() => worker.status(ids[0]!)?.state, { timeout: 5000 })
      .toBe('running')
    await expect
      .poll(() => worker.status(ids[1]!)?.state, { timeout: 5000 })
      .toBe('succeeded')
    await expect
      .poll(() => worker.status(ids[2]!)?.state, { timeout: 5000 })
      .toBe('waiting_for_input')
    const chatId = randomUUID()
    expect(chat.ask({ id: chatId, question: '普通聊天问题' })).toBe(202)
    await expect
      .poll(() => chat.get(chatId)?.state, { timeout: 2000 })
      .toBe('done')
    expect(chat.get(chatId)?.answer).toBe('聊天正常回答')
    const timer = await new Promise<number>((resolve) => {
      const started = Date.now()
      setTimeout(() => resolve(Date.now() - started), 0)
    })
    expect(timer).toBeLessThan(500)
    releaseSlow()
    await scans

    const a = worker.status(ids[0]!)!
    const b = worker.status(ids[1]!)!
    expect(a.state).toBe('succeeded')
    expect(b.state).toBe('succeeded')
    expect(a.reserved).toBe(800000)
    expect(b.reserved).toBe(800000)
    expect(a.attempt).not.toBe(b.attempt)
    for (const request of mock.requests)
      expect(request.includes('SECRET_A') && request.includes('SECRET_B')).toBe(
        false,
      )
    expect(mock.requests.join('')).toContain('SECRET_A')
    expect(mock.requests.join('')).toContain('SECRET_B')
    const reportA = worker.report(ids[0]!)!
    const reportB = worker.report(ids[1]!)!
    expect(reportA.markdown).toContain('SECRET_A')
    expect(reportA.markdown).not.toContain('SECRET_B')
    expect(reportB.markdown).toContain('SECRET_B')
    expect(reportB.markdown).not.toContain('SECRET_A')
    expect(
      mock.requests.filter(
        (raw) => raw.includes('isolate-a@1') || raw.includes('isolate-b@1'),
      ),
    ).toHaveLength(8)
    for (const id of ids.slice(0, 2))
      expect(
        db
          .prepare('SELECT COUNT(*) FROM runs WHERE delegation=?')
          .pluck()
          .get(id),
      ).toBe(1)
  } finally {
    releaseSlow()
    db.close()
    rmSync(home, { recursive: true, force: true })
    mock.close()
    vi.unstubAllEnvs()
  }
}, 15000)
