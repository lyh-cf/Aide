import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { expect, test, vi } from 'vitest'
import { scriptedServer } from '../e2e/model-fixture.js'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'

test('慢委托不阻塞其他委托或对话，重复触发不会二次领取，执行过程不写话题', async () => {
  const model = await scriptedServer()
  vi.stubEnv('AIDE_MODEL_BASE', model.base)
  const home = mkdtempSync(join(tmpdir(), 'aide-concurrency-'))
  const db = openDatabase(home)
  const account = openAccount(home, db)
  const tasks = openDelegations(db)
  const chat = openChat(db, account.model, tasks)
  let release!: () => void
  const slow = new Promise<void>((resolve) => { release = resolve })
  model.gateFor = (raw) => raw.includes('isolate-a') ? slow : Promise.resolve()
  model.answerFor = (raw) => raw.includes('聊天问题') ? '聊天正常回答' : raw.includes('isolate-a') ? '第一份结果' : '第二份结果'
  const now = Date.now()
  function create(goal: string) {
    const origin = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,created) VALUES(?,?,'done',?)").run(origin, '请执行', now)
    return tasks.createScheduled(origin,
      { goal, source: '对话', budget: 0, deliverable: goal, acceptance: '简报', stop: '取消时停止' },
      { kind: 'once' }, now,
    )!.id
  }
  let pending: Promise<boolean> | undefined
  try {
    await account.model.verify({ key: 'sample', model: 'test' }, () => true)
    const a = create('isolate-a')
    const b = create('isolate-b')
    pending = chat.runDelegation(a, now)
    await expect.poll(() => model.requests.length).toBe(1)
    expect(await chat.runDelegation(a, now)).toBe(false)
    expect(await chat.runDelegation(b, now)).toBe(true)
    expect(model.requests[1]).not.toContain('isolate-a')
    const deliveries = () => chat.timeline().filter((t) => t.kind === 'task').map((t) => t.answer)
    expect(deliveries()).toEqual(['第二份结果'])
    expect(db.prepare('SELECT state,turn FROM task_runs WHERE delegation=?').get(a)).toEqual({ state: 'running', turn: null })
    const id = randomUUID()
    expect(chat.ask({ id, question: '聊天问题' })).toBe(202)
    await expect.poll(() => chat.get(id)?.answer).toBe('聊天正常回答')
    release()
    expect(await pending).toBe(true)
    expect(deliveries()).toEqual(['第二份结果', '第一份结果'])
    expect(chat.listTopics().map((t) => t.id)).toEqual([1])
    expect(db.prepare("SELECT COUNT(*) FROM delegation_attempts WHERE state='succeeded'").pluck().get()).toBe(2)
  } finally {
    release()
    await pending
    db.close()
    rmSync(home, { recursive: true, force: true })
    model.close()
    vi.unstubAllEnvs()
  }
}, 15000)
