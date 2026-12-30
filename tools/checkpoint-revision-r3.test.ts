import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { runStage2TopicCompaction } from '../apps/server/src/modules/chat/compaction.js'
import {
  annotatePriorSummaryForCompactor,
  buildNextCheckpointState,
  buildNextCheckpointStateWithDelta,
  emptyCheckpointState,
  loadLatestEpoch,
  parseCheckpointState,
} from '../apps/server/src/modules/chat/checkpoint-state.js'
import { mergeCheckpointQuotes } from '../apps/server/src/modules/chat/checkpoint-quotes.js'
import { isQuoteContradictedByActive } from '../apps/server/src/modules/chat/checkpoint-delta.js'
import { formatAnchorLines, mergeAnchors, extractAnchors } from '../apps/server/src/modules/chat/anchors.js'
import type { SummaryTurn } from '../apps/server/src/modules/chat/checkpoint-request.js'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function turn(id: string, question: string, answer = '收到'): SummaryTurn {
  return { id, question, answer, kind: 'chat', tainted: 0, historyTainted: 0, memoryDisabled: 0, secretBlocked: 0 }
}

describe('Round 3 C2: CheckpointState v2 revision protocol, non-resurrection & quote precedence', () => {
  test('full 7-epoch lifecycle: 5000 -> 9200 -> cancel -> 3 quiet gens (no resurrection) -> explicit owner re-enable', () => {
    const e1 = buildNextCheckpointStateWithDelta(emptyCheckpointState(), {
      epochNo: 1,
      goals: ['年度团建筹备 FALCON-819'],
      constraints: ['初始总预算上限 5000 元', '绝对不要选凌晨红眼航班', '酒店必须带游泳池'],
      turnsToCompact: [
        turn('t1', '启动 FALCON-819，初始总预算上限 5000 元，绝对不要选凌晨红眼航班，酒店必须带游泳池'),
      ],
    })
    const budgetItem = e1.state.items.find((i) => i.text.includes('5000'))!
    const poolItem = e1.state.items.find((i) => i.text.includes('游泳池'))!
    const flightItem = e1.state.items.find((i) => i.text.includes('红眼航班'))!
    expect(e1.state.version).toBe(2)

    const priorMd = [
      '## 1. 当前目标与待办',
      '- 年度团建筹备 FALCON-819',
      '## 2. 已确认结论与约束',
      '- 初始总预算上限 5000 元',
      '- 绝对不要选凌晨红眼航班',
      '- 酒店必须带游泳池',
    ].join('\n')
    const annotated = annotatePriorSummaryForCompactor(priorMd, e1.state)
    expect(annotated.annotated).toBe(true)
    expect(annotated.text).toContain(`[id=${budgetItem.id} rev=1] 初始总预算上限 5000 元`)
    expect(annotated.text).toContain(`[id=${poolItem.id} rev=1] 酒店必须带游泳池`)

    // Epoch 2: structured ID/rev update 5000 -> 9200 & cancel pool in one batch
    const e2 = buildNextCheckpointStateWithDelta(e1.state, {
      epochNo: 2,
      goals: [],
      constraints: ['财务批了追加经费，总预算上限上调到 9200 元'],
      llmConstraints: [
        `[更新 id=${budgetItem.id} rev=1] 总预算上限 9200 元`,
        `[取消 id=${poolItem.id} rev=1] 酒店必须带游泳池`,
      ],
      turnsToCompact: [turn('t2', '财务批了追加经费，总预算上限上调到 9200 元；酒店带游泳池的硬性要求取消。')],
    })
    const active2 = e2.state.items.filter((i) => i.section === 'constraint' && i.status === 'active').map((i) => i.text)
    expect(active2).toContain('总预算上限 9200 元')
    expect(active2).toContain('绝对不要选凌晨红眼航班')
    expect(active2.some((t) => t.includes('5000'))).toBe(false)
    expect(active2.some((t) => t.includes('游泳池'))).toBe(false)
    expect(e2.state.items.find((i) => i.id === budgetItem.id)?.revision).toBe(2)
    expect(e2.state.items.find((i) => i.id === poolItem.id)?.status).toBe('cancelled')

    // Section 3 marks superseded 5000 as historical without false-tagging 1500 vs 500 or v1.2.3 vs v1.2!
    const anchors = mergeAnchors('[]', ['初始总预算上限 5000 元，机票 1500 元，现 500 元，v1.2.3 与 v1.2'], 1)
    const lines = formatAnchorLines(anchors, ['初始总预算上限 5000 元', '机票 1500 元', '版本 v1.2.3'], ['机票 500 元', '版本 v1.2'])
    expect(lines.some((l) => l.includes('历史已变更') && l.includes('5000'))).toBe(true)
    expect(lines.some((l) => l.includes('历史已变更') && l.includes('1500'))).toBe(true)
    expect(lines.some((l) => l.includes('历史已变更') && /\b500\s*元/.test(l))).toBe(false)
    expect(lines.some((l) => l.includes('历史已变更') && l.endsWith('v1.2'))).toBe(false)

    // Epochs 3-5: quiet chatter + interrogative question "酒店必须带游泳池吗？" + ungrounded hallucinated 9000 + `[新增 id=...]`
    let cur = e2.state
    for (let ep = 3; ep <= 5; ep++) {
      cur = buildNextCheckpointState(cur, {
        epochNo: ep,
        goals: [],
        constraints: [],
        llmConstraints: [
          '酒店必须带游泳池',
          `[取消 id=${flightItem.id} rev=1] 绝对不要选凌晨红眼航班`,
          `[更新 id=${budgetItem.id} rev=1] 总预算上限 1000 元`,
          `[更新 id=${budgetItem.id} rev=2] 总预算上限 9000 元`,
          `[新增 id=${budgetItem.id} rev=2] 编造覆盖约束`,
          `[id=${flightItem.id} rev=1] 绝对不要选凌晨红眼航班`, // P2-4 echoed annotation must NOT duplicate!
        ],
        turnsToCompact: [turn(`t${ep}`, `酒店必须带游泳池吗？预算相关问题在哪里看？`)],
      })
    }
    const activeAfterQuiet = cur.items.filter((i) => i.section === 'constraint' && i.status === 'active').map((i) => i.text)
    expect(activeAfterQuiet).toContain('总预算上限 9200 元')
    expect(activeAfterQuiet).toContain('绝对不要选凌晨红眼航班')
    expect(activeAfterQuiet.filter((t) => t.includes('红眼航班'))).toHaveLength(1)
    expect(activeAfterQuiet.some((t) => t.includes('[id='))).toBe(false)
    expect(activeAfterQuiet.some((t) => t.includes('游泳池'))).toBe(false)
    expect(activeAfterQuiet.some((t) => t.includes('9000'))).toBe(false)
    expect(activeAfterQuiet.some((t) => t.includes('1000'))).toBe(false)

    // Epoch 6: explicit owner re-enablement of pool constraint succeeds
    const e6 = buildNextCheckpointState(cur, {
      epochNo: 6,
      goals: [],
      constraints: ['还是重新启用酒店必须带游泳池的要求'],
      llmConstraints: ['酒店必须带游泳池'],
      turnsToCompact: [turn('t6', '想了下还是重新启用酒店必须带游泳池的要求吧。')],
    })
    const poolFinal = e6.items.find((i) => i.id === poolItem.id)!
    expect(poolFinal.status).toBe('active')
    expect(poolFinal.revision).toBe(3)
  })

  test('Codex P1-1..P1-5 & P2-1..P2-4: separate hotel/flight budgets, sequential deterministic 800->900->1300, same-batch repeat-then-cancel, free-cancellation update, 17th cancel retention, quote v1.23 vs v12.3', () => {
    // P1-1: Separate budgets (酒店 vs 机票) NEVER cross-overwrite in either fork or standalone
    const b1 = buildNextCheckpointState(emptyCheckpointState(), {
      epochNo: 1,
      goals: [],
      constraints: ['酒店预算上限 800 元', '机票预算上限 1200 元'],
      turnsToCompact: [turn('p1a', '酒店预算上限 800 元，机票预算上限 1200 元')],
    })
    const flightBudgetId = b1.items.find((i) => i.text.includes('机票'))!.id
    // Fork-style [更新] without ID
    const b2Fork = buildNextCheckpointState(b1, {
      epochNo: 2,
      goals: [],
      constraints: ['机票预算上限改为 1500 元'],
      llmConstraints: ['[更新] 机票预算上限 1500 元'],
      turnsToCompact: [turn('p1b', '机票预算上限改为 1500 元')],
    })
    const forkActive = b2Fork.items.filter((i) => i.status === 'active').map((i) => i.text)
    expect(forkActive).toContain('酒店预算上限 800 元')
    expect(forkActive).toContain('机票预算上限 1500 元')
    expect(forkActive).toHaveLength(2)

    // Standalone-style [更新 id=... rev=1] with deterministic clause replay
    const b2Standalone = buildNextCheckpointState(b1, {
      epochNo: 2,
      goals: [],
      constraints: ['机票预算上限改为 1500 元'],
      llmConstraints: [`[更新 id=${flightBudgetId} rev=1] 机票预算上限 1500 元`],
      turnsToCompact: [turn('p1b', '机票预算上限改为 1500 元')],
    })
    const standaloneActive = b2Standalone.items.filter((i) => i.status === 'active').map((i) => i.text)
    expect(standaloneActive).toContain('酒店预算上限 800 元')
    expect(standaloneActive).toContain('机票预算上限 1500 元')
    expect(standaloneActive).toHaveLength(2)

    // P1-2: Sequential deterministic updates in same batch (800 -> 900 -> 1300) when modelConfig=null -> 1300 wins!
    const seq1 = buildNextCheckpointState(emptyCheckpointState(), {
      epochNo: 1,
      goals: [],
      constraints: ['酒店预算上限 800 元'],
      turnsToCompact: [turn('s1', '酒店预算上限 800 元')],
    })
    const seq2 = buildNextCheckpointState(seq1, {
      epochNo: 2,
      goals: [],
      constraints: ['酒店预算上限改为 900 元', '酒店预算上限改为 1300 元'],
      turnsToCompact: [turn('s2a', '酒店预算上限改为 900 元'), turn('s2b', '酒店预算上限改为 1300 元')],
    })
    const seqActive = seq2.items.filter((i) => i.status === 'active').map((i) => i.text)
    expect(seqActive).toEqual(['酒店预算上限改为 1300 元'])

    // P1-3: Same-batch turn 1 repeats requirement, turn 2 cancels it -> MUST stay cancelled (no same-batch resurrection)!
    const rep1 = buildNextCheckpointState(emptyCheckpointState(), {
      epochNo: 1,
      goals: [],
      constraints: ['酒店必须带游泳池'],
      turnsToCompact: [turn('r1', '酒店必须带游泳池')],
    })
    const poolId = rep1.items[0]!.id
    const rep2 = buildNextCheckpointState(rep1, {
      epochNo: 2,
      goals: [],
      constraints: ['酒店必须带游泳池'],
      llmConstraints: [`[取消 id=${poolId} rev=1] 酒店必须带游泳池`],
      turnsToCompact: [turn('r2a', '再提醒下酒店必须带游泳池'), turn('r2b', '算了，取消酒店必须带游泳池的限制')],
    })
    expect(rep2.items.find((i) => i.id === poolId)?.status).toBe('cancelled')

    // P1-4: "[更新 id=... rev=1] 酒店必须有早餐且支持免费取消" MUST stay active, NEVER become cancelled!
    const fc1 = buildNextCheckpointState(emptyCheckpointState(), {
      epochNo: 1,
      goals: [],
      constraints: ['酒店必须有早餐'],
      turnsToCompact: [turn('fc1', '酒店必须有早餐')],
    })
    const bfId = fc1.items[0]!.id
    const fc2 = buildNextCheckpointState(fc1, {
      epochNo: 2,
      goals: [],
      constraints: ['酒店必须有早餐且支持免费取消'],
      llmConstraints: [`[更新 id=${bfId} rev=1] 酒店必须有早餐且支持免费取消`],
      turnsToCompact: [turn('fc2', '补充一下，酒店必须有早餐且支持免费取消')],
    })
    const bfUpdated = fc2.items.find((i) => i.id === bfId)!
    expect(bfUpdated.status).toBe('active')
    expect(bfUpdated.text).toBe('酒店必须有早餐且支持免费取消')

    // P1-5: Ungrounded "[更新 id=... rev=1] 酒店预算上限 9000 元" when user only asked "酒店在哪里？" MUST be rejected!
    const ungrounded = buildNextCheckpointState(seq1, {
      epochNo: 2,
      goals: [],
      constraints: [],
      llmConstraints: [`[更新 id=${seq1.items[0]!.id} rev=1] 酒店预算上限 9000 元`],
      turnsToCompact: [turn('ug', '顺便问下酒店在哪里？')],
    })
    expect(ungrounded.items[0]!.text).toBe('酒店预算上限 800 元')

    // P2-4: Equal [更新] must NOT add bogus supersededTexts
    const noop = buildNextCheckpointStateWithDelta(seq1, {
      epochNo: 2,
      goals: [],
      constraints: [],
      llmConstraints: [`[更新 id=${seq1.items[0]!.id} rev=1] 酒店预算上限 800 元`],
      turnsToCompact: [turn('eq', '酒店预算上限 800 元不变')],
    })
    expect(noop.newSupersededTexts).toEqual([])

    // P2-1: Cancelling 17th item keeps newest cancelled item (does NOT evict the 17th!)
    let manyState = emptyCheckpointState()
    const manyConstraints = Array.from({ length: 17 }, (_, i) => `必须满足独立条件甲${i + 1}`)
    manyState = buildNextCheckpointState(manyState, {
      epochNo: 1,
      goals: [],
      constraints: manyConstraints,
      turnsToCompact: [turn('m1', manyConstraints.join('；'))],
    })
    const first16 = manyState.items.slice(0, 16)
    manyState = buildNextCheckpointState(manyState, {
      epochNo: 2,
      goals: [],
      constraints: [],
      llmConstraints: first16.map((i) => `[取消 id=${i.id} rev=1] ${i.text}`),
      turnsToCompact: [turn('m2', first16.map((i) => `取消${i.text}`).join('；'))],
    })
    const item17 = manyState.items.find((i) => i.status === 'active')!
    manyState = buildNextCheckpointState(manyState, {
      epochNo: 3,
      goals: [],
      constraints: [],
      llmConstraints: [`[取消 id=${item17.id} rev=1] ${item17.text}`],
      turnsToCompact: [turn('m3', `取消${item17.text}`)],
    })
    expect(manyState.items.some((i) => i.id === item17.id && i.status === 'cancelled')).toBe(true)

    // P2-3: LLM echoing old superseded quote in Section 4 is pruned, and v1.23 vs v12.3 do NOT collide!
    const qRes = mergeCheckpointQuotes({
      epochNo: 2,
      priorQuotes: ['「酒店预算上限 800 元」', '「接口采用 v1.23」'],
      currentDeterministic: ['「酒店预算上限改为 900 元」', '「客户端采用 v12.3」'],
      currentLlm: ['「酒店预算上限 800 元」', '「酒店预算上限改为 900 元」'],
      supersededItemIds: new Set(['c1-1']),
      supersededTexts: ['酒店预算上限 800 元'],
      activeConstraintTexts: ['酒店预算上限 900 元'],
      activeItems: [{ id: 'c1-1', text: '酒店预算上限 900 元' }],
    })
    expect(qRes.quotes.some((q) => q.includes('800'))).toBe(false)
    expect(qRes.quotes.some((q) => q.includes('900'))).toBe(true)
    expect(qRes.quotes.some((q) => q.includes('v1.23'))).toBe(true)
    expect(qRes.quotes.some((q) => q.includes('v12.3'))).toBe(true)
    expect(qRes.tracked.some((t) => t.itemId === 'c1-1')).toBe(true)

    // Backward-compatible v1 state_json read
    const v1 = parseCheckpointState(
      JSON.stringify({
        version: 1,
        items: [{ id: 'c1-1', section: 'constraint', text: '旧约束', revision: 1, status: 'active', epochNo: 1 }],
        epochs: [{ epochNo: 1, turnCount: 4, firstTurnId: 'a', lastTurnId: 'b', preview: '旧约束' }],
      }),
    )
    expect(v1.version).toBe(1)
    expect(v1.items).toHaveLength(1)
    expect(v1.evidenceRefs).toEqual([])
  })

  test('Codex v2 regressions: city-scoped budgets, goal-mirror sync, cancel+add same batch, negated cancel, interrogative re-enable, subject-bound clause grounding, same-batch rev=1 chain, echo dedup, same-epoch 17 cancels, $500 vs ¥500 & v1.2.3 vs v1.2', () => {
    // 1. 北京酒店预算 vs 上海酒店预算 never collide
    const city1 = buildNextCheckpointState(emptyCheckpointState(), {
      epochNo: 1,
      goals: [],
      constraints: ['北京酒店预算 800 元'],
      turnsToCompact: [turn('c1', '北京酒店预算 800 元')],
    })
    const city2 = buildNextCheckpointState(city1, {
      epochNo: 2,
      goals: [],
      constraints: ['上海酒店预算改为 1200 元'],
      llmConstraints: ['[更新] 上海酒店预算 1200 元'],
      turnsToCompact: [turn('c2', '上海酒店预算改为 1200 元')],
    })
    const cityActive = city2.items.filter((i) => i.status === 'active').map((i) => i.text)
    expect(cityActive).toContain('北京酒店预算 800 元')
    expect(cityActive).toContain('上海酒店预算 1200 元')

    // 2. Goal mirror sync + cancel quote preservation + cancel pool + [新增] 早餐 in same batch
    const g1 = buildNextCheckpointState(emptyCheckpointState(), {
      epochNo: 1,
      goals: ['酒店必须带游泳池'],
      constraints: ['酒店必须带游泳池'],
      turnsToCompact: [turn('g1', '酒店必须带游泳池')],
    })
    const gPoolId = g1.items.find((i) => i.section === 'constraint')!.id
    const g2 = buildNextCheckpointStateWithDelta(g1, {
      epochNo: 2,
      goals: [],
      constraints: ['酒店必须有早餐'],
      llmConstraints: [`[取消 id=${gPoolId} rev=1] 酒店必须带游泳池`, '[新增] 酒店必须有早餐'],
      turnsToCompact: [turn('g2', '取消酒店必须带游泳池，酒店必须有早餐')],
    })
    expect(g2.state.items.filter((i) => i.section === 'goal' && i.status === 'active')).toEqual([])
    expect(g2.state.items.filter((i) => i.section === 'constraint' && i.status === 'active').map((i) => i.text)).toEqual(['酒店必须有早餐'])
    const cancelQ = mergeCheckpointQuotes({
      epochNo: 2,
      priorQuotes: ['「酒店必须带游泳池」'],
      currentDeterministic: ['「取消酒店必须带游泳池，酒店必须有早餐」'],
      currentLlm: ['「取消酒店必须带游泳池」'],
      supersededItemIds: g2.supersededItemIds,
      supersededTexts: g2.state.supersededTexts ?? [],
      activeConstraintTexts: ['酒店必须有早餐'],
    })
    expect(cancelQ.quotes.some((q) => q.includes('取消酒店必须带游泳池'))).toBe(true)

    // 3. Negated cancel ("不要取消") stays active; interrogative re-enable ("要不要恢复...？") stays cancelled
    const negCancel = buildNextCheckpointState(g1, {
      epochNo: 2,
      goals: [],
      constraints: [],
      llmConstraints: ['不要取消酒店必须带游泳池的要求'],
      turnsToCompact: [turn('nc', '不要取消酒店必须带游泳池的要求')],
    })
    expect(negCancel.items.find((i) => i.id === gPoolId)?.status).toBe('active')
    const askReenable = buildNextCheckpointState(g2.state, {
      epochNo: 3,
      goals: [],
      constraints: [],
      llmConstraints: ['酒店必须带游泳池'],
      turnsToCompact: [turn('ar', '要不要恢复酒店必须带游泳池的要求？')],
    })
    expect(askReenable.items.find((i) => i.id === gPoolId)?.status).toBe('cancelled')

    // 4. Subject-bound clause grounding: "酒店预算上限不变，机票预算上限改为 1500 元" rejects hotel ID!
    const sb1 = buildNextCheckpointState(emptyCheckpointState(), {
      epochNo: 1,
      goals: [],
      constraints: ['酒店预算上限 800 元', '机票预算上限 1200 元'],
      turnsToCompact: [turn('sb1', '酒店预算上限 800 元，机票预算上限 1200 元')],
    })
    const sbHotelId = sb1.items.find((i) => i.text.includes('酒店'))!.id
    const sb2 = buildNextCheckpointState(sb1, {
      epochNo: 2,
      goals: [],
      constraints: [],
      llmConstraints: [`[更新 id=${sbHotelId} rev=1] 酒店预算上限 1500 元`],
      turnsToCompact: [turn('sb2', '酒店预算上限不变，机票预算上限改为 1500 元')],
    })
    expect(sb2.items.find((i) => i.id === sbHotelId)?.text).toBe('酒店预算上限 800 元')

    // 5. Same-batch two LLM updates citing prior rev=1 (800 -> 900 -> 1300) + echoed [id=... rev=1] dedup
    const ch2 = buildNextCheckpointState(sb1, {
      epochNo: 2,
      goals: [],
      constraints: [],
      llmConstraints: [
        `[更新 id=${sbHotelId} rev=1] 酒店预算上限 900 元`,
        `[更新 id=${sbHotelId} rev=1] 酒店预算上限 1300 元`,
        `[id=${sbHotelId} rev=1] 酒店预算上限 800 元`,
      ],
      turnsToCompact: [turn('ch2a', '酒店预算上限改为 900 元'), turn('ch2b', '再改一下，酒店预算上限改为 1300 元')],
    })
    const chHotelItems = ch2.items.filter((i) => i.status === 'active' && i.text.includes('酒店'))
    expect(chHotelItems.map((i) => i.text)).toEqual(['酒店预算上限 1300 元'])

    // 6. 17 cancellations in SAME epoch retains the 17th (newest) cancellation!
    const all17 = Array.from({ length: 17 }, (_, i) => `必须满足同代条件乙${i + 1}`)
    const se1 = buildNextCheckpointState(emptyCheckpointState(), {
      epochNo: 1,
      goals: [],
      constraints: all17,
      turnsToCompact: [turn('se1', all17.join('；'))],
    })
    const se2 = buildNextCheckpointState(se1, {
      epochNo: 2,
      goals: [],
      constraints: [],
      llmConstraints: se1.items.map((i) => `[取消 id=${i.id} rev=1] ${i.text}`),
      turnsToCompact: se1.items.map((i, idx) => turn(`se2-${idx}`, `取消${i.text}`)),
    })
    expect(se2.items.some((i) => i.text === all17[16] && i.status === 'cancelled')).toBe(true)

    // 7. $500 vs ¥500 & same-year dates in anchors + v1.2.3 vs v1.2 bounded quote pruning
    const curAnchors = mergeAnchors('[]', ['差旅预算 $500，改为 ¥500，2026-09-01 改为 2026-09-05'], 1)
    const curLines = formatAnchorLines(curAnchors, ['差旅预算 $500', '日期 2026-09-01'], ['差旅预算 ¥500', '日期 2026-09-05'])
    expect(curLines.some((l) => l.includes('历史已变更') && l.includes('$500'))).toBe(true)
    expect(curLines.some((l) => l.includes('历史已变更') && l.includes('¥500'))).toBe(false)
    expect(curLines.some((l) => l.includes('历史已变更') && l.includes('2026-09-01'))).toBe(true)
    expect(curLines.some((l) => l.includes('历史已变更') && l.includes('2026-09-05'))).toBe(false)

    const verQ = mergeCheckpointQuotes({
      epochNo: 2,
      priorQuotes: ['「接口必须采用 v1.2.3」'],
      currentDeterministic: ['「接口必须改为 v1.2」'],
      currentLlm: ['「接口必须改为 v1.2」'],
      supersededItemIds: new Set(['c1-1']),
      supersededTexts: ['接口必须采用 v1.2.3'],
      activeConstraintTexts: ['接口必须采用 v1.2'],
    })
    expect(verQ.quotes.some((q) => q.includes('v1.2.3'))).toBe(false)
    expect(verQ.quotes.some((q) => q.includes('v1.2'))).toBe(true)
  })

  test('Codex v3 regressions: wrong-ID city/cancel isolation, goal echo dedup, cancel+add metric dim, negated cancel, multi-clause interrogative, lagging-LLM override, model-less cancel, old amend quote pruning, 20-update latest quotes & secret rotation redaction', async () => {
    // 1. Wrong-ID targeting: 上海预算修改 MUST NEVER overwrite 北京 ID
    const bj1 = buildNextCheckpointState(emptyCheckpointState(), {
      epochNo: 1,
      goals: [],
      constraints: ['北京酒店预算 800 元'],
      turnsToCompact: [turn('bj1', '北京酒店预算 800 元')],
    })
    const bjId = bj1.items[0]!.id
    const bj2 = buildNextCheckpointState(bj1, {
      epochNo: 2,
      goals: [],
      constraints: ['上海酒店预算改为 1200 元'],
      llmConstraints: [`[更新 id=${bjId} rev=1] 上海酒店预算 1200 元`],
      turnsToCompact: [turn('bj2', '上海酒店预算改为 1200 元')],
    })
    expect(bj2.items.find((i) => i.id === bjId)?.text).toBe('北京酒店预算 800 元')
    expect(bj2.items.some((i) => i.status === 'active' && i.text.includes('上海酒店预算'))).toBe(true)

    // 2. Goal mirror sync + LLM echoing old goal 800 after 800->900 -> ONLY 900 active
    const gm1 = buildNextCheckpointState(emptyCheckpointState(), {
      epochNo: 1,
      goals: ['酒店预算 800 元'],
      constraints: ['酒店预算 800 元'],
      turnsToCompact: [turn('gm1', '酒店预算 800 元')],
    })
    const gmCId = gm1.items.find((i) => i.section === 'constraint')!.id
    const gm2 = buildNextCheckpointState(gm1, {
      epochNo: 2,
      goals: [],
      constraints: ['酒店预算改为 900 元'],
      llmGoals: ['酒店预算 800 元'],
      llmConstraints: [`[更新 id=${gmCId} rev=1] 酒店预算 900 元`],
      turnsToCompact: [turn('gm2', '酒店预算改为 900 元')],
    })
    expect(gm2.items.filter((i) => i.section === 'goal' && i.status === 'active').map((i) => i.text)).toEqual(['酒店预算 900 元'])

    // 3. Same-batch cancel 酒店必须带泳池 + add 酒店预算 800 元 -> budget NOT blocked!
    const pool1 = buildNextCheckpointState(emptyCheckpointState(), {
      epochNo: 1,
      goals: [],
      constraints: ['酒店必须带泳池'],
      turnsToCompact: [turn('p1', '酒店必须带泳池')],
    })
    const poolId = pool1.items[0]!.id
    const pool2 = buildNextCheckpointState(pool1, {
      epochNo: 2,
      goals: [],
      constraints: ['酒店预算 800 元'],
      llmConstraints: [`[取消 id=${poolId} rev=1] 酒店必须带泳池`, '[新增] 酒店预算 800 元'],
      turnsToCompact: [turn('p2', '取消酒店必须带泳池，新增酒店预算 800 元')],
    })
    expect(pool2.items.find((i) => i.id === poolId)?.status).toBe('cancelled')
    expect(pool2.items.filter((i) => i.status === 'active').map((i) => i.text)).toEqual(['酒店预算 800 元'])

    // 4. Negated cancel "请不要再取消" stays active; multi-clause interrogative "要不要恢复……？先看看。" stays cancelled
    const negRe = buildNextCheckpointState(pool1, {
      epochNo: 2,
      goals: [],
      constraints: ['请不要再取消酒店必须带泳池'],
      llmConstraints: ['请不要再取消酒店必须带泳池'],
      turnsToCompact: [turn('nr', '请不要再取消酒店必须带泳池')],
    })
    expect(negRe.items.find((i) => i.id === poolId)?.status).toBe('active')

    const multiQ = buildNextCheckpointState(pool2, {
      epochNo: 3,
      goals: [],
      constraints: [],
      llmConstraints: ['酒店必须带泳池'],
      turnsToCompact: [turn('mq', '要不要恢复酒店必须带泳池？先看看。')],
    })
    expect(multiQ.items.find((i) => i.id === poolId)?.status).toBe('cancelled')

    // 5. Wrong-ID cancel: "取消机票预算" MUST NEVER cancel hotel ID
    const hf1 = buildNextCheckpointState(emptyCheckpointState(), {
      epochNo: 1,
      goals: [],
      constraints: ['酒店预算 800 元', '机票预算 1200 元'],
      turnsToCompact: [turn('hf1', '酒店预算 800 元，机票预算 1200 元')],
    })
    const hfHotelId = hf1.items.find((i) => i.text.includes('酒店'))!.id
    const hf2 = buildNextCheckpointState(hf1, {
      epochNo: 2,
      goals: [],
      constraints: [],
      llmConstraints: [`[取消 id=${hfHotelId} rev=1] 酒店预算 800 元`],
      turnsToCompact: [turn('hf2', '取消机票预算')],
    })
    expect(hf2.items.find((i) => i.id === hfHotelId)?.status).toBe('active')

    // 6. ADR 186: deterministic pass NEVER overwrites an LLM-revised item (e.g. 900->1300->900 where LLM emits 900 stays 900!);
    //    model-less deterministic pass still advances chronologically 900 -> 1300 -> 900!
    const llmWins = buildNextCheckpointState(hf1, {
      epochNo: 2,
      goals: [],
      constraints: ['酒店预算改为 900 元', '酒店预算改为 1300 元', '酒店预算改为 900 元'],
      llmConstraints: [`[更新 id=${hfHotelId} rev=1] 酒店预算 900 元`],
      turnsToCompact: [turn('lag1', '酒店预算改为 900 元；酒店预算，改为 1300 元；酒店预算，改为 900 元')],
    })
    expect(llmWins.items.find((i) => i.id === hfHotelId)?.text).toBe('酒店预算 900 元')
    const detOrder = buildNextCheckpointState(hf1, {
      epochNo: 2,
      goals: [],
      constraints: ['酒店预算改为 900 元', '酒店预算，改为 1300 元'],
      turnsToCompact: [turn('d1', '酒店预算改为 900 元'), turn('d2', '酒店预算，改为 1300 元')],
    })
    expect(detOrder.items.find((i) => i.id === hfHotelId)?.text).toContain('1300')

    // 7. Model-less deterministic cancel: "取消北京酒店预算" cancels active 800 without LLM!
    const noLlmCancel = buildNextCheckpointState(bj1, {
      epochNo: 2,
      goals: [],
      constraints: ['取消北京酒店预算'],
      turnsToCompact: [turn('nlc', '取消北京酒店预算')],
    })
    expect(noLlmCancel.items.find((i) => i.id === bjId)?.status).toBe('cancelled')

    // 8. Old echoed "改为 900" quote is pruned after 900 -> 1300!
    const oldAmendQ = mergeCheckpointQuotes({
      epochNo: 3,
      priorQuotes: ['「酒店预算改为 900 元」'],
      currentDeterministic: ['「酒店预算改为 1300 元」'],
      currentLlm: ['「酒店预算改为 900 元」', '「酒店预算改为 1300 元」'],
      supersededItemIds: new Set(['c1-1']),
      supersededTexts: ['酒店预算 800 元', '酒店预算 900 元'],
      activeConstraintTexts: ['酒店预算 1300 元'],
    })
    expect(oldAmendQ.quotes.some((q) => q.includes('900'))).toBe(false)
    expect(oldAmendQ.quotes.some((q) => q.includes('1300'))).toBe(true)

    // 9. 20 sequential updates in single batch keep update #20 in Section 4 quotes + secret rotation redacts persisted supersededTexts!
    const home = mkdtempSync(join(tmpdir(), 'aide-r3-c2-v3-'))
    dirs.push(home)
    const db = openDatabase(join(home, 'aide.sqlite'))
    const base = Date.now() - 200_000
    for (let i = 1; i <= 20; i++) {
      const id = `99999999-9999-4999-8999-${String(i).padStart(12, '0')}`
      db.prepare(`INSERT INTO turns(id,question,answer,state,topic,kind,created) VALUES(?,?,'收到确认','done',1,'chat',?)`).run(
        id,
        `预算上限改为 ${1000 + i * 50} 元，口令 OLD_ROTATED_SECRET_XYZ`,
        base + i * 1000,
      )
    }
    for (let j = 1; j <= 4; j++) {
      const id = `99999999-9999-4999-8999-${String(100 + j).padStart(12, '0')}`
      db.prepare(`INSERT INTO turns(id,question,answer,state,topic,kind,created) VALUES(?,?,?,'done',1,'chat',?)`).run(
        id,
        `尾部闲聊 ${j} ` + '说明'.repeat(60),
        '收到'.repeat(60),
        base + 30_000 + j * 1000,
      )
    }
    const r1 = await runStage2TopicCompaction({
      db,
      topic: 1,
      budgetTokens: 4000,
      tailBudgetTokens: 200,
      modelConfig: null,
    })
    expect(r1?.compactedTurns).toBe(20)
    expect(r1?.checkpointSummary).toContain('2000')
    // Zero old 1050..1350 quotes remain in Section 4 after 20 sequential updates!
    const sec4 = r1!.checkpointSummary.split('## 4. 关键用户原话')[1] ?? ''
    expect(sec4).toContain('2000')
    expect(sec4).not.toContain('1050')
    expect(sec4).not.toContain('1350')
    // Epoch 2 with newly rotated secret MUST redact BOTH Epoch 2 AND Epoch 1 rows in compaction_epochs!
    for (let k = 1; k <= 5; k++) {
      const id = `99999999-9999-4999-8999-${String(200 + k).padStart(12, '0')}`
      db.prepare(`INSERT INTO turns(id,question,answer,state,topic,kind,created) VALUES(?,?,?,'done',1,'chat',?)`).run(
        id,
        `第二代常规跟进 ${k} ` + '内容'.repeat(60),
        '好的'.repeat(60),
        base + 50_000 + k * 1000,
      )
    }
    const r2 = await runStage2TopicCompaction({ db, topic: 1, budgetTokens: 4000, tailBudgetTokens: 200, modelConfig: null, forbiddenSecrets: () => ['OLD_ROTATED_SECRET_XYZ'] })
    expect(r2?.compactionCount).toBe(2)
    const allEpochs = db.prepare('SELECT summary, state_json FROM compaction_epochs WHERE topic=1').all() as { summary: string; state_json: string }[]
    expect(allEpochs.length).toBe(2)
    for (const ep of allEpochs) {
      expect(ep.state_json).not.toContain('OLD_ROTATED_SECRET_XYZ')
      expect(ep.summary).not.toContain('OLD_ROTATED_SECRET_XYZ')
    }
  })

  test('Codex v4-v17 regressions: goal echo, comma split, negated cancel, cross-dim, range bounds & 1,300 quote prune', async () => {
    const s1 = buildNextCheckpointState(emptyCheckpointState(), { epochNo: 1, goals: ['酒店预算 800 元'], constraints: ['酒店预算 800 元'], turnsToCompact: [turn('v4g1', '酒店预算 800 元')] })
    const cId = s1.items.find((i) => i.section === 'constraint')!.id
    const s2 = buildNextCheckpointState(s1, { epochNo: 2, goals: [], constraints: ['酒店预算改为 900 元'], llmConstraints: [`[更新 id=${cId} rev=1] 酒店预算 900 元`], turnsToCompact: [turn('v4g2', '酒店预算改为 900 元')] })
    for (const oldGoal of ['酒店预算上限 800 元', '酒店每晚 800 元以内']) {
      const s3 = buildNextCheckpointState(s2, { epochNo: 3, goals: [], constraints: [], llmGoals: [oldGoal], turnsToCompact: [turn('v4g3', '继续安排')] })
      expect(s3.items.filter((i) => i.section === 'goal' && i.status === 'active').map((i) => i.text)).toEqual(['酒店预算 900 元'])
    }
    for (const phrase of ['不取消酒店预算', '别把酒店预算 800 元取消', '我不取消酒店预算', '酒店预算不取消', '酒店预算没有取消', '酒店预算未取消', '我不再取消酒店预算', '取消酒店预算，可以吗？']) {
      const k2 = buildNextCheckpointState(s1, { epochNo: 2, goals: [], constraints: phrase.includes('？') ? [] : [phrase], llmConstraints: phrase.includes('？') ? [`[取消 id=${cId} rev=1] 酒店预算 800 元`] : [], turnsToCompact: [turn('v5n', phrase)] })
      expect(k2.items.filter((i) => i.section === 'constraint' && i.status === 'active').map((i) => i.text)).toEqual(['酒店预算 800 元'])
      const k3 = buildNextCheckpointState(k2, { epochNo: 3, goals: [], constraints: ['酒店预算改为 1,300 元'], turnsToCompact: [turn('v5u', '酒店预算改为 1,300 元')] })
      expect(k3.items.filter((i) => i.section === 'constraint' && i.status === 'active').map((i) => i.text)).toEqual(['酒店预算改为 1,300 元'])
    }
    const scopedSameVal = buildNextCheckpointState(s2, { epochNo: 3, goals: [], constraints: ['上海酒店预算 800 元'], llmConstraints: ['[新增] 上海酒店预算 800 元'],
      turnsToCompact: [turn('sh800', '上海酒店预算 800 元')],
    })
    expect(scopedSameVal.items.filter((i) => i.section === 'constraint' && i.status === 'active').map((i) => i.text).sort()).toEqual(['上海酒店预算 800 元', '酒店预算 900 元'])
    const shId = scopedSameVal.items.find((i) => i.section === 'constraint' && i.text.includes('上海'))!.id
    const cancelShOnly = buildNextCheckpointState(scopedSameVal, {
      epochNo: 4, goals: [], constraints: ['取消上海酒店预算'], llmConstraints: [`[取消 id=${shId} rev=1] 上海酒店预算 800 元`],
      turnsToCompact: [turn('csh', '取消上海酒店预算')],
    })
    expect(cancelShOnly.items.filter((i) => i.section === 'constraint' && i.status === 'active').map((i) => i.text)).toEqual(['酒店预算 900 元'])
    expect(cancelShOnly.items.filter((i) => i.section === 'goal' && i.status === 'active').map((i) => i.text)).toEqual(['酒店预算 900 元'])

    // Wrong-ID cancel, first-compaction & ID-targeted contradicting goal, cancel-general+add-scoped, and scoped re-enable
    for (const q of ['取消上海酒店预算', '上海酒店预算取消了，保留酒店预算', '上海酒店预算不再需要了，保留酒店预算']) {
      const wrongGenId = buildNextCheckpointState(scopedSameVal, { epochNo: 4, goals: [], constraints: [q], llmConstraints: [`[取消 id=${cId} rev=2] 酒店预算 900 元`], turnsToCompact: [turn('cshw', q)] })
      expect(wrongGenId.items.filter((i) => i.section === 'constraint' && i.status === 'active').map((i) => i.text)).toEqual(['酒店预算 900 元'])
    }
    for (const prefix of ['', '[新增] ', '[更新] ']) {
      const firstComp = buildNextCheckpointState(emptyCheckpointState(), { epochNo: 1, goals: ['酒店预算提高到 1300 元'], constraints: ['酒店预算提高到 1300 元', '酒店预算改为 900 元'], llmGoals: [`${prefix}酒店预算 1300 元`], llmConstraints: ['[更新] 酒店预算 900 元'], turnsToCompact: [turn('fc1', '酒店预算提高到 1300 元'), turn('fc2', '酒店预算改为 900 元')] })
      expect(firstComp.items.filter((i) => i.section === 'constraint' && i.status === 'active').map((i) => i.text)).toEqual(['酒店预算 900 元'])
      expect(firstComp.items.filter((i) => i.section === 'goal' && i.status === 'active')).toEqual([])
    }
    const gId = s2.items.find((i) => i.section === 'goal' && i.status === 'active')!.id
    const idGoalConflict = buildNextCheckpointState(s2, { epochNo: 3, goals: ['酒店预算提高到 1300 元'], constraints: ['酒店预算提高到 1300 元', '酒店预算改为 900 元'], llmGoals: [`[更新 id=${gId} rev=2] 酒店预算 1300 元`], llmConstraints: [`[更新 id=${cId} rev=2] 酒店预算 900 元`], turnsToCompact: [turn('ig1', '酒店预算提高到 1300 元'), turn('ig2', '酒店预算改为 900 元')] })
    expect(idGoalConflict.items.filter((i) => i.section === 'goal' && i.status === 'active').map((i) => i.text)).toEqual(['酒店预算 900 元'])
    const cancelGenAddSh = buildNextCheckpointState(s2, { epochNo: 3, goals: [], constraints: ['取消酒店预算', '新增上海酒店预算 1300 元'], llmGoals: ['上海酒店预算 1300 元'], llmConstraints: ['[取消] 酒店预算 900 元', '上海酒店预算 1300 元'], turnsToCompact: [turn('cg1', '取消酒店预算，新增上海酒店预算 1300 元')] })
    expect(cancelGenAddSh.items.filter((i) => i.section === 'constraint' && i.status === 'active').map((i) => i.text)).toEqual(['上海酒店预算 1300 元'])
    expect(cancelGenAddSh.items.filter((i) => i.section === 'goal' && i.status === 'active').map((i) => i.text)).toEqual(['上海酒店预算 1300 元'])
    const restoredSh = buildNextCheckpointState(cancelShOnly, { epochNo: 5, goals: [], constraints: ['重新启用上海酒店预算 1300 元'], llmConstraints: ['[更新] 上海酒店预算 1300 元'], turnsToCompact: [turn('rsh', '重新启用上海酒店预算 1300 元')] })
    expect(restoredSh.items.find((i) => i.id === shId)?.status).toBe('active')
    expect(restoredSh.items.find((i) => i.id === cId)?.text).toBe('酒店预算 900 元')
    // Wrong-ID updates (both directions), plain-line echo no-rollback, goal-only interrogative, passive echo cancel, and upper/lower range bounds
    for (const wrongLine of [`[更新 id=${cId} rev=2] 上海酒店预算 1300 元`, `[更新 id=${cId} rev=2] 酒店预算 1300 元`]) {
      const wrongIdUpd = buildNextCheckpointState(cancelShOnly, { epochNo: 5, goals: [], constraints: ['重新启用上海酒店预算 1300 元'], llmConstraints: [wrongLine], turnsToCompact: [turn('wiu', '重新启用上海酒店预算 1300 元')] })
      expect(wrongIdUpd.items.find((i) => i.id === cId)?.text).toBe('酒店预算 900 元')
      expect(wrongIdUpd.items.find((i) => i.id === shId)?.status).toBe('active')
    }
    const wrongShId = buildNextCheckpointState(restoredSh, { epochNo: 6, goals: [], constraints: ['酒店预算改为 1100 元'], llmConstraints: [`[更新 id=${shId} rev=3] 酒店预算 1100 元`], turnsToCompact: [turn('wsh', '酒店预算改为 1100 元')] })
    expect(wrongShId.items.filter((i) => i.section === 'constraint' && i.status === 'active').map((i) => i.text).sort()).toEqual(['上海酒店预算 1300 元', '酒店预算改为 1100 元'])
    for (const genLines of [['[更新] 酒店预算 1100 元', '酒店预算 900 元'], ['酒店预算 1100 元']]) {
      const updGenWhileSh = buildNextCheckpointState(restoredSh, { epochNo: 6, goals: [], constraints: ['酒店预算从 900 元改为 1100 元'], llmConstraints: genLines, turnsToCompact: [turn('ugs', '酒店预算从 900 元改为 1100 元')] })
      expect(updGenWhileSh.items.filter((i) => i.section === 'constraint' && i.status === 'active').map((i) => i.text).sort()).toEqual(['上海酒店预算 1300 元', '酒店预算 1100 元'])
    }
    const qUpd = buildNextCheckpointState(s2, { epochNo: 3, goals: [], constraints: [], llmConstraints: [`[更新 id=${cId} rev=2] 酒店预算 1300 元`, '[更新] 酒店预算 1300 元', '酒店预算 1300 元'], turnsToCompact: [turn('qu', '酒店预算改为 1300 元，可以吗？')] })
    expect(qUpd.items.filter((i) => i.section === 'constraint' && i.status === 'active').map((i) => i.text)).toEqual(['酒店预算 900 元'])
    const negReen = buildNextCheckpointState(s2, { epochNo: 3, goals: [], constraints: ['取消酒店预算'], llmConstraints: ['酒店预算 900 元'], turnsToCompact: [turn('nr', '取消酒店预算，不要再恢复酒店预算。')] })
    expect(negReen.items.filter((i) => i.section === 'constraint' && i.status === 'active')).toEqual([])
    const upperLower = buildNextCheckpointState(s2, { epochNo: 3, goals: [], constraints: ['酒店预算下限 500 元'], llmConstraints: ['[新增] 酒店预算下限 500 元'], turnsToCompact: [turn('ul', '酒店预算下限 500 元')] })
    expect(upperLower.items.filter((i) => i.section === 'constraint' && i.status === 'active').map((i) => i.text).sort()).toEqual(['酒店预算 900 元', '酒店预算下限 500 元'])
    // v17 regressions: Shanghai keep-unchanged vs wrong ID 1100, model-less 900->1100->900 reversal, 不超过 1300 interrogative, passive paraphrase echo cancel, and lower-bound cancel wrong-ID targeting upper
    const shUnch = buildNextCheckpointState(restoredSh, { epochNo: 6, goals: [], constraints: ['酒店预算改为 1100 元', '上海酒店预算保持不变'], llmConstraints: [`[更新 id=${shId} rev=3] 上海酒店预算 1100 元`], turnsToCompact: [turn('su', '酒店预算改为 1100 元，上海酒店预算保持不变')] })
    expect(shUnch.items.filter((i) => i.section === 'constraint' && i.status === 'active').map((i) => i.text).sort()).toEqual(['上海酒店预算 1300 元', '酒店预算改为 1100 元'])
    const rev1 = buildNextCheckpointState(emptyCheckpointState(), { epochNo: 1, goals: [], constraints: ['酒店预算改为 900 元'], turnsToCompact: [turn('r1', '酒店预算改为 900 元')] })
    const rev2 = buildNextCheckpointState(rev1, { epochNo: 2, goals: [], constraints: ['酒店预算改为 1100 元'], turnsToCompact: [turn('r2', '酒店预算改为 1100 元')] })
    const rev3 = buildNextCheckpointState(rev2, { epochNo: 3, goals: [], constraints: ['酒店预算改为 900 元'], turnsToCompact: [turn('r3', '酒店预算改为 900 元')] })
    expect(rev3.items.filter((i) => i.section === 'constraint' && i.status === 'active').map((i) => i.text)).toEqual(['酒店预算改为 900 元'])
    const upOnly = buildNextCheckpointState(emptyCheckpointState(), { epochNo: 1, goals: [], constraints: ['酒店预算上限 900 元'], turnsToCompact: [turn('uo1', '酒店预算上限 900 元')] })
    const uoId = upOnly.items.find((i) => i.section === 'constraint')!.id
    expect(buildNextCheckpointState(upOnly, { epochNo: 2, goals: [], constraints: [], llmConstraints: ['酒店预算不超过 1300 元'], turnsToCompact: [turn('uoq', '酒店预算不超过 1300 元，可以吗？')] }).items.filter((i) => i.status === 'active').map((i) => i.text)).toEqual(['酒店预算上限 900 元'])
    expect(buildNextCheckpointState(upOnly, { epochNo: 2, goals: [], constraints: ['取消酒店预算'], llmConstraints: ['酒店预算 900 元'], turnsToCompact: [turn('uoc', '取消酒店预算，不要再恢复酒店预算。')] }).items.filter((i) => i.status === 'active')).toEqual([])
    const bothBounds = buildNextCheckpointState(upOnly, { epochNo: 2, goals: [], constraints: ['酒店预算下限 500 元'], llmConstraints: ['[新增] 酒店预算下限 500 元'], turnsToCompact: [turn('bb', '酒店预算下限 500 元')] })
    expect(buildNextCheckpointState(bothBounds, { epochNo: 3, goals: [], constraints: ['取消酒店预算下限'], llmConstraints: [`[取消 id=${uoId} rev=1] 酒店预算上限 900 元`], turnsToCompact: [turn('bbc', '取消酒店预算下限')] }).items.filter((i) => i.status === 'active').map((i) => i.text)).toEqual(['酒店预算上限 900 元'])
    const goalSeed = buildNextCheckpointState(emptyCheckpointState(), { epochNo: 1, goals: ['酒店每晚 900 元以内'], constraints: [], turnsToCompact: [turn('gs1', '酒店每晚 900 元以内')] })
    const goalOnlyQ = buildNextCheckpointState(goalSeed, { epochNo: 2, goals: [], constraints: [], llmConstraints: ['酒店预算 1300 元'], turnsToCompact: [turn('gsq', '酒店预算改为 1300 元，可以吗？')] })
    expect(goalOnlyQ.items.filter((i) => i.status === 'active').map((i) => i.text)).toEqual(['酒店每晚 900 元以内'])
    const gsId = goalSeed.items.find((i) => i.section === 'goal')!.id
    const goalSynced = buildNextCheckpointState(goalSeed, { epochNo: 2, goals: [], constraints: ['酒店每晚预算改为 800 元'], llmGoals: [`[更新 id=${gsId} rev=1] 酒店每晚预算 800 元`], llmConstraints: ['[更新] 酒店每晚预算 800 元'], turnsToCompact: [turn('gs2', '酒店每晚预算改为 800 元')] })
    expect(goalSynced.items.filter((i) => i.section === 'goal' && i.status === 'active').map((i) => i.text)).toEqual(['酒店每晚预算 800 元'])

    // Fork LLM returning "[更新] 酒店预算 900 元" AND echoing Goal "酒店预算 1300 元" keeps ONLY 900 (zero dual-active goal/constraint)!
    const forkKeep900 = buildNextCheckpointState(s2, {
      epochNo: 3, goals: ['酒店预算提高到 1300 元'], constraints: ['酒店预算提高到 1300 元', '酒店预算改为 900 元'],
      llmGoals: ['酒店预算 1300 元'],
      llmConstraints: ['[更新] 酒店预算 900 元'],
      turnsToCompact: [turn('fk1', '酒店预算提高到 1300 元'), turn('fk2', '酒店预算改为 900 元')],
    })
    expect(forkKeep900.items.filter((i) => i.section === 'constraint' && i.status === 'active').map((i) => i.text)).toEqual(['酒店预算 900 元'])
    expect(forkKeep900.items.filter((i) => i.section === 'goal' && i.status === 'active').map((i) => i.text)).toEqual(['酒店预算 900 元'])

    // Cross-dimension wrong-ID cancel (入住日期 / 入住天数) keeps hotel budget active
    for (const foreignCancel of ['取消酒店入住日期', '取消酒店入住天数']) {
      const res = buildNextCheckpointState(s1, { epochNo: 2, goals: [], constraints: [], llmConstraints: [`[取消 id=${cId} rev=1] 酒店预算 800 元`], turnsToCompact: [turn('xd', foreignCancel)] })
      expect(res.items.find((i) => i.id === cId)?.status).toBe('active')
    }

    // Split-clause "酒店预算，改为 1300 元": LLM 1300 is NOT rolled back to 900
    const timing = buildNextCheckpointState(s1, {
      epochNo: 2, goals: [], constraints: ['酒店预算改为 900 元', '酒店预算，改为 1300 元'], llmConstraints: [`[更新 id=${cId} rev=1] 酒店预算 1300 元`],
      turnsToCompact: [turn('v5t1', '酒店预算改为 900 元'), turn('v5t2', '酒店预算，改为 1300 元')],
    })
    expect(timing.items.find((i) => i.id === cId)?.text).toBe('酒店预算 1300 元')

    // Same-batch cancel -> explicit re-enable (both multi-turn AND merged single IM turn!) + LLM paraphrase echo yields EXACTLY ONE active item!
    for (const turns of [
      [turn('v5c', '取消酒店预算'), turn('v5r', '还是重新启用酒店预算 800 元')],
      [turn('v5im', '取消酒店预算；还是重新启用酒店预算 800 元')],
    ]) {
      const reEn = buildNextCheckpointState(s1, {
        epochNo: 2, goals: [], constraints: ['取消酒店预算', '还是重新启用酒店预算 800 元'], llmConstraints: ['酒店预算上限 800 元'],
        turnsToCompact: turns,
      })
      expect(reEn.items.filter((i) => i.section === 'constraint' && i.status === 'active').map((i) => i.text)).toEqual(['酒店预算 800 元'])
      const reEnUpd = buildNextCheckpointState(reEn, {
        epochNo: 3, goals: [], constraints: ['酒店预算改为 1,300 元'], turnsToCompact: [turn('v5ru', '酒店预算改为 1,300 元')],
      })
      expect(reEnUpd.items.filter((i) => i.section === 'constraint' && i.status === 'active').map((i) => i.text)).toEqual(['酒店预算改为 1,300 元'])
    }

    // Anchor guards: interrogative skipped, real negative containing "么" preserved
    expect(extractAnchors('要不要恢复酒店必须带泳池？').filter(([k]) => k === 'constraints')).toEqual([])
    expect(extractAnchors('不要订这么远的酒店').some(([k, v]) => k === 'constraints' && v.includes('不要订这么远的酒店'))).toBe(true)

    // LLM direct jump 1000 -> 2000 prunes all 19 intermediate quotes
    const detQuotes = Array.from({ length: 20 }, (_, i) => `「酒店预算上限改为 ${1050 + i * 50} 元」`)
    const jumpMerged = mergeCheckpointQuotes({
      epochNo: 2, priorQuotes: ['「酒店预算上限 1000 元」'], currentDeterministic: detQuotes, currentLlm: ['「酒店预算上限改为 2000 元」'],
      supersededItemIds: new Set(['c1-1']), supersededTexts: ['酒店预算上限 1000 元'], activeConstraintTexts: ['酒店预算上限 2000 元'],
      contradictsActive: isQuoteContradictedByActive,
    })
    expect(jumpMerged.quotes).toEqual(['「酒店预算上限改为 2000 元」'])

    // Production compaction: comma split cancel+add, model-less partial cancel, 保留 no-dup, AND "酒店预算，改为 1300 元"
    const home = mkdtempSync(join(tmpdir(), 'aide-r3-v4-prod-'))
    dirs.push(home)
    const db = openDatabase(join(home, 'aide.sqlite'))
    const base = Date.now() - 200_000
    const addT = (id: string, q: string, offset: number) =>
      db.prepare(`INSERT INTO turns(id,question,answer,state,topic,kind,created) VALUES(?,?,'好的','done',1,'chat',?)`).run(id, q, base + offset)
    const padTail = (prefix: string, startOff: number) => { for (let i = 1; i <= 4; i++) addT(`aaaaaaaa-aaaa-4aaa-8aaa-${prefix}${i}`, `尾聊 ${prefix}${i} ` + '字'.repeat(120), startOff + i * 1000) }
    addT('aaaaaaaa-aaaa-4aaa-8aaa-000000000001', '酒店必须带泳池，北京酒店预算 800 元，上海酒店预算 1200 元', 1000)
    padTail('00000000001', 2000)
    await runStage2TopicCompaction({ db, topic: 1, budgetTokens: 4000, tailBudgetTokens: 200, modelConfig: null })
    addT('aaaaaaaa-aaaa-4aaa-8aaa-000000000020', '取消酒店必须带泳池，新增酒店预算 800 元；取消北京酒店预算，保留上海酒店预算', 20_000)
    padTail('00000000003', 25_000)
    await runStage2TopicCompaction({ db, topic: 1, budgetTokens: 4000, tailBudgetTokens: 200, modelConfig: null })
    const latest = parseCheckpointState(loadLatestEpoch(db, 1)!.state_json)
    const activeTexts = latest.items.filter((i) => i.section === 'constraint' && i.status === 'active').map((i) => i.text)
    const cancelledTexts = latest.items.filter((i) => i.section === 'constraint' && i.status === 'cancelled').map((i) => i.text)
    expect(cancelledTexts.some((t) => t.includes('泳池'))).toBe(true)
    expect(cancelledTexts.some((t) => t.includes('北京酒店预算'))).toBe(true)
    expect(activeTexts.some((t) => t.includes('上海酒店预算'))).toBe(true)
    expect(activeTexts.some((t) => t.includes('酒店预算 800 元'))).toBe(true)
    addT('aaaaaaaa-aaaa-4aaa-8aaa-000000000040', '取消上海酒店预算，酒店预算，改为 1300 元', 40_000)
    padTail('00000000005', 45_000)
    await runStage2TopicCompaction({ db, topic: 1, budgetTokens: 4000, tailBudgetTokens: 200, modelConfig: null })
    const latest3 = parseCheckpointState(loadLatestEpoch(db, 1)!.state_json)
    expect(latest3.items.filter((i) => i.status === 'active' && i.text.includes('上海酒店预算'))).toEqual([])
    expect(latest3.items.some((i) => i.section === 'constraint' && i.status === 'active' && i.text.includes('1300'))).toBe(true)
  })
})
