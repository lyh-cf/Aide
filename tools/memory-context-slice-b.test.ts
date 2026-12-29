import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { extractDurableMemories } from '../apps/server/src/modules/chat/memory-flush.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import {
  factGroundedInQuote,
  numbersMatchEvidence,
  openMemory,
  verifyCrossTurnNegotiation,
} from '../apps/server/src/modules/memory/index.js'

const model = { base: 'https://synthetic.invalid/v1', key: 'synthetic-key', model: 'sample' }

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'aide-slice-b-'))
  const db = openDatabase(home)
  let now = Date.UTC(2026, 8, 1, 9, 0, 0)
  const clock = () => now
  const memory = openMemory(db, { clock })
  const steps: (string | { name: string; args: object } | (() => string))[] = []
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    const next = steps.shift() ?? '完成'
    const input = typeof next === 'function' ? next() : next
    const delta =
      typeof input === 'string'
        ? { content: input }
        : { tool_calls: [{ index: 0, id: randomUUID(), type: 'function', function: { name: input.name, arguments: JSON.stringify(input.args) } }] }
    return new Response(
      'data: ' +
        JSON.stringify({
          choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: typeof input === 'string' ? 'stop' : 'tool_calls' }],
        }) +
        '\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    )
  })
  writeFileSync(join(home, 'model.secret'), JSON.stringify(model))
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db), memory, undefined, { clock })
  const ask = async (question: string) => (await chat.askAndWait({ id: randomUUID(), question })).turn!
  onTestFinished(async () => {
    await chat.shutdown(0)
    transport.mockRestore()
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  return { db, home, clock, advance: (ms: number) => (now += ms), memory, steps, ask }
}

describe('Slice B: memory evidence, numeric verification, negotiation, conflict check & Dreaming v2', () => {
  test('1. numbersMatchEvidence & factGroundedInQuote block numeric tampering (18000 -> 26500)', () => {
    expect(numbersMatchEvidence('用户月租预算 26500 元', '我月租预算 18000 元')).toBe(false)
    expect(numbersMatchEvidence('用户月租预算 18000 元', '我月租预算 18000 元')).toBe(true)
    expect(factGroundedInQuote('用户月租预算 26500 元', '我月租预算 18000 元', '我月租预算 18000 元')).toBe(false)
    expect(factGroundedInQuote('用户月租预算 18000 元', '我月租预算 18000 元', '我月租预算 18000 元')).toBe(true)
  })

  test('2. cross-turn negotiation matrix accepts clean adjacent turns and blocks taint, cross-topic, clarification, opt-out & number tamper', async () => {
    const cleanPrev = {
      id: 't1', topic: 1, generation: 0, kind: 'chat',
      question: '周会怎么排比较好？',
      answer: '建议选方案 B：每周三上午 10:00 开周会，每次 30 分钟。',
      tainted: 0, historyTainted: 0, memoryDisabled: 0, secretBlocked: 0,
    }
    const cleanCurr = {
      id: 't2', topic: 1, generation: 0, kind: 'chat',
      question: '就定方案 B 吧，记住以后都按这个来',
      answer: '好的',
      tainted: 0, historyTainted: 0, memoryDisabled: 0, secretBlocked: 0,
      adjacentToPrev: true,
    }
    expect(
      verifyCrossTurnNegotiation(cleanPrev, cleanCurr, {
        text: '每周三上午 10:00 开周会，每次 30 分钟',
        userConfirmQuote: '就定方案 B 吧',
        chosenOptionQuote: '方案 B：每周三上午 10:00 开周会，每次 30 分钟',
      }).ok,
    ).toBe(true)

    // Tainted prev answer blocked
    expect(
      verifyCrossTurnNegotiation({ ...cleanPrev, tainted: 1 }, cleanCurr, {
        text: '每周三上午 10:00 开周会，每次 30 分钟',
        userConfirmQuote: '就定方案 B 吧',
        chosenOptionQuote: '方案 B：每周三上午 10:00 开周会，每次 30 分钟',
      }).ok,
    ).toBe(false)

    // Cross-topic or non-adjacent blocked
    expect(
      verifyCrossTurnNegotiation(cleanPrev, { ...cleanCurr, topic: 2 }, {
        text: '每周三上午 10:00 开周会，每次 30 分钟',
        userConfirmQuote: '就定方案 B 吧',
        chosenOptionQuote: '方案 B：每周三上午 10:00 开周会，每次 30 分钟',
      }).ok,
    ).toBe(false)
    expect(
      verifyCrossTurnNegotiation(cleanPrev, { ...cleanCurr, adjacentToPrev: false }, {
        text: '每周三上午 10:00 开周会，每次 30 分钟',
        userConfirmQuote: '就定方案 B 吧',
        chosenOptionQuote: '方案 B：每周三上午 10:00 开周会，每次 30 分钟',
      }).ok,
    ).toBe(false)

    // Numeric tamper blocked
    expect(
      verifyCrossTurnNegotiation(cleanPrev, cleanCurr, {
        text: '每周三上午 10:00 开周会，每次 45 分钟',
        userConfirmQuote: '就定方案 B 吧',
        chosenOptionQuote: '方案 B：每周三上午 10:00 开周会，每次 30 分钟',
      }).ok,
    ).toBe(false)

    // Clarification card options stripped and blocked
    expect(
      verifyCrossTurnNegotiation(
        { ...cleanPrev, answer: '[已向用户确认关键偏好：1. 方案 B：每周三上午 10:00 开周会]' },
        cleanCurr,
        {
          text: '每周三上午 10:00 开周会',
          userConfirmQuote: '就定方案 B 吧',
          chosenOptionQuote: '方案 B：每周三上午 10:00 开周会',
        },
      ).ok,
    ).toBe(false)

    // Owner opt-out blocked
    expect(
      verifyCrossTurnNegotiation(cleanPrev, { ...cleanCurr, question: '就定方案 B 吧，但是别记住' }, {
        text: '每周三上午 10:00 开周会，每次 30 分钟',
        userConfirmQuote: '就定方案 B 吧',
        chosenOptionQuote: '方案 B：每周三上午 10:00 开周会，每次 30 分钟',
      }).ok,
    ).toBe(false)

    // End-to-end extractDurableMemories captures cross-turn negotiation with dual evidence
    const f = fixture()
    f.steps.push(
      JSON.stringify({
        memories: [
          {
            turnId: 't2',
            prevTurnId: 't1',
            text: '每周三上午 10:00 开周会，每次 30 分钟',
            quote: '就定方案 B 吧',
            chosenOptionQuote: '方案 B：每周三上午 10:00 开周会，每次 30 分钟',
            topicKey: 'schedule:weekly_standup',
            category: 'schedule',
          },
        ],
      }),
    )
    const extracted = await extractDurableMemories(model, [cleanPrev, cleanCurr])
    expect(extracted).toHaveLength(1)
    expect(extracted[0]!.topicKey).toBe('schedule:weekly_standup')
    expect(extracted[0]!.category).toBe('schedule')
    expect(extracted[0]!.evidence).toHaveLength(2)
    expect(extracted[0]!.evidence!.map(e => e.role)).toEqual(['assistant_proposal', 'owner_acceptance'])
  })

  test('3. foreground remember pre-write conflict check prompts candidate id and allows same-turn follow-up replaces', async () => {
    const f = fixture()
    const oldMem = f.memory.consider({
      source: 'user',
      tier: 'core',
      text: '每天早上喝美式咖啡',
      quote: '我每天早上喝美式咖啡',
      category: 'diet',
    }).memory!
    expect(oldMem.status).toBe('active')

    // Turn 1: unrelated travel memory stores immediately with zero false conflict warning
    f.steps.push(
      {
        name: 'remember',
        args: { text: '出差航班优先选靠窗座位', quote: '我出差航班优先选靠窗座位', scope: 'global', tier: 'core', category: 'travel' },
      },
      '已记住你的靠窗偏好。',
    )
    await f.ask('我出差航班优先选靠窗座位，帮我记住')
    expect(f.memory.list().filter(m => m.status === 'active')).toHaveLength(2)

    // Turn 2: conflicting coffee preference without `replaces` triggers pre-write conflict warning;
    // same-turn follow-up call with `replaces` succeeds without hitting per-turn dedupe lock!
    f.steps.push(
      {
        name: 'remember',
        args: { text: '现在不喝美式咖啡，改喝燕麦拿铁', quote: '我现在不喝美式咖啡，改喝燕麦拿铁', scope: 'global', tier: 'core', category: 'diet' },
      },
      {
        name: 'remember',
        args: {
          text: '现在不喝美式咖啡，改喝燕麦拿铁',
          quote: '我现在不喝美式咖啡，改喝燕麦拿铁',
          scope: 'global',
          tier: 'core',
          category: 'diet',
          replaces: oldMem.id,
        },
      },
      '已更新你的咖啡偏好。',
    )
    const turn2 = await f.ask('我现在不喝美式咖啡，改喝燕麦拿铁，请记住')
    expect(turn2.state).toBe('done')

    const all = f.memory.list()
    const oldAfter = all.find(m => m.id === oldMem.id)!
    const newMem = all.find(m => m.text.includes('燕麦拿铁'))!
    expect(oldAfter.status).toBe('superseded')
    expect(oldAfter.supersededBy).toBe(newMem.id)
    expect(newMem.status).toBe('active')
    expect(newMem.supersedes).toBe(oldMem.id)
    expect(newMem.evidence?.some(e => e.role === 'owner_statement')).toBe(true)
  })

  test('4. Dreaming v2 supersedes non-2-slot core preferences, synthesizes >=2 owner episodes, and immediately invalidates synthesis on source forget', async () => {
    const f = fixture()
    const oldPref = f.memory.consider({
      source: 'user',
      tier: 'core',
      text: '出差酒店每晚预算上限 800 元',
      quote: '我出差酒店每晚预算上限 800 元',
      category: 'travel',
    }).memory!
    const ep1 = f.memory.consider({
      source: 'user',
      tier: 'episodic',
      text: '三月底去成都出差，订了安静的商务酒店',
      quote: '三月底去成都出差，订了安静的商务酒店',
      category: 'travel',
    }).memory!
    const ep2 = f.memory.consider({
      source: 'user',
      tier: 'episodic',
      text: '四月初去西安出差，选了隔音好的商务酒店',
      quote: '四月初去西安出差，选了隔音好的商务酒店',
      category: 'travel',
    }).memory!

    f.advance(60_000)
    const updateTurnId = randomUUID()
    f.db
      .prepare("INSERT INTO turns(id,topic,kind,question,answer,state,created) VALUES(?,1,'chat',?,'收到','done',?)")
      .run(updateTurnId, '今年出差酒店每晚预算提高到 1200 元了', f.clock())

    f.steps.push(
      JSON.stringify({
        episodicMerges: [],
        coreUpdates: [
          {
            sourceTurnId: updateTurnId,
            text: '今年出差酒店每晚预算提高到 1200 元',
            quote: '今年出差酒店每晚预算提高到 1200 元了',
            topicKey: 'travel:hotel_budget',
            category: 'travel',
            replacesId: oldPref.id,
          },
          // Duplicate claim on same replacesId must be rejected
          {
            sourceTurnId: updateTurnId,
            text: '出差酒店每晚预算 1200 元',
            quote: '今年出差酒店每晚预算提高到 1200 元了',
            replacesId: oldPref.id,
          },
        ],
        episodicSyntheses: [
          {
            summary: '出差住宿持续偏好安静且隔音良好的商务酒店',
            sourceMemoryIds: [ep1.id, ep2.id],
            category: 'travel',
            triggers: ['商务酒店', '出差住宿'],
          },
          // Single-source synthesis must be rejected
          {
            summary: '单条线索不应综合',
            sourceMemoryIds: [ep1.id],
            category: 'travel',
          },
        ],
      }),
    )

    const dream1 = await f.memory.runDream({ trigger: 'manual', model })
    expect(dream1.status).toBe('completed')
    expect('stats' in dream1 && dream1.stats.coreUpdates).toBe(1)
    expect('stats' in dream1 && dream1.stats.synthesized).toBe(1)

    const afterDream = f.memory.list()
    expect(afterDream.find(m => m.id === oldPref.id)!.status).toBe('superseded')
    const upgraded = afterDream.find(m => m.text.includes('1200 元'))!
    expect(upgraded.status).toBe('active')
    expect(upgraded.topicKey).toBe('travel:hotel_budget')
    expect(afterDream.find(m => m.id === oldPref.id)!.supersededBy).toBe(upgraded.id)

    // Raw owner episodes remain intact; synthesis is assistant_inferred + durable with synthesis_support lineage
    expect(afterDream.find(m => m.id === ep1.id)!.status).toBe('active')
    expect(afterDream.find(m => m.id === ep2.id)!.status).toBe('active')
    const synth = afterDream.find(m => m.text.includes('安静且隔音良好的商务酒店'))!
    expect(synth.origin).toBe('assistant_inferred')
    expect(synth.memoryKind).toBe('durable')
    expect(synth.evidence?.filter(e => e.role === 'synthesis_support').map(e => e.sourceId).sort()).toEqual([ep1.id, ep2.id].sort())
    expect([...f.memory.modelCandidates()].some(m => m.id === synth.id)).toBe(true)

    // Immediate invalidation: forgetting 1 supporting episode immediately hides the derived synthesis from modelCandidates
    // even BEFORE the next Dreaming run!
    expect(f.memory.forget(ep1.id)).toBe(true)
    expect([...f.memory.modelCandidates()].some(m => m.id === synth.id)).toBe(false)

    // Next Dreaming run physically expires the stale synthesis deterministically in Phase A (even without an LLM call)
    f.advance(60_000)
    const dream2 = await f.memory.runDream({ trigger: 'manual', model: null })
    expect(dream2.status).toBe('completed')
    expect('stats' in dream2 ? dream2.stats.expired : 0).toBeGreaterThanOrEqual(1)
    expect(f.memory.list().find(m => m.id === synth.id)!.status).toBe('expired')
  })
})
