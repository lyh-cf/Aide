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
  const chat = openChat(db, account.model, delegations, memory, history)
  return { account, delegations, resources, research, materials, memory, history, chat }
}

test('历史问答按当时与现在区分旧建议和已否决决定，并持久化证据', async () => {
  const mock = await scriptedServer(() => undefined)
  mock.answer = '建议先采用 Pi Core，等故障恢复实验后再决定。'
  vi.stubEnv('AIDE_MODEL_BASE', mock.base)
  const home = mkdtempSync(join(tmpdir(), 'aide-history-message-'))
  const db = openDatabase(home)
  const app = services(home, db)
  try {
    await app.account.model.verify({ key: 'sample', model: 'test' }, () => true)
    const adviceId = randomUUID()
    expect(app.chat.ask({ id: adviceId, question: '怎么选型？' })).toBe(202)
    await expect.poll(() => app.chat.get(adviceId)?.state).toBe('done')
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(
      app.history.recordDecision({
        subjectKind: 'message',
        subjectId: adviceId,
        decision: 'rejected',
        note: '实验后改用 Pi Durable',
      }),
    ).toBe(true)

    const then = app.history.ask({
      question: '这条建议当时是什么？',
      reference: { kind: 'message', id: adviceId },
      temporal: 'then',
    })
    expect(then.status).toBe('resolved')
    expect(then.answer).toContain('建议先采用 Pi Core')
    expect(then.answer).not.toContain('已被否决')
    expect(then.evidence.some((item) => item.kind === 'decision')).toBe(false)

    const now = app.history.ask({
      question: '这条建议现在被否决了吗？',
      reference: { kind: 'message', id: adviceId },
      temporal: 'compare',
    })
    expect(now.status).toBe('resolved')
    expect(now.answer).toContain('已被否决')
    expect(now.answer).toContain('Pi Core')
    // 时间与界面其他地方一样写到分钟，不带秒；当时的内容写作“原话”
    expect(now.answer).toMatch(/^当时（\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}）的原话：/)
    expect(now.answer).toMatch(/现在（\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}）该建议已被否决，说明：实验后改用 Pi Durable。$/)
    expect(now.answer).not.toMatch(/\d{2}:\d{2}:\d{2}|这是一条建议或回答/)
    expect(then.answer).toMatch(/^当时（\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}）/)
    expect(now.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'decision',
          decision: 'rejected',
          snippet: expect.stringContaining('改用 Pi Durable'),
        }),
      ]),
    )

    const historyId = randomUUID()
    expect(
      app.chat.ask({
        id: historyId,
        question: '这条建议当时和现在分别是什么？',
        history: {
          reference: { kind: 'message', id: adviceId },
          temporal: 'compare',
        },
      }),
    ).toBe(202)
    const saved = app.chat.get(historyId)!
    expect(saved).toMatchObject({
      state: 'done',
      history: {
        status: 'resolved',
        temporal: 'compare',
        answer: expect.stringContaining('已被否决'),
      },
    })
    expect(saved.history?.evidence.length).toBeGreaterThanOrEqual(2)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
    mock.close()
    vi.unstubAllEnvs()
  }
})

test('用户本地查阅仅本地资料后，下一轮普通回答的请求不带这次查阅的原文', async () => {
  const mock = await scriptedServer(() => undefined)
  const home = mkdtempSync(join(tmpdir(), 'aide-local-recall-'))
  const db = openDatabase(home)
  try {
    vi.stubEnv('AIDE_MODEL_BASE', mock.base)
    const app = services(home, db)
    await app.account.model.verify({ key: 'sample', model: 'test' }, () => true)
    const id = app.materials.create({ name: '合成资料', text: 'LOCAL_NOTE_718', source: '粘贴', purpose: '回放', allowModel: false })
    const local = randomUUID()
    expect(app.chat.ask({ id: local, question: '查看本地原文', history: { reference: { kind: 'material', id }, temporal: 'now' } })).toBe(202)
    expect(app.chat.get(local)?.answer).toContain('LOCAL_NOTE_718')
    const next = randomUUID()
    expect(app.chat.ask({ id: next, question: '说一句问候' })).toBe(202)
    await expect.poll(() => app.chat.get(next)?.state).toBe('done')
    expect(mock.requests).toHaveLength(1)
    expect(mock.requests[0]).not.toContain('LOCAL_NOTE_718')
    expect(app.chat.get(local)?.answer).toContain('LOCAL_NOTE_718')
  } finally {
    db.close()
    mock.close()
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  }
})

