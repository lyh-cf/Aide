import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { scriptedServer } from '../e2e/model-fixture.js'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'
import { openMaterials } from '../apps/server/src/modules/materials/index.js'
import { openResources } from '../apps/server/src/modules/resources/index.js'
import { openResearch } from '../apps/server/src/modules/research/index.js'
import { openHistory } from '../apps/server/src/modules/history/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'

function services(home: string, db: ReturnType<typeof openDatabase>) {
  const account = openAccount(home, db)
  const delegations = openDelegations(db)
  const resources = openResources(db, home, account.model.info)
  const research = openResearch(db, resources, account.model, delegations)
  const materials = openMaterials(db, home)
  const memory = openMemory(db, materials.isAvailable)
  const history = openHistory(db, { delegations, materials, research, memory })
  const chat = openChat(db, account.model, delegations, memory, history, undefined, {
    materials: {
      list: () => materials.forModel(),
      read: (id) => materials.readForModel(id),
      withheld: () => materials.withheld(),
    },
  })
  return { account, delegations, resources, research, materials, memory, history, chat }
}

test('历史工具与自动记忆跟随资料版本授权，换版和撤权后不回退，过期及其他范围不可见', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-recall-access-'))
  const db = openDatabase(home)
  try {
    const { history, materials, memory } = services(home, db)
    const input = { name: '合成资料', text: '青石地图 旧版' }
    const id = materials.create(input)
    const v1 = materials.list()[0]!.current!.id
    expect(materials.list()[0]!.current!.allowModel).toBe(true)
    const remember = (text: string, materialVersion?: string) => memory.consider({
      text, quote: text, source: 'user', scope: 'global', materialVersion,
    }).memory!
    const linked = remember('青石地图 早期偏好', v1)
    const query = () => history.ask({ question: '青石地图', auto: true, forModel: true }).evidence
    expect(query().map((r) => r.objectId).sort()).toEqual([id, linked.id].sort())
    expect(memory.contextForModel().memories.map((m) => m.id)).toContain(linked.id)
    const v2 = materials.update(id, { ...input, text: '青石地图 新版' })!
    expect(query()).toMatchObject([{ objectId: id, version: v2, snippet: '青石地图 新版' }])
    expect(memory.contextForModel().memories).toEqual([])
    expect(materials.revoke(v2)).toBe(true)
    expect(query()).toEqual([])
    const expired = remember('青石地图 短期偏好')
    db.prepare('UPDATE memories SET validUntil=?,expiresAt=? WHERE id=?').run(Date.now(), Date.now(), expired.id)
    const forgotten = remember('青石地图 遗忘偏好')
    expect(memory.forget(forgotten.id)).toBeTruthy()
    const scoped = memory.consider({
      text: '青石地图 委托偏好', quote: '青石地图', source: 'user', scope: 'delegation', delegation: randomUUID(),
    })
    expect(scoped.status).toBe('stored')
    expect(query()).toEqual([])
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('同分同时间的八条消息逆序写入后，自动历史仍按编号升序取前五条', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-recall-ties-'))
  const db = openDatabase(home)
  try {
    const { history } = services(home, db)
    const ids = Array.from({ length: 8 }, (_, n) => `00000000-0000-4000-8000-00000000000${n}`)
    const insert = db.prepare(`INSERT INTO turns(id,question,answer,state,kind,created)
      VALUES(?,'星海观测','相同内容','done','chat',1000)`)
    for (const id of [...ids].reverse()) insert.run(id)
    const result = history.ask({ question: '星海观测', auto: true })
    expect(result.evidence.map((item) => item.objectId)).toEqual(ids.slice(0, 5))
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('同名委托先返回候选选项而不在歧义下擅自指定', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-history-delegation-'))
  const db = openDatabase(home)
  const app = services(home, db)
  try {
    for (const source of ['alpha@v1', 'alpha@v2']) {
      const origin = randomUUID()
      db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, '请研究项目 ' + source + ' 的源码', Date.now())
      app.delegations.draft(origin, 'research', '请研究项目 ' + source + ' 的源码', '')
      const draft = app.delegations.list().find((item) => item.origin === origin)!
      app.delegations.confirm(draft.id, {
        ...draft.terms,
        goal: '分析工具调用',
        source,
        budget: 1,
      })
    }
    const ambiguous = app.history.ask({
      question: '分析工具调用的约定是什么？',
      temporal: 'now',
      auto: true,
    })
    expect(ambiguous.status).toBe('ambiguous')
    expect(ambiguous.choices).toHaveLength(2)
    expect(ambiguous.choices.map((item) => item.label).join('\n')).toContain('alpha@v1')
    expect(ambiguous.choices.map((item) => item.label).join('\n')).toContain('alpha@v2')
    expect(ambiguous.gap).toContain('未自动选择')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('撤权资料、仅本地资料与遗忘记忆在模型历史检索中不泄漏', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-history-filter-'))
  const db = openDatabase(home)
  const app = services(home, db)
  try {
    const localOnly = app.materials.create({
      name: '仅本地笔记',
      text: 'TOKEN_LOCAL_ONLY_MATERIAL',
      allowModel: false,
    })
    expect(localOnly).toBeTruthy()
    expect(
      JSON.stringify(
        app.history.ask({ question: 'TOKEN_LOCAL_ONLY_MATERIAL', auto: true, forModel: true }),
      ),
    ).not.toContain('TOKEN_LOCAL_ONLY_MATERIAL')

    const material = app.materials.create({
      name: '私密笔记',
      text: '只包含于资料的 TOKEN_REVOKED_MATERIAL',
    })
    const version = app.materials.list().find((item) => item.id === material)!.current!
    expect(
      JSON.stringify(
        app.history.ask({ question: 'TOKEN_REVOKED_MATERIAL', auto: true, forModel: true }),
      ),
    ).toContain('TOKEN_REVOKED_MATERIAL')

    expect(app.materials.revoke(version.id)).toBe(true)
    const revoked = app.history.ask({
      question: 'TOKEN_REVOKED_MATERIAL',
      temporal: 'now',
      auto: true,
      forModel: true,
    })
    expect(revoked.status).toBe('insufficient')
    expect(JSON.stringify(revoked)).not.toContain('TOKEN_REVOKED_MATERIAL')

    const remembered = app.memory.consider({
      text: '长期偏好：只关注 TOKEN_FORGOTTEN_MEMORY',
      quote: '以后我只关注 TOKEN_FORGOTTEN_MEMORY',
      source: 'user',
      scope: 'global',
    }).memory!
    const found = app.history.ask({
      question: 'TOKEN_FORGOTTEN_MEMORY',
      temporal: 'now',
      auto: true,
      forModel: true,
    })
    expect(found.status).toBe('related')
    expect(found.evidence).toMatchObject([{ kind: 'memory', objectId: remembered.id }])

    expect(app.memory.forget(remembered.id)).toBe(true)
    const afterForget = app.history.ask({
      question: 'TOKEN_FORGOTTEN_MEMORY',
      temporal: 'now',
      auto: true,
      forModel: true,
    })
    expect(afterForget.status).toBe('insufficient')
    expect(JSON.stringify(afterForget)).not.toContain('TOKEN_FORGOTTEN_MEMORY')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('研究报告自动检索支持授权核验，撤权后不再向模型泄露旧结论', async () => {
  const mock = await scriptedServer((results, raw) => {
    if (raw.includes('只回答用户问题')) return undefined
    const path = ['package-lock.json', 'alpha.ts', 'sdk.ts'][results.length]
    return path ? { name: 'read_source', args: { path, line: 1 } } : undefined
  })
  mock.answerFor = () =>
    '原结论：采用 Pi Core 架构。\n[应用] alpha.ts:2 runAgentLoop 调用研究循环\n[SDK] sdk.ts:1 runAgentLoop 调用 executeTool'
  vi.stubEnv('AIDE_MODEL_BASE', mock.base)
  vi.stubEnv('AIDE_CALL_MAX_USD', '0.20')
  const home = mkdtempSync(join(tmpdir(), 'aide-history-report-'))
  const db = openDatabase(home)
  const app = services(home, db)
  try {
    const origin = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, '请研究源码里的 Agent Loop', Date.now())
    app.delegations.draft(origin, 'research', '请研究源码里的 Agent Loop', '')
    const draft = app.delegations.list()[0]!
    app.delegations.confirm(draft.id, { ...draft.terms, source: 'report@1', budget: 2 })
    await app.account.model.verify({ key: 'sample', model: 'test' }, () => true)
    for (const [name, text] of [
      ['package-lock.json', '{"version":"1.0.0","entry":"ENTRY=alpha.ts"}'],
      ['alpha.ts', 'import {runAgentLoop} from "sdk" // ENTRY=sdk.ts\nrunAgentLoop()'],
      ['sdk.ts', 'export function runAgentLoop(){ executeTool() }'],
    ] as const)
      await app.resources.grant({
        delegation: draft.id,
        scope: 'once',
        model: true,
        recipient: app.account.model.info(),
        file: { name, text },
      })
    app.research.ready(
      draft.id,
      app.resources.list(draft.id).map((item) => item.id),
    )
    await app.research.scan()

    const beforeRevoke = app.history.ask({
      question: 'Pi Core 架构',
      auto: true,
      forModel: true,
    })
    expect(beforeRevoke.evidence.some((item) => item.kind === 'report')).toBe(true)
    expect(JSON.stringify(beforeRevoke)).toContain('采用 Pi Core 架构')

    const grant = app.resources.list(draft.id)[0]!
    expect(app.resources.revoke(grant.id)).toBe(true)
    const afterRevoke = app.history.ask({
      question: 'Pi Core 架构',
      auto: true,
      forModel: true,
    })
    expect(JSON.stringify(afterRevoke)).not.toContain('采用 Pi Core 架构')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
    mock.close()
    vi.unstubAllEnvs()
  }
})

test('只有泛词重合时不返回无关记忆，明确说明依据不足', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-history-gap-'))
  const db = openDatabase(home)
  const app = services(home, db)
  try {
    app.memory.consider({
      text: '长期偏好：只看上海岗位',
      quote: '以后我只看上海岗位',
      source: 'user',
      scope: 'global',
    })
    const answer = app.history.ask({
      question: '深圳岗位',
      temporal: 'now',
      auto: true,
    })
    expect(answer).toMatchObject({
      status: 'insufficient',
      evidence: [],
      gap: expect.stringContaining('未找到可核对来源'),
    })
    expect(answer.answer).not.toContain('上海')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('未确认委托草稿不被历史检索当作最终约定', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-history-draft-'))
  const db = openDatabase(home)
  const app = services(home, db)
  try {
    const origin = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(origin, '请研究项目 draft@1 的源码', Date.now())
    app.delegations.draft(origin, 'research', '请研究项目 draft@1 的源码', '')
    const draft = app.delegations.list().find((item) => item.origin === origin)!
    app.delegations.save(draft.id, { ...draft.terms, goal: '工具调用恢复方案' })
    const answer = app.history.ask({
      question: '工具调用恢复方案确认了吗？',
      temporal: 'now',
      auto: true,
    })
    expect(answer.status).toBe('insufficient')
    expect(answer.evidence.some((item) => item.objectId === draft.id)).toBe(false)
    expect(answer.choices).toEqual([])
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('自动历史检索排除临时交流记录', async () => {
  const mock = await scriptedServer(() => undefined)
  mock.answer = '临时答复'
  vi.stubEnv('AIDE_MODEL_BASE', mock.base)
  const home = mkdtempSync(join(tmpdir(), 'aide-history-derived-'))
  const db = openDatabase(home)
  const app = services(home, db)
  try {
    await app.account.model.verify({ key: 'sample', model: 'test' }, () => true)
    const tempId = randomUUID()
    expect(
      app.chat.ask({
        id: tempId,
        question: '临时话题 TEMP_HISTORY_ONLY',
        memoryDisabled: true,
      }),
    ).toBe(202)
    await expect.poll(() => app.chat.get(tempId)?.state).toBe('done')
    const temporary = app.history.ask({
      question: 'TEMP_HISTORY_ONLY',
      temporal: 'now',
      auto: true,
      forModel: true,
    })
    expect(temporary.status).toBe('insufficient')
    expect(JSON.stringify(temporary)).not.toContain('TEMP_HISTORY_ONLY')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
    mock.close()
    vi.unstubAllEnvs()
  }
})
