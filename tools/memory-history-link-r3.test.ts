import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openLedgers, openMemory } from '../apps/server/src/modules/memory/index.js'
import { memoryRetrievalTools } from '../apps/server/src/modules/chat/memory-retrieval-tools.js'
import { renderMemoryLine } from '../apps/server/src/modules/chat/memory-context.js'
import { ParentSources } from '../apps/server/src/modules/chat/parent-sources.js'
import { createChatRuntime } from '../apps/server/src/modules/chat/runtime.js'
import { createTurnTaint } from '../apps/server/src/modules/chat/taint-lock.js'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function setup(nowRef = { at: 1_780_000_000_000 }) {
  const home = mkdtempSync(join(tmpdir(), 'aide-r3-c3-'))
  dirs.push(home)
  const db = openDatabase(join(home, 'aide.sqlite'))
  const clock = () => nowRef.at
  const account = openAccount(home, db)
  const delegations = openDelegations(db)
  const memory = openMemory(db, { home, clock })
  const ledger = openLedgers(db, { topic: 1 }, () => [], clock)
  const runtime = createChatRuntime(db, account.model, delegations, memory, undefined, { home, clock })
  return { db, home, memory, ledger, runtime, clock, nowRef }
}

describe('Round 3 C3: Active memory supersession history navigation & zero leakage', () => {
  test('include_history=false emits leak-free hint; include_history=true attaches 1-hop predecessor within strict limit=1, preserves ParentSources fork reuse, and never cites budget-dropped rows', async () => {
    const { db, memory, ledger, runtime, clock, nowRef } = setup()
    const oldRes = memory.consider({
      text: '个人小项目后端数据库默认用 PostgreSQL 15',
      quote: '个人小项目后端数据库默认用 PostgreSQL 15',
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'work',
      topicKey: 'work:small_db',
      importance: 7,
    })
    if (!oldRes.memory) throw Error('expected created oldRes')
    nowRef.at += 86_400_000
    const newRes = memory.consider({
      text: '个人小项目后端数据库统一改用 SQLite 3',
      quote: '个人小项目后端数据库统一改用 SQLite 3',
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'work',
      topicKey: 'work:small_db',
      supersedes: oldRes.memory.id,
      importance: 7,
    })
    if (!newRes.memory) throw Error('expected created newRes')

    // renderMemoryLine must stay untouched (frozen system prompt byte stability!)
    const renderedPinned = renderMemoryLine(newRes.memory, clock()).line
    expect(renderedPinned).not.toContain('存在可核查的取代历史')
    expect(renderedPinned).not.toContain('PostgreSQL')

    const cited: string[] = []
    const sources = new ParentSources()
    const tools = memoryRetrievalTools(memory, ledger, {}, createTurnTaint(), clock, 'foreground', (row) => {
      cited.push(row.id)
      sources.memories = [...sources.memories, renderMemoryLine(row, clock())]
    })
    const search = tools.find((t) => t.name === 'memory_search')!

    // 1. include_history=false: current record + neutral hint ONLY
    const activeOnly = await search.execute({ query: 'SQLite 3', category: 'work' }, new AbortController().signal)
    expect(activeOnly).toContain('SQLite 3')
    expect(activeOnly).toContain('存在可核查的取代历史')
    expect(activeOnly).not.toContain('PostgreSQL')
    expect(activeOnly).not.toContain(oldRes.memory.id)

    // 2. include_history=true: attaches 1-hop predecessor AND ParentSources.available() stays TRUE for cache fork reuse (P2-7)!
    const originTurn = '99999999-9999-4999-8999-999999999901'
    db.prepare(`INSERT INTO turns(id,question,answer,state,topic,kind,created,memoryDisabled) VALUES(?,'q','a','done',1,'chat',?,0)`).run(originTurn, nowRef.at)
    const withHist = await search.execute({ query: 'SQLite 3', category: 'work', include_history: true, limit: 5 }, new AbortController().signal)
    expect(withHist).toContain('SQLite 3')
    expect(withHist).toContain('PostgreSQL 15')
    expect(withHist).toContain(`已被 ${newRes.memory.id} 取代`)
    expect(sources.available(runtime, 1, originTurn, clock())).toBe(true)

    // If the historical predecessor is subsequently forgotten, ParentSources.available() MUST flip to false!
    memory.forget(oldRes.memory.id)
    expect(sources.available(runtime, 1, originTurn, clock())).toBe(false)

    // Superseded AND already-expired historical row cited via include_history=true MUST still keep ParentSources.available() === true!
    const expSupOld = memory.consider({
      text: '短期旧排期：周五上午十点复盘',
      quote: '短期旧排期：周五上午十点复盘',
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'schedule',
      topicKey: 'schedule:weekly_review',
      validUntil: nowRef.at + 10_000,
    }).memory!
    nowRef.at += 20_000
    memory.consider({
      text: '最新排期：周四下午三点复盘',
      quote: '最新排期：周四下午三点复盘',
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'schedule',
      topicKey: 'schedule:weekly_review',
      supersedes: expSupOld.id,
    })
    const expSources = new ParentSources()
    const expTools = memoryRetrievalTools(memory, ledger, {}, createTurnTaint(), clock, 'foreground', (row) => {
      expSources.memories = [...expSources.memories, renderMemoryLine(row, clock())]
    })
    const expSearch = expTools.find((t) => t.name === 'memory_search')!
    const expOut = await expSearch.execute({ query: '周四下午三点复盘', category: 'schedule', include_history: true }, new AbortController().signal)
    expect(expOut).toContain(expSupOld.id)
    expect(expSources.available(runtime, 1, originTurn, clock())).toBe(true)

    // 3. P2-7 budget-before-cite: oversized predecessor exceeding 3200-char budget must NOT trigger cite()!
    const longOld = memory.consider({
      text: '超长旧方案约束：' + '甲'.repeat(1700),
      quote: '超长旧方案约束：' + '甲'.repeat(1700),
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'learning',
      topicKey: 'learning:long_doc',
    }).memory!
    nowRef.at += 1000
    const longNew = memory.consider({
      text: '超长新方案约束：' + '乙'.repeat(1700),
      quote: '超长新方案约束：' + '乙'.repeat(1700),
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'learning',
      topicKey: 'learning:long_doc',
      supersedes: longOld.id,
    }).memory!
    const budgetCited: string[] = []
    const budgetTools = memoryRetrievalTools(memory, ledger, {}, createTurnTaint(), clock, 'foreground', (row) => budgetCited.push(row.id))
    const budgetSearch = budgetTools.find((t) => t.name === 'memory_search')!
    const budgetOut = await budgetSearch.execute({ query: '超长新方案约束', category: 'learning', include_history: true, limit: 5 }, new AbortController().signal)
    expect(budgetOut).toContain(longNew.id)
    expect(budgetOut).not.toContain(longOld.id)
    expect(budgetCited).toContain(longNew.id)
    expect(budgetCited).not.toContain(longOld.id)

    // 4. Strict limit=1: never overflows to 2 memory lines, appends limit hint
    const limOld = memory.consider({
      text: '旧前端框架用 Vue 2',
      quote: '旧前端框架用 Vue 2',
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'work',
      topicKey: 'work:frontend',
    }).memory!
    nowRef.at += 1000
    memory.consider({
      text: '新前端框架用 React 19',
      quote: '新前端框架用 React 19',
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'work',
      topicKey: 'work:frontend',
      supersedes: limOld.id,
    })
    const lim1 = await search.execute({ query: 'React 19', category: 'work', include_history: true, limit: 1 }, new AbortController().signal)
    expect(lim1).toContain('React 19')
    expect(lim1).not.toContain('Vue 2')
    expect(lim1).toContain('已达 limit=1 上限')

    // 5. Codex v3 P2-A: Active primary rows MUST NEVER be crowded out by predecessors of earlier rows,
    // and orphan predecessors of budget-dropped rows MUST NEVER be emitted!
    const pA_old = memory.consider({
      text: '预算优先级测试 旧方案A：' + '旧'.repeat(900),
      quote: '预算优先级测试 旧方案A：' + '旧'.repeat(900),
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'other',
      topicKey: 'other:prio_a',
    }).memory!
    const pB_old = memory.consider({
      text: '预算优先级测试 旧方案B：' + '老'.repeat(500),
      quote: '预算优先级测试 旧方案B：' + '老'.repeat(500),
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'other',
      topicKey: 'other:prio_b',
    }).memory!
    nowRef.at += 2000
    const pA_new = memory.consider({
      text: '预算优先级测试 现行方案A：' + '甲'.repeat(1100),
      quote: '预算优先级测试 现行方案A：' + '甲'.repeat(1100),
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'other',
      topicKey: 'other:prio_a',
      supersedes: pA_old.id,
    }).memory!
    const pB_new = memory.consider({
      text: '预算优先级测试 现行方案B：' + '乙'.repeat(1300),
      quote: '预算优先级测试 现行方案B：' + '乙'.repeat(1300),
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'other',
      topicKey: 'other:prio_b',
      supersedes: pB_old.id,
    }).memory!
    const prioOut = await search.execute({ query: '预算优先级测试 现行方案', category: 'other', include_history: true, limit: 5 }, new AbortController().signal)
    expect(prioOut).toContain(pA_new.id)
    expect(prioOut).toContain(pB_new.id)

    // 6. Codex v4 #14: When rerank scores [Active A: 0.99, Old A: 0.98, Active B: 0.97] at limit=2,
    // Active B MUST NOT be dropped in favor of superseded Old A!
    const rA_old = memory.consider({
      text: '云排优测旧甲：旧方案内容',
      quote: '云排优测旧甲：旧方案内容',
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'comms',
      topicKey: 'comms:rr_a',
    }).memory!
    nowRef.at += 1000
    const rA_new = memory.consider({
      text: '云排优测现行甲：新方案内容',
      quote: '云排优测现行甲：新方案内容',
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'comms',
      topicKey: 'comms:rr_a',
      supersedes: rA_old.id,
    }).memory!
    const rB_new = memory.consider({
      text: '云排优测现行乙：另一条活跃方案',
      quote: '云排优测现行乙：另一条活跃方案',
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'comms',
      topicKey: 'comms:rr_b',
    }).memory!
    const rrTools = memoryRetrievalTools(memory, ledger, {}, createTurnTaint(), clock, 'foreground', undefined, async (_q, docs) => ({
      ok: true,
      threshold: 0.1,
      scores: docs.map((d) => (d.includes('现行甲') ? 0.99 : d.includes('旧甲') ? 0.98 : d.includes('现行乙') ? 0.97 : 0.05)),
    }))
    const rrSearch = rrTools.find((t) => t.name === 'memory_search')!
    const rrOut = await rrSearch.execute({ query: '云排优测 方案', category: 'comms', include_history: true, limit: 2 }, new AbortController().signal)
    expect(rrOut).toContain(rA_new.id)
    expect(rrOut).toContain(rB_new.id)
    expect(rrOut).not.toContain(rA_old.id)

    // 7. Codex v5 #7: Stage-1 recall (without rerank) under 10 high-scoring superseded records + 2 active records at limit=2
    // MUST still return both active rows first!
    for (let i = 0; i < 10; i++) {
      const oldRow = memory.consider({
        text: `阶段一优测 核心主题 历史旧版${i}`,
        quote: `阶段一优测 核心主题 历史旧版${i}`,
        source: 'user',
        tier: 'core',
        origin: 'owner',
        category: 'device_home',
        topicKey: `device_home:s1_${i}`,
      }).memory!
      nowRef.at += 100
      memory.consider({
        text: `不相关归档占位${i}`,
        quote: `不相关归档占位${i}`,
        source: 'user',
        tier: 'core',
        origin: 'owner',
        category: 'device_home',
        topicKey: `device_home:s1_${i}`,
        supersedes: oldRow.id,
      })
    }
    const s1ActA = memory.consider({
      text: '阶段一优测 核心主题 现行甲',
      quote: '阶段一优测 核心主题 现行甲',
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'device_home',
      topicKey: 'device_home:s1_act_a',
    }).memory!
    const s1ActB = memory.consider({
      text: '阶段一优测 核心主题 现行乙',
      quote: '阶段一优测 核心主题 现行乙',
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'device_home',
      topicKey: 'device_home:s1_act_b',
    }).memory!
    const s1Out = await search.execute({ query: '阶段一优测 核心主题', category: 'device_home', include_history: true, limit: 2 }, new AbortController().signal)
    expect(s1Out).toContain(s1ActA.id)
    expect(s1Out).toContain(s1ActB.id)

    // 8. Codex v6-v7 P2: If active successor is dropped by budget at Stage 1 (520-char active) OR Stage 2 (220-char + fence),
    // its superseded predecessor MUST NOT be emitted as an orphan!
    for (const [idx, actLen] of [220, 520].entries()) {
      const cat = idx === 0 ? 'lifestyle' : 'travel'
      const tag = `围栏预算${idx}`
      const orpOld = memory.consider({ text: `${tag} 早期`, quote: `${tag} 早期`, source: 'user', tier: 'core', origin: 'owner', category: cat, topicKey: `${cat}:orf${idx}`, importance: 1 }).memory!
      nowRef.at += 500
      const orpNew = memory.consider({ text: `${tag} 现行` + '甲'.repeat(actLen), quote: `${tag} 现行` + '甲'.repeat(actLen), source: 'user', tier: 'core', origin: 'owner', category: cat, topicKey: `${cat}:orf${idx}`, supersedes: orpOld.id, importance: 1 }).memory!
      for (const ch of ['甲', '乙', '丙', '丁']) {
        memory.consider({ text: `${tag} 外部` + ch.repeat(1390), quote: `${tag} 外部` + ch.repeat(1390), source: 'model', tier: 'episodic', origin: 'external_untrusted', category: cat, importance: 10 })
      }
      const orpTools = memoryRetrievalTools(memory, ledger, {}, createTurnTaint(), clock, 'foreground', undefined, async (_q, docs) => ({
        ok: true,
        threshold: 0.2,
        scores: docs.map((d) => (d.includes('外部') ? 0.95 : d.includes('现行') ? 0.9 : 0.85)),
      }))
      const orpOut = String(await orpTools.find((t) => t.name === 'memory_search')!.execute({ query: tag, category: cat, include_history: true, limit: 6 }, new AbortController().signal))
      expect(orpOut).not.toContain(orpNew.id)
      expect(orpOut).not.toContain(orpOld.id)
    }
  })

  test('zero leakage of forgotten, physically deleted, incognito, future validFrom, and stale-synthesis predecessors; post-rerank live re-verification falls back cleanly at limit=1 (P2-8)', async () => {
    const { db, memory, ledger, clock, nowRef } = setup()
    const tools = memoryRetrievalTools(memory, ledger, {}, createTurnTaint(), clock, 'foreground')
    const search = tools.find((t) => t.name === 'memory_search')!

    // Case A: Forgotten predecessor
    const forgottenOld = memory.consider({
      text: '以前习惯用 Vim 写笔记',
      quote: '以前习惯用 Vim 写笔记',
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'work',
      topicKey: 'work:notes_editor',
      importance: 7,
    }).memory!
    nowRef.at += 86_400_000
    const activeNew = memory.consider({
      text: '现在统一用 Obsidian 写笔记',
      quote: '现在统一用 Obsidian 写笔记',
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'work',
      topicKey: 'work:notes_editor',
      supersedes: forgottenOld.id,
      importance: 7,
    }).memory!
    memory.forget(forgottenOld.id)
    const out1 = await search.execute({ query: 'Obsidian 写笔记', category: 'work' }, new AbortController().signal)
    expect(out1).toContain('Obsidian')
    expect(out1).not.toContain('存在可核查的取代历史')
    expect(await search.execute({ query: 'Obsidian 写笔记', category: 'work', include_history: true }, new AbortController().signal)).not.toContain('Vim')

    // Case B: Physically deleted predecessor
    const deletedOld = memory.consider({
      text: '以前用 Subversion 管理代码',
      quote: '以前用 Subversion 管理代码',
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'work',
      topicKey: 'work:vcs',
    }).memory!
    nowRef.at += 1000
    memory.consider({
      text: '现在统一用 Git 管理代码',
      quote: '现在统一用 Git 管理代码',
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'work',
      topicKey: 'work:vcs',
      supersedes: deletedOld.id,
    })
    db.prepare('DELETE FROM memories WHERE id=?').run(deletedOld.id)
    const outDel = await search.execute({ query: 'Git 管理代码', category: 'work' }, new AbortController().signal)
    expect(outDel).toContain('Git')
    expect(outDel).not.toContain('存在可核查的取代历史')

    // Case C: Incognito-sourced predecessor
    const incTurnId = '44444444-4444-4444-8444-444444444401'
    db.prepare(`INSERT INTO turns(id,question,answer,state,topic,kind,created,memoryDisabled) VALUES(?,'曾用旧浏览器 Firefox 调试','好','done',1,'chat',?,0)`).run(incTurnId, nowRef.at)
    const incOld = memory.consider({
      text: '曾用旧浏览器 Firefox 调试',
      quote: '曾用旧浏览器 Firefox 调试',
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'work',
      sourceTurn: incTurnId,
      topicKey: 'work:browser_dev',
    }).memory!
    nowRef.at += 10_000
    memory.consider({
      text: '现在用 Chrome DevTools 调试',
      quote: '现在用 Chrome DevTools 调试',
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'work',
      topicKey: 'work:browser_dev',
      supersedes: incOld.id,
    })
    db.prepare('UPDATE turns SET memoryDisabled=1 WHERE id=?').run(incTurnId)
    const out2 = await search.execute({ query: 'Chrome DevTools 调试', category: 'work' }, new AbortController().signal)
    expect(out2).toContain('Chrome DevTools')
    expect(out2).not.toContain('存在可核查的取代历史')

    // Case D: Future validFrom predecessor
    const futOld = memory.consider({
      text: '旧云厂商用 Azure 集群',
      quote: '旧云厂商用 Azure 集群',
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'work',
      topicKey: 'work:cloud',
    }).memory!
    nowRef.at += 1000
    memory.consider({
      text: '现云厂商用 Flyio 集群',
      quote: '现云厂商用 Flyio 集群',
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'work',
      topicKey: 'work:cloud',
      supersedes: futOld.id,
    })
    db.prepare('UPDATE memories SET validFrom=? WHERE id=?').run(nowRef.at + 86_400_000, futOld.id)
    const outFut = await search.execute({ query: 'Flyio 集群', category: 'work' }, new AbortController().signal)
    expect(outFut).toContain('Flyio')
    expect(outFut).not.toContain('存在可核查的取代历史')

    // Case E: Stale synthesis predecessor (STALE_SYNTHESIS_SQL)
    const supportEp = memory.consider({
      text: '支撑情景：周末常喝冷萃美式',
      quote: '支撑情景：周末常喝冷萃美式',
      source: 'user',
      tier: 'episodic',
      origin: 'owner',
      category: 'diet',
    }).memory!
    const staleSynth = memory.consider({
      text: '归纳习惯：偏爱冷萃美式咖啡',
      quote: '归纳习惯：偏爱冷萃美式咖啡',
      source: 'user',
      tier: 'core',
      origin: 'assistant_inferred',
      category: 'diet',
      topicKey: 'diet:coffee_style',
    }).memory!
    db.prepare(
      `INSERT INTO memory_evidence(id,memory_id,source_kind,source_id,source_rev,role,quote,created_at)
       VALUES('55555555-5555-4555-8555-555555555501',?,'memory',?,1,'synthesis_support','周末常喝冷萃美式',?)`,
    ).run(staleSynth.id, supportEp.id, nowRef.at)
    nowRef.at += 1000
    memory.consider({
      text: '现在咖啡只喝热手冲耶加雪菲',
      quote: '现在咖啡只喝热手冲耶加雪菲',
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'diet',
      topicKey: 'diet:coffee_style',
      supersedes: staleSynth.id,
    })
    memory.forget(supportEp.id)
    const outStale = await search.execute({ query: '热手冲耶加雪菲', category: 'diet' }, new AbortController().signal)
    expect(outStale).toContain('热手冲耶加雪菲')
    expect(outStale).not.toContain('存在可核查的取代历史')

    // Case F: Superseded row whose successor was forgotten must NOT leak forgotten successor ID
    const keptOld = memory.consider({
      text: '早期习惯用 Trello 排期',
      quote: '早期习惯用 Trello 排期',
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'work',
      topicKey: 'work:planner',
    }).memory!
    nowRef.at += 10_000
    const forgottenSucc = memory.consider({
      text: '后来改用 Linear 排期',
      quote: '后来改用 Linear 排期',
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'work',
      topicKey: 'work:planner',
      supersedes: keptOld.id,
    }).memory!
    memory.forget(forgottenSucc.id)
    const out3 = await search.execute({ query: 'Trello 排期', category: 'work', include_history: true }, new AbortController().signal)
    expect(out3).toContain('Trello')
    expect(out3).toContain('[已取代历史记录]')
    expect(out3).not.toContain(forgottenSucc.id)

    // Case G (P2-8): Post-rerank live re-verification at limit=1 falls back to #2 candidate when #1 is edited/forgotten mid-flight!
    const backupNote = memory.consider({
      text: '写笔记时 Obsidian 插件只装 Dataview',
      quote: '写笔记时 Obsidian 插件只装 Dataview',
      source: 'user',
      tier: 'core',
      origin: 'owner',
      category: 'work',
      topicKey: 'work:obsidian_plugin',
      importance: 6,
    }).memory!
    const rerankTools = memoryRetrievalTools(
      memory,
      ledger,
      {},
      createTurnTaint(),
      clock,
      'foreground',
      undefined,
      async (_q, docs) => {
        memory.forget(activeNew.id)
        return {
          ok: true as const,
          scores: docs.map((d) => (d.includes('统一用 Obsidian') ? 0.99 : 0.93)),
          threshold: 0.2,
        }
      },
    )
    const rerankSearch = rerankTools.find((t) => t.name === 'memory_search')!
    const fallbackOut = await rerankSearch.execute({ query: 'Obsidian 写笔记', category: 'work', limit: 1 }, new AbortController().signal)
    expect(fallbackOut).not.toContain('统一用 Obsidian')
    expect(fallbackOut).toContain(backupNote.id)
    expect(fallbackOut).toContain('Dataview')
  })
})
