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
import { openMaterials } from '../apps/server/src/modules/materials/index.js'

async function prepared(budget = 1, question = '请研究源码，区分 SDK 与应用') {
  const mock = await scriptedServer((results, raw) => {
    if (raw.includes('只回答用户问题')) return undefined
    const path = ['package-lock.json', 'alpha.ts', 'sdk.ts'][results.length]
    return path ? { name: 'read_source', args: { path, line: 1 } } : undefined
  })
  mock.answerFor = (raw) =>
    raw.includes('只回答用户问题')
      ? '这是绑定报告版本的追问回答。'
      : '研究草稿：应用调用 SDK，SDK 负责执行。\n' +
        '[应用] alpha.ts:2 runAgentLoop 调用研究循环\n' +
        '[SDK] sdk.ts:1 runAgentLoop 调用 executeTool'
  vi.stubEnv('AIDE_MODEL_BASE', mock.base)
  vi.stubEnv('AIDE_CALL_MAX_USD', '0.20')
  const home = mkdtempSync(join(tmpdir(), 'aide-delegation-research-'))
  const db = openDatabase(home)
  const account = openAccount(home, db)
  const tasks = openDelegations(db)
  tasks.propose({ id: randomUUID(), question })
  const draft = tasks.list()[0]!
  tasks.confirm(draft.id, { ...draft.terms, source: 'fixture@1', budget })
  await account.model.verify({ key: 'sample', model: 'test' }, () => true)
  const resources = openResources(db, home, account.model.info)
  const worker = openResearch(db, resources, account.model, tasks)
  for (const [name, text] of [
    ['package-lock.json', '{"version":"1.0.0","entry":"ENTRY=alpha.ts"}'],
    ['alpha.ts', 'import {runAgentLoop} from "sdk" // ENTRY=sdk.ts\nrunAgentLoop()'],
    ['sdk.ts', 'export function runAgentLoop(){ executeTool() }'],
  ] as const) {
    await resources.grant({
      delegation: draft.id,
      scope: 'once',
      model: true,
      recipient: account.model.info(),
      file: { name, text },
    })
  }
  worker.ready(
    draft.id,
    resources.list(draft.id).map((item) => item.id),
  )
  return {
    home,
    db,
    tasks,
    worker,
    resources,
    account,
    mock,
    id: draft.id,
    close() {
      if (db.open) db.close()
      mock.close()
      rmSync(home, { recursive: true, force: true })
      vi.unstubAllEnvs()
    },
  }
}

test('Markdown 列表与强调式引用可核验，零引用时指出真实缺口', async () => {
  const listed = await prepared()
  const plain = await prepared()
  try {
    listed.mock.answer =
      '模型判断：应用调用 SDK，SDK 负责执行。\n' +
      '- [应用] alpha.ts:2 `runAgentLoop` 调用研究循环\n' +
      '- **[SDK]** sdk.ts:1 runAgentLoop 调用 executeTool'
    await listed.worker.scan()
    const report = listed.worker.report(listed.id)!
    expect(report.citations.map((item) => item.owner)).toEqual(['应用', 'SDK'])
    expect(report.citations.map((item) => item.symbol)).toEqual([
      'runAgentLoop',
      'runAgentLoop',
    ])
    expect(listed.worker.status(listed.id)?.acceptance?.status).toBe('complete')
    expect(listed.worker.evidenceLine(listed.id, report.id, 0)).toContain(
      'runAgentLoop',
    )

    plain.mock.answerFor = () => '这段模型判断没有任何可直接核对的源码行号。'
    await plain.worker.scan()
    const acceptance = plain.worker.status(plain.id)!.acceptance!
    expect(acceptance.status).toBe('partial')
    expect(acceptance.next).toContain('报告没有逐条源码引用')
    expect(acceptance.next).not.toContain('有效引用未覆盖约定主题')
  } finally {
    listed.close()
    plain.close()
  }
})

test('暂停与只停未来不会互相覆盖控制意图', async () => {
  const paused = await prepared(2)
  const stopped = await prepared(2)
  try {
    let releasePause!: () => void
    paused.mock.gate = new Promise((resolve) => {
      releasePause = resolve
    })
    const pausing = paused.worker.scan()
    await expect.poll(() => paused.mock.requests.length).toBe(1)
    expect(paused.worker.control(paused.id, 'pause')).toBe(202)
    expect(paused.worker.control(paused.id, 'stop_future')).toBe(409)
    expect(paused.worker.status(paused.id)?.control).toBe('pause')
    releasePause()
    await pausing
    expect(paused.worker.status(paused.id)?.state).toBe('paused')

    let releaseStop!: () => void
    stopped.mock.gate = new Promise((resolve) => {
      releaseStop = resolve
    })
    const stopping = stopped.worker.scan()
    await expect.poll(() => stopped.mock.requests.length).toBe(1)
    expect(stopped.worker.control(stopped.id, 'stop_future')).toBe(202)
    expect(stopped.worker.control(stopped.id, 'pause')).toBe(409)
    expect(stopped.worker.status(stopped.id)?.control).toBe('stop_future')
    releaseStop()
    await stopping
    await stopped.worker.scan()
    expect(stopped.worker.status(stopped.id)?.state).toBe('succeeded')
    expect(
      stopped.tasks.list().find((item) => item.id === stopped.id)?.futureStopped,
    ).toBe(true)
  } finally {
    paused.close()
    stopped.close()
  }
})

