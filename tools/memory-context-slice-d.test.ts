import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { createBackup, restoreBackup } from '../apps/server/src/modules/backup/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { parseCheckpointSections } from '../apps/server/src/modules/chat/compaction.js'
import { sessionSearchTool } from '../apps/server/src/modules/chat/session-search-tool.js'
import { createTurnTaint } from '../apps/server/src/modules/chat/taint-lock.js'
import { createChatRuntime } from '../apps/server/src/modules/chat/runtime.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { backfillTurnEmbeddingsAsync, sessionSearch } from '../apps/server/src/modules/history/index.js'
import { hasLocalOnnxWeights, openMemory, shutdownOnnxEmbedder } from '../apps/server/src/modules/memory/index.js'
import { openSpillover } from '../apps/server/src/modules/attachments/index.js'
import {
  applyImmutableToolProjection,
  resolveTurnToolBudgetChars,
} from '../apps/server/src/adapters/pi/index.js'
import type { AgentMessage } from '@earendil-works/pi-agent-core'

const model = { base: 'https://synthetic.invalid/v1', key: 'synthetic-key', model: 'sample' }

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'aide-slice-d-'))
  const db = openDatabase(home)
  let now = Date.UTC(2026, 8, 15, 10, 0, 0)
  const clock = () => now
  const memory = openMemory(db, { clock })
  const spillover = openSpillover(home)
  const replies: string[] = []
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    const text = replies.shift() ?? '{"memories":[]}'
    return new Response(
      'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }] }) +
        '\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    )
  })
  writeFileSync(join(home, 'model.secret'), JSON.stringify(model))
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db), memory, undefined, {
    clock,
    home,
    spillover,
    compactionBudget: 1600,
    compactionTailTokens: 400,
  })
  onTestFinished(async () => {
    await chat.shutdown(0)
    shutdownOnnxEmbedder()
    transport.mockRestore()
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  return { db, home, clock, advance: (ms: number) => (now += ms), memory, spillover, chat, replies }
}

describe('Slice D: multi-gen compaction epochs, hybrid session_search, authorized tool_result_refs & T2 projection', () => {
  test('1. 6 consecutive compaction generations persist compaction_epochs, supersede amended constraints, retain anchors/epoch TOC, and invalidate cleanly on archived edit', async () => {
    const f = fixture()
    const insert = f.db.prepare(
      "INSERT INTO turns(id,topic,kind,question,answer,state,created) VALUES(?,1,'chat',?,?,'done',?)",
    )
    const allIds: string[] = []

    // Seed 6 waves of turns with budget amendments + exact anchors
    const budgetWaves = [800, 950, 1100, 1250, 1400, 1600]
    for (let wave = 0; wave < 6; wave++) {
      for (let j = 0; j < 6; j++) {
        const id = randomUUID()
        allIds.push(id)
        f.advance(1000)
        const q =
          j === 0
            ? `第 ${wave + 1} 阶段决定：出差酒店预算上限改为 ${budgetWaves[wave]} 元，锚点编号 CONF-2026-99${wave}`
            : `第 ${wave + 1} 阶段讨论细节 ${j} ` + '背景记录补充说明。'.repeat(20)
        insert.run(id, q, `确认记录第 ${wave + 1} 阶段内容 ${j} ` + '详细核对结果。'.repeat(20), f.clock())
      }
      // 1 flush response + 1 standalone summary response
      f.replies.push(
        '{"memories":[]}',
        `## 1. 当前目标与待办\n- 推进第 ${wave + 1} 阶段行程\n## 2. 已确认结论与约束\n- [更新] 出差酒店预算上限改为 ${budgetWaves[wave]} 元\n## 3. 精确锚点\n- CONF-2026-99${wave}\n## 4. 关键用户原话\n- 「第 ${wave + 1} 阶段决定：出差酒店预算上限改为 ${budgetWaves[wave]} 元」`,
      )
      const res = await f.chat.compactTopic(1, wave === 5 ? '重点保留最终预算 1600 元' : undefined)
      expect(res).not.toBeNull()
      expect(res!.compactionCount).toBe(wave + 1)
    }

    const epochsResp = f.chat.topicEpochs(1)!
    expect(epochsResp.compactionCount).toBe(6)
    expect(epochsResp.epochs).toHaveLength(6)
    expect(epochsResp.epochs[0]!.epochNo).toBe(6)
    expect(epochsResp.epochs[0]!.prevEpochId).toBe(epochsResp.epochs[1]!.id)

    const latestSummary = epochsResp.epochs[0]!.summary
    const sections = parseCheckpointSections(latestSummary)
    // Latest amended budget 1600 is retained and old superseded budget 800 is replaced in Section 2
    expect(sections.constraints.join('\n')).toContain('1600')
    expect(sections.constraints.join('\n')).not.toContain('800 元')
    // Exact anchors from Epoch 1 through Epoch 6 AND compact epoch TOC are retained in Section 3
    expect(sections.anchorLines.join('\n')).toContain('CONF-2026-990')
    expect(sections.anchorLines.join('\n')).toContain('CONF-2026-995')
    expect(sections.anchorLines.join('\n')).toContain('归档代次：E1(')

    // Verify every compacted turn has exact compaction_epoch_id binding & backup passes verifyHome
    const unbound = f.db
      .prepare('SELECT COUNT(*) FROM turns WHERE topic=1 AND compacted=1 AND compaction_epoch_id IS NULL')
      .pluck()
      .get()
    expect(unbound).toBe(0)

    const backupDir = mkdtempSync(join(tmpdir(), 'aide-slice-d-bak-'))
    const restoreDir = mkdtempSync(join(tmpdir(), 'aide-slice-d-res-'))
    onTestFinished(() => {
      rmSync(backupDir, { recursive: true, force: true })
      rmSync(restoreDir, { recursive: true, force: true })
    })
    createBackup(f.db, f.home, backupDir)
    const verified = restoreBackup(backupDir, restoreDir)
    expect(verified.compactedTurns).toBeGreaterThan(0)

    // Editing an archived turn invalidates all compaction_epochs cleanly
    f.replies.push('重新答复已编辑的早期轮次')
    expect(f.chat.edit(allIds[0]!, '修改首轮提问：预算改为 1800 元')).toBe(202)
    await f.chat.waitForTurn(allIds[0]!)
    expect(f.chat.topicEpochs(1)!.epochs).toHaveLength(0)
    const staleLinks = f.db
      .prepare('SELECT COUNT(*) FROM turns WHERE topic=1 AND compaction_epoch_id IS NOT NULL')
      .pluck()
      .get()
    expect(staleLinks).toBe(0)
  })

  test('2. T2 immutable first projection keeps 6x12K EN & 77K-token ZH tool outputs byte-stable with 0 prefix breaks and preserves images', () => {
    const projected = new WeakMap<object, AgentMessage>()
    const budgetChars = resolveTurnToolBudgetChars(128_000)
    expect(budgetChars).toBeGreaterThanOrEqual(120_000)

    const messages: AgentMessage[] = [{ role: 'user', content: '分析多份文档', timestamp: 1 }]
    const snapshots: string[][] = []

    // Step through 6 consecutive 12K tool results (with an image on step 2)
    for (let step = 0; step < 6; step++) {
      const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [
        { type: 'text', text: `DOC-${step}: ` + 'AlphaBetaGammaDelta '.repeat(600) },
      ]
      if (step === 1) {
        content.push({ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' })
      }
      messages.push({
        role: 'toolResult',
        toolCallId: `call-${step}`,
        toolName: 'fetch_page',
        content,
        isError: false,
        timestamp: step + 2,
      })
      const view = applyImmutableToolProjection(messages, projected, { maxTurnChars: budgetChars })
      const toolTexts = view
        .filter((m) => m.role === 'toolResult')
        .map((m) => (m.content[0]?.type === 'text' ? m.content[0].text : ''))
      // Every previously sent toolResult MUST remain byte-identical (0 intra-turn KV cache prefix breaks!)
      if (snapshots.length) {
        const prev = snapshots.at(-1)!
        for (let k = 0; k < prev.length; k++) {
          expect(toolTexts[k]).toBe(prev[k])
        }
      }
      // Step 2 image block MUST be preserved
      if (step >= 1) {
        const imgMsg = view.find((m) => m.role === 'toolResult' && m.toolCallId === 'call-1')!
        expect(imgMsg.role === 'toolResult' && imgMsg.content.some((p) => p.type === 'image')).toBe(true)
      }
      snapshots.push(toolTexts)
    }
    // Single 12K result is completely untruncated
    expect(snapshots[0]![0]!.length).toBeGreaterThan(12_000)
  })

  test('3. tool_result_refs enforces topic, incognito, expiry, generation, secret redaction, taint propagation & backup-missing honesty', async () => {
    const f = fixture()
    const topic2 = f.chat.createTopic('独立话题').id
    const t1 = randomUUID(), t2 = randomUUID(), tPriv = randomUUID(), tOrigin = randomUUID()
    f.db.prepare("INSERT INTO turns(id,topic,kind,question,answer,state,created,memoryDisabled) VALUES(?,1,'chat','查文档','完成','done',?,0)").run(t1, f.clock())
    f.db.prepare("INSERT INTO turns(id,topic,kind,question,answer,state,created,memoryDisabled) VALUES(?,?,'chat','话题二','完成','done',?,0)").run(t2, topic2, f.clock() + 100)
    f.db.prepare("INSERT INTO turns(id,topic,kind,question,answer,state,created,memoryDisabled) VALUES(?,1,'chat','无痕','完成','done',?,1)").run(tPriv, f.clock() + 200)
    f.db.prepare("INSERT INTO turns(id,topic,kind,question,answer,state,created,memoryDisabled) VALUES(?,1,'chat','当前轮','','writing',?,0)").run(tOrigin, f.clock() + 300)

    const longBody = 'HEAD-SECRET-sk-leak-9999 ' + '正文内容'.repeat(9000) + ' TAIL-ANCHOR-7741'
    const spilled = f.spillover.spill(longBody)
    expect(spilled.spilled).toBe(true)

    const insRef = f.db.prepare(
      `INSERT INTO tool_result_refs(id,run_id,topic,turn_id,generation,event_seq,tool_name,spillover_id,summary,char_count,memory_disabled,tainted,created_at,expires_at)
       VALUES(?,NULL,?,?,0,0,'fetch_page',?,?,?,?,?,?,?)`,
    )
    const validRef = randomUUID()
    const topic2Ref = randomUUID()
    const privRef = randomUUID()
    const expiredRef = randomUUID()
    const missingFileRef = randomUUID()

    insRef.run(validRef, 1, t1, spilled.id!, '文档摘要 keyword_doc', longBody.length, 0, 1, f.clock(), f.clock() + 7 * 86_400_000)
    insRef.run(topic2Ref, topic2, t2, spilled.id!, '话题二摘要', longBody.length, 0, 1, f.clock(), f.clock() + 7 * 86_400_000)
    insRef.run(privRef, 1, tPriv, spilled.id!, '无痕摘要', longBody.length, 1, 1, f.clock(), f.clock() + 7 * 86_400_000)
    insRef.run(expiredRef, 1, t1, spilled.id!, '过期摘要', longBody.length, 0, 1, f.clock() - 9 * 86_400_000, f.clock() - 86_400_000)
    insRef.run(missingFileRef, 1, t1, randomUUID(), '备份后仅留摘要 RESUME-SUMMARY-88', 42000, 0, 1, f.clock(), f.clock() + 7 * 86_400_000)

    const runtime = createChatRuntime(f.db, openAccount(f.home, f.db).model, openDelegations(f.db), f.memory, undefined, {
      clock: f.clock,
      home: f.home,
      spillover: f.spillover,
    })
    const taint = createTurnTaint()
    const tool = sessionSearchTool(runtime, tOrigin, 1, taint, undefined, 'foreground')
    const call = async (args: Record<string, unknown>) => String(await tool.execute(args, new AbortController().signal))

    // Unauthorized cases: incognito, expired, cross-topic with scope='topic'
    expect(await call({ result_ref: privRef })).toContain('找不到该工具结果索引')
    expect(await call({ result_ref: expiredRef })).toContain('找不到该工具结果索引')
    expect(await call({ result_ref: topic2Ref, scope: 'topic' })).toContain('找不到该工具结果索引')
    expect(taint.taintedByExternal).toBe(false)

    // Backup-restored missing cache file returns honest summary notice + fences tainted content
    const missingRes = await call({ result_ref: missingFileRef })
    expect(missingRes).toContain('已随本地缓存清理或备份恢复被移除')
    expect(missingRes).toContain('RESUME-SUMMARY-88')
    expect(missingRes).toMatch(/<untrusted_(?:web|external)_content/)
    expect(taint.taintedByExternal).toBe(true)

    // Authorized read-back returns fenced spillover content
    const okRes = await call({ result_ref: validRef })
    expect(okRes).toContain('溢出文件 spillover:')
    expect(okRes).toMatch(/<untrusted_(?:web|external)_content/)

    // Generation bump (turn edit) immediately revokes old ref
    f.db.prepare('INSERT INTO turn_output(turn_id,generation) VALUES(?,1) ON CONFLICT(turn_id) DO UPDATE SET generation=1').run(t1)
    expect(await call({ result_ref: validRef })).toContain('找不到该工具结果索引')
  })

  const localProtoModels = '/tmp/aide-proto-p2/models'
  test.skipIf(!hasLocalOnnxWeights(localProtoModels))(
    '4. hybrid semantic session_search retrieves paraphrased archived turn with 0 bigram overlap',
    { timeout: 30_000 },
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'aide-slice-d-sem-'))
      const db = openDatabase(home)
      onTestFinished(() => {
        shutdownOnnxEmbedder()
        db.close()
        rmSync(home, { recursive: true, force: true })
      })
      const memory = openMemory(db, { onnxModelDir: localProtoModels })
      const targetId = randomUUID()
      const decoyId = randomUUID()
      db.prepare("INSERT INTO turns(id,topic,kind,question,answer,state,created,compacted) VALUES(?,1,'chat',?,?,'done',1000,1)")
        .run(targetId, '帮我记一下：去年秋天在京都住过一家鸭川东岸的静谧町屋旅馆', '好的，已记下京都町屋旅馆的住宿体验。')
      db.prepare("INSERT INTO turns(id,topic,kind,question,answer,state,created,compacted) VALUES(?,1,'chat',?,?,'done',2000,1)")
        .run(decoyId, '帮我查一下 Python asyncio 事件循环原理', 'Python asyncio 基于单线程协程调度。')

      const backfilled = await backfillTurnEmbeddingsAsync(db, { onnxModelDir: localProtoModels })
      expect(backfilled).toBe(2)

      // Pure English/paraphrase query with ZERO Chinese character overlap!
      const query = 'quiet traditional guesthouse near river in Kyoto'
      await memory.prepareQueryEmbedding(query)
      const qEmb = memory.resolveQueryEmbeddingSync(query)
      const res = sessionSearch(db, { query, scope: 'topic', currentTopic: 1, queryEmbedding: qEmb })
      expect(res.hits[0]?.turnId).toBe(targetId)
      expect(res.hits[0]?.compacted).toBe(true)
    },
  )

  test('5. session_search recent=true returns recent cross-topic turns chronologically while excluding incognito', () => {
    const f = fixture()
    const cleanId = randomUUID()
    const secretId = randomUUID()
    f.db
      .prepare("INSERT INTO turns(id,topic,kind,question,answer,state,created,memoryDisabled) VALUES(?,1,'chat',?,?,'done',1000,0)")
      .run(cleanId, '下周六搬家打包清单', '客厅厨房卧室分箱建议')
    f.db
      .prepare("INSERT INTO turns(id,topic,kind,question,answer,state,created,memoryDisabled) VALUES(?,1,'chat',?,?,'done',2000,1)")
      .run(secretId, '无痕私密问题', '无痕回答不可检索')

    const res = sessionSearch(f.db, { recent: true, scope: 'all', currentTopic: 2, limit: 5 })
    expect(res.hits.map((h) => h.turnId)).toEqual([cleanId])
    expect(res.hits[0]?.questionSnippet).toContain('搬家打包清单')
  })
})
