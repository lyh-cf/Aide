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

test('报告追问绑定版本不返工，返工保留原版并可打开两版独立核验，失败返工不破坏旧版', async () => {
  const mock = await scriptedServer((results, raw) => {
    if (raw.includes('只回答用户问题')) return undefined
    const path = ['package-lock.json', 'alpha.ts', 'sdk.ts'][results.length]
    return path ? { name: 'read_source', args: { path, line: 1 } } : undefined
  })
  mock.answerFor = (raw) => {
    if (raw.includes('只回答用户问题')) return '这是绑定 v1 选区的追问回答。'
    if (raw.includes('第三次返工失败')) return '# 标题'
    return (
      '研究草稿：应用调用 SDK，SDK 负责执行。\n' +
      '[应用] alpha.ts:2 runAgentLoop 调用研究循环\n' +
      '[SDK] sdk.ts:1 runAgentLoop 调用 executeTool'
    )
  }
  vi.stubEnv('AIDE_MODEL_BASE', mock.base)
  vi.stubEnv('AIDE_CALL_MAX_USD', '0.20')
  const home = mkdtempSync(join(tmpdir(), 'aide-rework-'))
  const db = openDatabase(home)
  const account = openAccount(home, db)
  const tasks = openDelegations(db)
  tasks.propose({ id: randomUUID(), question: '请研究源码，区分 SDK 与应用' })
  const draft = tasks.list()[0]!
  tasks.confirm(draft.id, { ...draft.terms, source: 'rework@1', budget: 2 })
  await account.model.verify({ key: 'sample', model: 'test' }, () => true)
  const resources = openResources(db, home, account.model.info)
  const worker = openResearch(db, resources, account.model, tasks)
  try {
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
    worker.ready(
      draft.id,
      resources.list(draft.id).map((item) => item.id),
    )
    await worker.scan()
    const v1 = worker.report(draft.id)!
    const v1Bytes = v1.markdown
    expect(v1.revision).toBe(1)
    expect(worker.status(draft.id)?.versions.map((item) => item.id)).toEqual([
      v1.id,
    ])

    const answer = await worker.askReport(
      draft.id,
      v1.id,
      '[SDK] sdk.ts:1 runAgentLoop 调用 executeTool',
      '这行怎样证明 SDK 归属？',
    )
    expect(answer).toMatchObject({
      version: v1.id,
      answer: '这是绑定 v1 选区的追问回答。',
    })
    expect(worker.status(draft.id)?.state).toBe('succeeded')
    expect(worker.status(draft.id)?.versions).toHaveLength(1)
    expect(
      db.prepare('SELECT COUNT(*) FROM runs WHERE delegation=?').pluck().get(draft.id),
    ).toBe(1)

    const fork = worker.rework(
      draft.id,
      v1.id,
      '[SDK] sdk.ts:1 runAgentLoop',
      '换一个独立委托继续跟踪',
      'new',
    )
    expect(fork).toMatchObject({ status: 202 })
    if ('delegation' in fork) {
      const child = tasks.list().find((item) => item.id === fork.delegation)!
      expect(child.state).toBe('Draft')
      expect(child.terms.goal).toContain('基于报告修订')
    }
    expect(worker.status(draft.id)?.versions).toHaveLength(1)

    const rework = worker.rework(
      draft.id,
      v1.id,
      '[SDK] sdk.ts:1 runAgentLoop',
      '补充关键调用说明',
      'original',
    )
    expect(rework).toMatchObject({ status: 202 })
    expect(worker.report(draft.id, v1.id)?.markdown).toBe(v1Bytes)
    await worker.scan()
    const v2 = worker.report(draft.id)!
    expect(v2.id).not.toBe(v1.id)
    expect(v2.rework).toMatchObject({
      sourceVersion: v1.id,
      selection: '[SDK] sdk.ts:1 runAgentLoop',
      instruction: '补充关键调用说明',
    })
    expect(v2.markdown).toContain('修订依据')
    expect(v2.markdown).toContain(v1.id)
    expect(worker.status(draft.id)?.versions).toHaveLength(2)
    expect(worker.report(draft.id, v1.id)).toMatchObject({
      id: v1.id,
      digest: v1.digest,
      markdown: v1Bytes,
    })
    expect(worker.evidenceLine(draft.id, v1.id, 0)).toContain('runAgentLoop')
    expect(worker.evidenceLine(draft.id, v2.id, 1)).toContain('runAgentLoop')

    const failed = worker.rework(
      draft.id,
      v2.id,
      '选区片段',
      '第三次返工失败',
      'original',
    )
    expect(failed).toMatchObject({ status: 202 })
    await worker.scan()
    expect(worker.status(draft.id)?.state).toBe('waiting_for_input')
    expect(worker.report(draft.id, v1.id)?.markdown).toBe(v1Bytes)
    expect(worker.report(draft.id, v2.id)?.id).toBe(v2.id)
    expect(worker.evidenceLine(draft.id, v1.id, 0)).toContain('runAgentLoop')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
    mock.close()
    vi.unstubAllEnvs()
  }
})