test('历史工具与自动记忆跟随资料版本授权，换版和撤权后不回退，过期及其他范围不可见', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-recall-access-'))
  const db = openDatabase(home)
  try {
    const { history, materials, memory } = services(home, db)
    const input = { name: '合成资料', text: '青石地图 旧版', source: '粘贴', purpose: '回放', allowModel: true }
    const id = materials.create(input)
    const v1 = materials.list()[0]!.current!.id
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
    expect(history.ask({ question: '当时', reference: { kind: 'material', id, version: v1 }, temporal: 'then' }).answer).toContain('旧版')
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

test('同名委托先要求确认，显式引用按约定版本回答当时与现在的结构化条件', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-history-delegation-'))
  const db = openDatabase(home)
  const app = services(home, db)
  try {
    const ids: string[] = []
    for (const source of ['alpha@v1', 'alpha@v2']) {
      const origin = randomUUID()
      app.delegations.propose({ id: origin, question: '请研究项目 ' + source + ' 的源码' })
      const draft = app.delegations.list().find((item) => item.origin === origin)!
      app.delegations.confirm(draft.id, {
        ...draft.terms,
        goal: '分析工具调用',
        source,
        budget: 1,
      })
      ids.push(draft.id)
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

    const target = app.delegations.list().find((item) => item.id === ids[0])!
    const revised = {
      ...target.terms,
      goal: '只分析工具调用的中断恢复',
      budget: 5,
    }
    app.delegations.proposeRevision(target.id, revised)
    const pending = app.delegations.list().find((item) => item.id === target.id)!.pending!
    app.delegations.confirmRevision(target.id, pending.id)
    app.delegations.applyRevision(target.id)

    const compare = app.history.ask({
      question: '目标和预算在当时和现在是什么？',
      reference: { kind: 'delegation', id: target.id, version: '1' },
      temporal: 'compare',
    })
    expect(compare.status).toBe('resolved')
    expect(compare.evidence.map((item) => item.version)).toEqual(['1', '2'])
    expect(compare.answer).toContain('分析工具调用')
    expect(compare.answer).toContain('只分析工具调用的中断恢复')
    expect(compare.answer).toContain('1')
    expect(compare.answer).toContain('5')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('撤权资料和遗忘记忆在搜索、引用与重建索引后都不再泄漏', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-history-filter-'))
  const db = openDatabase(home)
  const app = services(home, db)
  try {
    const material = app.materials.create({
      name: '私密笔记',
      text: '只包含于资料的 TOKEN_REVOKED_MATERIAL',
      source: '粘贴',
      purpose: '历史测试',
      allowModel: true,
    })
    const version = app.materials.list().find((item) => item.id === material)!.current!
    const beforeRevoke = app.history.ask({
      question: '资料写了什么？',
      reference: { kind: 'material', id: material, version: version.id },
      temporal: 'then',
    })
    expect(beforeRevoke.status).toBe('resolved')
    expect(JSON.stringify(beforeRevoke)).toContain('TOKEN_REVOKED_MATERIAL')

    expect(app.materials.revoke(version.id)).toBe(true)
    expect(
      app.history
        .references()
        .find((item) => item.reference.kind === 'material' && item.reference.version === version.id),
    ).toMatchObject({ available: false })
    const revoked = app.history.ask({
      question: '资料写了什么？',
      reference: { kind: 'material', id: material, version: version.id },
      temporal: 'then',
    })
    expect(revoked).toMatchObject({
      status: 'unavailable',
      gap: expect.stringContaining('撤权'),
    })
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
    })
    expect(found.status).toBe('related')
    expect(found.evidence).toMatchObject([{ kind: 'memory', objectId: remembered.id }])
    expect(JSON.stringify(found)).toContain('TOKEN_FORGOTTEN_MEMORY')

    expect(app.memory.forget(remembered.id)).toBe(true)
    expect(app.history.rebuild()).toMatchObject({
      strategy: 'structured-keyword',
      indexed: 0,
    })
    const rebuilt = app.history.ask({
      question: 'TOKEN_FORGOTTEN_MEMORY',
      temporal: 'now',
      auto: true,
    })
    expect(rebuilt.status).toBe('insufficient')
    expect(JSON.stringify(rebuilt)).not.toContain('TOKEN_FORGOTTEN_MEMORY')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('报告引用绑定确切版本并对比后来修订，撤权后不再泄露旧结论', async () => {
  const mock = await scriptedServer((results, raw) => {
    if (raw.includes('只回答用户问题')) return undefined
    const path = ['package-lock.json', 'alpha.ts', 'sdk.ts'][results.length]
    return path ? { name: 'read_source', args: { path, line: 1 } } : undefined
  })
  mock.answerFor = (raw) =>
    raw.includes('改成 Pi Durable')
      ? '修正结论：采用 Pi Durable。\n[应用] alpha.ts:2 runAgentLoop 调用研究循环\n[SDK] sdk.ts:1 runAgentLoop 调用 executeTool'
      : '原结论：采用 Pi Core。\n[应用] alpha.ts:2 runAgentLoop 调用研究循环\n[SDK] sdk.ts:1 runAgentLoop 调用 executeTool'
  vi.stubEnv('AIDE_MODEL_BASE', mock.base)
  vi.stubEnv('AIDE_CALL_MAX_USD', '0.20')
  const home = mkdtempSync(join(tmpdir(), 'aide-history-report-'))
  const db = openDatabase(home)
  const app = services(home, db)
  try {
    app.delegations.propose({ id: randomUUID(), question: '请研究源码里的 Agent Loop' })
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
    const v1 = app.research.report(draft.id)!
    expect(
      app.research.rework(
        draft.id,
        v1.id,
        '原结论',
        '改成 Pi Durable',
        'original',
      ),
    ).toMatchObject({ status: 202 })
    await app.research.scan()
    const v2 = app.research.report(draft.id)!
    expect(v2.id).not.toBe(v1.id)

    expect(app.history.references()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reference: { kind: 'report', id: draft.id, version: v1.id },
          available: true,
        }),
        expect.objectContaining({
          reference: { kind: 'report', id: draft.id, version: v2.id },
          available: true,
        }),
      ]),
    )
    const compare = app.history.ask({
      question: '报告结论当时和现在是什么？',
      reference: { kind: 'report', id: draft.id, version: v1.id },
      temporal: 'compare',
    })
    expect(compare.status).toBe('resolved')
    expect(compare.evidence.map((item) => item.version)).toEqual([v1.id, v2.id])
    expect(compare.answer).toContain('Pi Core')
    expect(compare.answer).toContain('Pi Durable')

    const grant = app.resources.list(draft.id)[0]!
    expect(app.resources.revoke(grant.id)).toBe(true)
    const revoked = app.history.ask({
      question: '报告结论是什么？',
      reference: { kind: 'report', id: draft.id, version: v1.id },
      temporal: 'then',
    })
    expect(revoked.status).toBe('unavailable')
    expect(JSON.stringify(revoked)).not.toContain('采用 Pi Core')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
    mock.close()
    vi.unstubAllEnvs()
  }
})

test('自动查找可复制的回答保留来源片段与决定归属，不将另一条的决定套给首条', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-history-related-'))
  const db = openDatabase(home)
  try {
    const app = services(home, db)
    const first = randomUUID(), second = randomUUID()
    const add = db.prepare(`INSERT INTO turns(id,question,answer,state,created) VALUES(?,?,?,'done',?)`)
    add.run(first, '石桥施工方案', '暂时只讨论过工期', 2000)
    add.run(second, '石桥施工方案的展板', '改用蓝色', 1000)
    app.history.recordDecision({ subjectKind: 'message', subjectId: second, decision: 'accepted', note: '仅展板' })
    const result = app.history.ask({ question: '石桥施工方案', auto: true })
    expect(result.status).toBe('related')
    expect(result.evidence).toMatchObject([{ objectId: first, decision: null }, { objectId: second, decision: 'accepted' }])
    expect(result.answer).toContain('暂时只讨论过工期')
    expect(result.answer).not.toContain('已采纳')
    expect(result.gap).toContain('相关记录未必包含你问的细节')
    const direct = app.history.ask({ question: '这条建议采纳了吗', reference: { kind: 'message', id: second } })
    expect(direct.status).toBe('resolved')
    expect(direct.answer).toContain('已被采纳')
    expect(direct.answer).toContain('仅展板')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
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

test('未确认委托草稿不被历史问答当作最终约定', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-history-draft-'))
  const db = openDatabase(home)
  const app = services(home, db)
  try {
    const origin = randomUUID()
    app.delegations.propose({ id: origin, question: '请研究项目 draft@1 的源码' })
    const draft = app.delegations.list().find((item) => item.origin === origin)!
    app.delegations.save(draft.id, { ...draft.terms, goal: '工具调用恢复方案' })
    const answer = app.history.ask({
      question: '工具调用恢复方案确认了吗？',
      temporal: 'now',
      auto: true,
    })
    expect(answer.status).toBe('insufficient')
    expect(answer.gap).toContain('没有可核验的最终决定')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('自动历史检索排除临时交流与派生历史回答，遗忘和撤权后不回显', async () => {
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
    })
    expect(temporary.status).toBe('insufficient')
    expect(JSON.stringify(temporary)).not.toContain('TEMP_HISTORY_ONLY')
    expect(
      app.history.ask({
        question: '这条临时消息是什么？',
        reference: { kind: 'message', id: tempId },
        temporal: 'now',
      }).status,
    ).toBe('resolved')

    const material = app.materials.create({
      name: '撤权回归',
      text: 'REVOKE_HISTORY_ONLY',
      source: '粘贴',
      purpose: '测试',
      allowModel: true,
    })
    const version = app.materials
      .list()
      .find((item) => item.id === material)!.current!
    expect(
      app.history.ask({
        question: 'REVOKE_HISTORY_ONLY',
        temporal: 'now',
        auto: true,
      }).status,
    ).toBe('related')
    expect(
      app.chat.ask({
        id: randomUUID(),
        question: 'REVOKE_HISTORY_ONLY',
        history: { auto: true, temporal: 'now' },
      }),
    ).toBe(202)
    expect(app.materials.revoke(version.id)).toBe(true)
    app.history.rebuild()
    const revoked = app.history.ask({
      question: 'REVOKE_HISTORY_ONLY',
      temporal: 'now',
      auto: true,
    })
    expect(revoked.status).toBe('insufficient')
    expect(JSON.stringify(revoked)).not.toContain('REVOKE_HISTORY_ONLY')

    const remembered = app.memory.consider({
      text: '长期偏好 FORGET_HISTORY_ONLY',
      quote: '以后记住 FORGET_HISTORY_ONLY',
      source: 'user',
      scope: 'global',
    }).memory!
    expect(
      app.history.ask({
        question: 'FORGET_HISTORY_ONLY',
        temporal: 'now',
        auto: true,
      }).status,
    ).toBe('related')
    expect(
      app.chat.ask({
        id: randomUUID(),
        question: 'FORGET_HISTORY_ONLY',
        history: { auto: true, temporal: 'now' },
      }),
    ).toBe(202)
    expect(app.memory.forget(remembered.id)).toBe(true)
    app.history.rebuild()
    const forgotten = app.history.ask({
      question: 'FORGET_HISTORY_ONLY',
      temporal: 'now',
      auto: true,
    })
    expect(forgotten.status).toBe('insufficient')
    expect(JSON.stringify(forgotten)).not.toContain('FORGET_HISTORY_ONLY')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
    mock.close()
    vi.unstubAllEnvs()
  }
})