test('并发相同追问只调用一次，且追问遵守剩余预算并记账', async () => {
  const f = await prepared(1)
  try {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    f.mock.gateFor = (raw) =>
      raw.includes('只回答用户问题') ? gate : Promise.resolve()
    await f.worker.scan()
    const version = f.worker.report(f.id)!
    expect(f.worker.status(f.id)).toMatchObject({ calls: 4, reserved: 800000 })

    const first = f.worker.askReport(
      f.id,
      version.id,
      '[SDK] sdk.ts:1 runAgentLoop',
      '这段怎样证明 SDK 职责？',
    )
    const second = f.worker.askReport(
      f.id,
      version.id,
      '[SDK] sdk.ts:1 runAgentLoop',
      '这段怎样证明 SDK 职责？',
    )
    await expect
      .poll(
        () =>
          f.mock.requests.filter((raw) =>
            raw.includes('只回答用户问题'),
          ).length,
      )
      .toBe(1)
    release()
    const [a, b] = await Promise.all([first, second])
    expect(a).not.toBeNull()
    expect(b?.followup).toBe(a?.followup)
    expect(
      f.db.prepare('SELECT COUNT(*) FROM report_followups').pluck().get(),
    ).toBe(1)
    expect(f.worker.status(f.id)).toMatchObject({ calls: 5, reserved: 1000000 })
    const request = f.db
      .prepare(
        "SELECT payload FROM run_events WHERE kind='request' ORDER BY seq DESC LIMIT 1",
      )
      .pluck()
      .get() as string
    expect(JSON.parse(request)).toMatchObject({ purpose: 'followup', price: 200000 })

    const overBudget = await f.worker.askReport(
      f.id,
      version.id,
      '[SDK] sdk.ts:1 runAgentLoop',
      '预算耗尽后的另一个问题',
    )
    expect(overBudget).toBeNull()
    expect(
      f.mock.requests.filter((raw) => raw.includes('只回答用户问题')).length,
    ).toBe(1)
    expect(f.worker.status(f.id)).toMatchObject({ calls: 5, reserved: 1000000 })
  } finally {
    f.close()
  }
})

test('删除包含追问和返工的委托会清理关联记录而不是触发外键失败', async () => {
  const f = await prepared(3)
  try {
    await f.worker.scan()
    const v1 = f.worker.report(f.id)!
    const answer = await f.worker.askReport(
      f.id,
      v1.id,
      '[SDK] sdk.ts:1 runAgentLoop',
      '请问责边界。',
    )
    expect(answer).not.toBeNull()
    const rework = f.worker.rework(
      f.id,
      v1.id,
      '[SDK] sdk.ts:1 runAgentLoop',
      '补充职责边界',
      'original',
    )
    expect(rework).toMatchObject({ status: 202 })
    await f.worker.scan()
    expect(f.worker.status(f.id)?.versions).toHaveLength(2)
    const impact = f.tasks.impact(f.id)!
    expect(impact.effects.join('\n')).toContain('1 条报告追问')
    expect(impact.effects.join('\n')).toContain('1 条返工请求')
    expect(f.tasks.remove(f.id, true)).toBe(204)
    expect(f.db.prepare('SELECT COUNT(*) FROM delegations').pluck().get()).toBe(0)
    expect(f.db.prepare('SELECT COUNT(*) FROM runs').pluck().get()).toBe(0)
    expect(
      f.db.prepare('SELECT COUNT(*) FROM report_followups').pluck().get(),
    ).toBe(0)
    expect(
      f.db.prepare('SELECT COUNT(*) FROM rework_requests').pluck().get(),
    ).toBe(0)
    expect(f.db.prepare('SELECT COUNT(*) FROM turns').pluck().get()).toBe(1)
  } finally {
    f.close()
  }
})

