import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, onTestFinished, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { createBackup, restoreBackup } from '../apps/server/src/modules/backup/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { buildNextCheckpointState, emptyCheckpointState } from '../apps/server/src/modules/chat/checkpoint-state.js'
import { buildRollingCheckpoint, parseCheckpointSections } from '../apps/server/src/modules/chat/compaction.js'
import { sessionSearchTool } from '../apps/server/src/modules/chat/session-search-tool.js'
import { createChatRuntime } from '../apps/server/src/modules/chat/runtime.js'
import { createTurnTaint } from '../apps/server/src/modules/chat/taint-lock.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import {
  hasLocalOnnxWeights,
  numbersMatchEvidence,
  openLedgers,
  openMemory,
  verifyCrossTurnNegotiation,
} from '../apps/server/src/modules/memory/index.js'
import { applyImmutableToolProjection, TOOL_RESULT_BUDGET } from '../apps/server/src/adapters/pi/index.js'
import type { AgentMessage } from '@earendil-works/pi-agent-core'

function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('Codex red-team audit regression closure (P1-01..P1-08 & P2-01..P2-12)', () => {
  test('P1-01: stopping an archived deferred turn resets compaction_epochs cleanly so backup verifyJournal succeeds', async () => {
    const home = tempDir('aide-p101-')
    const backupDir = tempDir('aide-p101-bak-')
    const restoreDir = tempDir('aide-p101-res-')
    const db = openDatabase(home)
    onTestFinished(() => { db.close() })
    writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: 'https://synthetic.invalid/v1', key: 'sk-test', model: 'm' }))
    const memory = openMemory(db)
    const chat = openChat(db, openAccount(home, db).model, openDelegations(db), memory, undefined, { home })
    onTestFinished(() => chat.shutdown(0))

    // Seed an archived turn that also has a pending deferred call
    const deferredTurnId = randomUUID()
    const epochId = randomUUID()
    db.prepare("INSERT INTO turns(id,topic,kind,question,answer,state,created,compacted,compaction_epoch_id,compacted_generation) VALUES(?,1,'chat','旧问题','待确认','done',1000,1,?,0)")
      .run(deferredTurnId, epochId)
    db.prepare(`INSERT INTO compaction_epochs(id,topic,epoch_no,summary,state_json,member_ids_json,member_count,through_rowid,created_at)
      VALUES(?,1,1,'## 1. 当前目标与待办\n- 测试','{"version":1,"items":[],"epochs":[]}',?,1,1,1000)`)
      .run(epochId, JSON.stringify([deferredTurnId]))
    db.prepare("UPDATE chat_topics SET compacted_through_rowid=1, compaction_count=1, checkpoint_summary='## 1. 当前目标与待办\n- 测试' WHERE id=1").run()
    db.prepare(`INSERT INTO runs(id,topic,turn_id,generation,trigger_kind,state,started_at) VALUES('run-p101',1,?,0,'web','deferred',1000)`).run(deferredTurnId)
    db.prepare(`INSERT INTO deferred_calls(id,topic,run_id,turn_id,generation,round,ordinal,kind,tool_call_id,tool_name,canonical_key,
      command_json,summary,ui_payload_json,frozen_system,frozen_tools_json,frozen_messages_json,cancelled_siblings_json,
      loop_state_json,model_binding_json,sources_json,frozen_prefix_hash,status,tainted,memory_disabled,created_at)
      VALUES('def-p101',1,'run-p101',?,0,0,0,'taint_approval','call_1','remember','k1',
      '{}','确认','{}','sys','[]','[]','[]','{}','{}','{}','hash1','pending',1,0,1000)`)
      .run(deferredTurnId)
    db.prepare(`INSERT INTO session_events(run_id,seq,topic,kind,payload_json,created_at)
      VALUES('run-p101',1,1,'deferred_wait','{"deferredId":"def-p101"}',1000)`).run()

    expect(chat.stop(deferredTurnId)).toBe(202)
    const row = db.prepare('SELECT state, compacted, compaction_epoch_id FROM turns WHERE id=?').get(deferredTurnId) as
      { state: string; compacted: number; compaction_epoch_id: string | null }
    expect(row).toEqual({ state: 'interrupted', compacted: 0, compaction_epoch_id: null })
    expect(db.prepare('SELECT invalidated_at FROM compaction_epochs WHERE id=?').pluck().get(epochId)).not.toBeNull()

    // Backup + restore MUST pass verifyJournal with zero errors
    createBackup(db, home, backupDir)
    restoreBackup(backupDir, restoreDir)
    const restoredDb = openDatabase(restoreDir)
    onTestFinished(() => { restoredDb.close() })
    expect(restoredDb.prepare('SELECT state, compacted, compaction_epoch_id FROM turns WHERE id=?').get(deferredTurnId)).toEqual({
      state: 'interrupted',
      compacted: 0,
      compaction_epoch_id: null,
    })
  })

  test('P1-02: T2 immutable projection preserves earlier tool results and images under production TOOL_RESULT_BUDGET (48,000)', () => {
    const projected = new WeakMap<object, AgentMessage>()
    const messages: AgentMessage[] = []
    let prevSnapshots: string[] = []
    // 5 x 8,000 + 1 x 15,000 = 55,000 > 48,000; step 6 fits remaining 8,000 without rewriting steps 1..5 or dropping image
    for (let step = 1; step <= 6; step++) {
      const text = `step-${step}-` + 'x'.repeat(step === 6 ? 15_000 : 7_990)
      const content =
        step === 1
          ? ([{ type: 'text', text }, { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }] as AgentMessage['content'])
          : ([{ type: 'text', text }] as AgentMessage['content'])
      messages.push({
        role: 'toolResult',
        toolCallId: `c${step}`,
        toolName: 'file_read',
        content,
        isError: false,
        timestamp: step * 1000,
      } as AgentMessage)
      const out = applyImmutableToolProjection(messages, projected, { maxTurnChars: TOOL_RESULT_BUDGET })
      const currentSnapshots = out.map(m => JSON.stringify(m.content))
      for (let i = 0; i < prevSnapshots.length; i++) {
        expect(currentSnapshots[i]).toBe(prevSnapshots[i])
      }
      const firstContent = out[0]!.content as { type: string }[]
      expect(firstContent.some(p => p.type === 'image')).toBe(true)
      prevSnapshots = currentSnapshots
    }
  })

  test('P1-04: cross-turn negotiation rejects negative user replies and substring number mismatches (80 vs 180)', () => {
    expect(numbersMatchEvidence('每晚酒店预算上限 80 元', '我建议每晚酒店预算上限 180 元')).toBe(false)
    expect(numbersMatchEvidence('每晚酒店预算上限 180 元', '我建议每晚酒店预算上限 180 元')).toBe(true)

    const base = { topic: 1, generation: 0, kind: 'chat', tainted: 0, historyTainted: 0, memoryDisabled: 0, secretBlocked: 0 }
    const option = '每晚酒店预算上限 180 元'
    const prev = { ...base, id: 't1', question: '酒店怎么选？', answer: '我建议' + option }

    expect(
      verifyCrossTurnNegotiation(prev, { ...base, id: 't2', question: '不接受这个建议', answer: '好的', adjacentToPrev: true }, {
        text: '每晚酒店预算上限 180 元',
        userConfirmQuote: '不接受这个建议',
        chosenOptionQuote: option,
      }).ok,
    ).toBe(false)

    expect(
      verifyCrossTurnNegotiation(prev, { ...base, id: 't3', question: '接受这个建议', answer: '好的', adjacentToPrev: true }, {
        text: '每晚酒店预算上限 80 元',
        userConfirmQuote: '接受这个建议',
        chosenOptionQuote: option,
      }).ok,
    ).toBe(false)

    expect(
      verifyCrossTurnNegotiation(prev, { ...base, id: 't4', question: '接受这个建议', answer: '好的', adjacentToPrev: true }, {
        text: '每晚酒店预算上限 180 元',
        userConfirmQuote: '接受这个建议',
        chosenOptionQuote: option,
      }).ok,
    ).toBe(true)
  })

  test('P1-05: multi-level synthesis invalidates transitively on primary source edit', () => {
    const home = tempDir('aide-p105-')
    const db = openDatabase(home)
    onTestFinished(() => { db.close() })
    const now = Date.UTC(2026, 9, 10)
    const memory = openMemory(db, { clock: () => now })

    const a = memory.consider({ source: 'user', tier: 'episodic', text: '出差选离地铁近的酒店甲', quote: '出差选离地铁近的酒店甲' }).memory!
    const b = memory.consider({ source: 'user', tier: 'episodic', text: '出差选离地铁近的酒店乙', quote: '出差选离地铁近的酒店乙' }).memory!
    const c = memory.consider({ source: 'user', tier: 'episodic', text: '出差选离地铁近的酒店丙', quote: '出差选离地铁近的酒店丙' }).memory!

    const revOf = (id: string) => Number(db.prepare('SELECT contentRevision FROM memories WHERE id=?').pluck().get(id))
    const s1 = memory.consider({
      source: 'model',
      origin: 'assistant_inferred',
      tier: 'episodic',
      text: '一级综合：偏好地铁口酒店',
      quote: '一级综合：偏好地铁口酒店',
      evidence: [
        { sourceKind: 'memory', sourceId: a.id, sourceRev: revOf(a.id), role: 'synthesis_support', quote: a.text },
        { sourceKind: 'memory', sourceId: b.id, sourceRev: revOf(b.id), role: 'synthesis_support', quote: b.text },
      ],
    }).memory!
    const s2 = memory.consider({
      source: 'model',
      origin: 'assistant_inferred',
      tier: 'episodic',
      text: '二级综合：稳定偏好步行可达地铁酒店',
      quote: '二级综合：稳定偏好步行可达地铁酒店',
      evidence: [
        { sourceKind: 'memory', sourceId: s1.id, sourceRev: revOf(s1.id), role: 'synthesis_support', quote: s1.text },
        { sourceKind: 'memory', sourceId: c.id, sourceRev: revOf(c.id), role: 'synthesis_support', quote: c.text },
      ],
    }).memory!

    expect(memory.visibleByIds([s1.id, s2.id]).map(m => m.id).sort()).toEqual([s1.id, s2.id].sort())
    memory.updateInline(a.id, { text: '出差选安静河景酒店甲' })
    // Both S1 and transitive S2 become immediately invisible to recall!
    expect(memory.visibleByIds([s1.id, s2.id])).toEqual([])
  })

  test('P1-06 & P1-07: distinct numeric constraints never collide and cancelling last constraint stays empty', async () => {
    const state1 = buildNextCheckpointState(emptyCheckpointState(), {
      epochNo: 1,
      goals: [],
      constraints: ['酒店预算上限 800 元', '酒店入住 3 晚', '会议开始时间 9 点', '会议结束时间 10 点'],
      turnsToCompact: [],
    })
    const activeTexts = state1.items.filter(i => i.status === 'active').map(i => i.text)
    expect(activeTexts).toContain('酒店预算上限 800 元')
    expect(activeTexts).toContain('酒店入住 3 晚')
    expect(activeTexts).toContain('会议开始时间 9 点')
    expect(activeTexts).toContain('会议结束时间 10 点')

    // Cancelling the sole tracked constraint must NOT resurrect it from priorSummary
    const prior = buildNextCheckpointState(emptyCheckpointState(), {
      epochNo: 1,
      goals: [],
      constraints: ['酒店预算上限 800 元'],
      turnsToCompact: [],
    })
    const cancelledState = buildNextCheckpointState(prior, {
      epochNo: 2,
      goals: [],
      constraints: ['[取消] 酒店预算上限 800 元'],
      turnsToCompact: [],
    })
    expect(cancelledState.items.filter(i => i.section === 'constraint' && i.status === 'active')).toEqual([])
    const afterCancel = await buildRollingCheckpoint({
      priorSummary: '## 2. 已确认结论与约束\n- 酒店预算上限 800 元',
      priorState: cancelledState,
      epochNo: 3,
      turnsToCompact: [{ id: 't2', kind: 'chat', question: '继续聊别的事', answer: '好的' }],
      anchors: [],
      budgetTokens: 2000,
      modelConfig: null,
    })
    expect(parseCheckpointSections(afterCancel).constraints).toEqual([])
  })

  test('P2-02, P2-03, P2-06, P2-11: topic reported_check, fail-closed expired delete, chronological recent=true, partial ONNX weights', async () => {
    const home = tempDir('aide-p2-')
    const db = openDatabase(home)
    onTestFinished(() => { db.close() })
    const now = Date.UTC(2026, 9, 10)
    const clock = () => now

    // P2-02: timer reports in topic=1 are visible to foreground reported_check on topic=1
    const timerLedger = openLedgers(db, { topic: 1, timer: 'tm-1' }, () => [], clock)
    db.transaction(() => {
      expect(timerLedger.claim(now, false, { key: 'event:v1', title: '版本 v1 发布' })).toBe(1)
    })()
    const fgLedger = openLedgers(db, { topic: 1 }, () => [], clock)
    expect(fgLedger.reports(undefined, '', 5).map(r => r.canonical_key)).toContain('event:v1')

    // P2-03: RAISE(IGNORE) blocking expired DELETE throws instead of silently returning 0
    db.prepare('UPDATE reported_items SET expires_at=? WHERE canonical_key=?').run(now - 1000, 'event:v1')
    db.exec(`CREATE TRIGGER block_expired_del BEFORE DELETE ON reported_items BEGIN SELECT RAISE(IGNORE); END;`)
    expect(() =>
      db.transaction(() => {
        timerLedger.claim(now, false, { key: 'event:v1', title: '版本 v1 再次发布' })
      })(),
    ).toThrow('过期报告去重记录未清理')
    db.exec('DROP TRIGGER block_expired_del')

    // P2-06: session_search recent=true preserves pure chronological order across topics
    const t2 = db.prepare("INSERT INTO chat_topics(kind,title,created,updated) VALUES('thread','新话题',?,?)").run(now, now).lastInsertRowid as number
    const olderCurrentTopic = randomUUID()
    const newerOtherTopic = randomUUID()
    const originId = randomUUID()
    db.prepare("INSERT INTO turns(id,topic,kind,question,answer,state,created) VALUES(?,?,'chat','较早本话题','答1','done',?)")
      .run(olderCurrentTopic, t2, now - 5000)
    db.prepare("INSERT INTO turns(id,topic,kind,question,answer,state,created) VALUES(?,1,'chat','更新主对话','答2','done',?)")
      .run(newerOtherTopic, now - 1000)
    db.prepare("INSERT INTO turns(id,topic,kind,question,answer,state,created) VALUES(?,?,'chat','当前提问','','writing',?)")
      .run(originId, t2, now)
    const runtime = createChatRuntime(db, openAccount(home, db).model, openDelegations(db), openMemory(db), undefined, { home, clock })
    const tool = sessionSearchTool(runtime, originId, t2, createTurnTaint())
    const text = String(await tool.execute({ recent: true, scope: 'all', limit: 5 }, new AbortController().signal))
    expect(text.indexOf('更新主对话')).toBeGreaterThan(-1)
    expect(text.indexOf('较早本话题')).toBeGreaterThan(-1)
    expect(text.indexOf('更新主对话')).toBeLessThan(text.indexOf('较早本话题'))

    // P2-11: partial ONNX weights missing tokenizer_config.json are NOT considered ready
    const partialDir = tempDir('aide-onnx-partial-')
    mkdirSync(join(partialDir, 'Xenova', 'paraphrase-multilingual-MiniLM-L12-v2', 'onnx'), { recursive: true })
    writeFileSync(join(partialDir, 'Xenova', 'paraphrase-multilingual-MiniLM-L12-v2', 'onnx', 'model_quantized.onnx'), 'stub')
    expect(hasLocalOnnxWeights(partialDir)).toBe(false)
  })
})