test('另建委托的重复请求幂等，不同要求仍可新建，且重复修订确认保持幂等', async () => {
  const f = await prepared(2)
  try {
    await f.worker.scan()
    const v1 = f.worker.report(f.id)!
    const first = f.worker.rework(
      f.id,
      v1.id,
      '[SDK] sdk.ts:1 runAgentLoop',
      '另建一个跟踪委托',
      'new',
    )
    const repeat = f.worker.rework(
      f.id,
      v1.id,
      '[SDK] sdk.ts:1 runAgentLoop',
      '另建一个跟踪委托',
      'new',
    )
    expect(first).toMatchObject({ status: 202 })
    expect(repeat).toEqual(first)
    expect(f.tasks.list().filter((item) => item.state === 'Draft')).toHaveLength(1)
    const different = f.worker.rework(
      f.id,
      v1.id,
      '[SDK] sdk.ts:1 runAgentLoop',
      '换一个不同的跟踪要求',
      'new',
    )
    expect(different.status).toBe(202)
    expect(
      f.tasks.list().filter((item) => item.state === 'Draft'),
    ).toHaveLength(2)
    expect(f.tasks.list()).toHaveLength(3)

    const terms = { ...f.tasks.list().find((item) => item.id === f.id)!.terms }
    expect(
      f.tasks.proposeRevision(f.id, { ...terms, goal: '修订后的目标' }),
    ).toBe(202)
    const pending = f.tasks.list().find((item) => item.id === f.id)!.pending!
    expect(f.tasks.confirmRevision(f.id, pending.id)).toBe(202)
    expect(f.tasks.confirmRevision(f.id, pending.id)).toBe(202)
    expect(f.tasks.applyRevision(f.id)).toBe(true)
    expect(f.tasks.confirmRevision(f.id, pending.id)).toBe(202)

    const nextTerms = {
      ...f.tasks.list().find((item) => item.id === f.id)!.terms,
      goal: '再次修订后的目标',
    }
    expect(f.tasks.proposeRevision(f.id, nextTerms)).toBe(202)
    const nextPending = f.tasks.list().find((item) => item.id === f.id)!.pending!
    expect(f.tasks.discardRevision(f.id, nextPending.id)).toBe(204)
    expect(f.tasks.discardRevision(f.id, nextPending.id)).toBe(204)
  } finally {
    f.close()
  }
})


test('删除取消后的委托会清理委托资料引用与运行快照，但保留上传原件', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-delegation-material-'))
  const db = openDatabase(home)
  try {
    const account = openAccount(home, db)
    const tasks = openDelegations(db)
    const resources = openResources(db, home, account.model.info)
    const worker = openResearch(db, resources, account.model, tasks)
    const materials = openMaterials(db, home)
    tasks.propose({ id: randomUUID(), question: '请研究源码，引用资料' })
    const draft = tasks.list()[0]!
    tasks.confirm(draft.id, { ...draft.terms, source: 'ref@1', budget: 0 })
    const material = materials.create({
      name: '脱敏资料',
      text: '脱敏的测试资料正文',
      source: 'test',
      purpose: 'research',
      allowModel: true,
    })
    const version = materials.list()[0]!.versions[0]!.id
    const reference = materials.addReference({
      delegation: draft.id,
      material,
      mode: 'fixed',
      version,
    })!
    expect(materials.resolve(reference, worker.status(draft.id)!.id)).not.toBeNull()
    expect(worker.control(draft.id, 'cancel')).toBe(202)
    await worker.scan()
    const impact = tasks.impact(draft.id)!
    expect(impact.canDelete).toBe(true)
    expect(impact.effects.join('\n')).toContain('1 条委托引用')
    expect(impact.effects.join('\n')).toContain('1 条运行快照')
    expect(tasks.remove(draft.id, true)).toBe(204)
    expect(
      db.prepare('SELECT COUNT(*) FROM delegations').pluck().get(),
    ).toBe(0)
    expect(
      db.prepare('SELECT COUNT(*) FROM material_references').pluck().get(),
    ).toBe(0)
    expect(
      db
        .prepare('SELECT COUNT(*) FROM material_run_snapshots')
        .pluck()
        .get(),
    ).toBe(0)
    expect(materials.isAvailable(version)).toBe(true)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('确认时计划用途不是研究，不创建研究 Run，也不产生“需要资料授权”的待办', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-delegation-plan-'))
  const db = openDatabase(home)
  try {
    const tasks = openDelegations(db)
    for (const [question, purpose] of [
      ['请研究源码，区分 SDK 与应用', 'research'],
      ['请研究源码里的上下文压缩，区分 SDK 与应用', 'observe'],
    ] as const) {
      const origin = randomUUID()
      tasks.propose({ id: origin, question })
      const draft = tasks.list().find((item) => item.origin === origin)!
      const plan = {
        purpose,
        kind: 'once',
        timezone: 'Asia/Shanghai',
        at: null,
        everyMs: null,
        timeOfDay: null,
        weekdays: null,
        expiresAt: null,
        firstBehavior: 'baseline',
      } as const
      expect(tasks.confirm(draft.id, { ...draft.terms, source: 'fixture@1' }, plan)).toBe(204)
      expect(db.prepare('SELECT count(*) FROM runs WHERE delegation=?').pluck().get(draft.id)).toBe(
        purpose === 'research' ? 1 : 0,
      )
    }
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})
