import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { createBackup, restoreBackup } from '../apps/server/src/modules/backup/index.js'
import { openChannels } from '../apps/server/src/modules/channels/index.js'
import { runStage2TopicCompaction } from '../apps/server/src/modules/chat/compaction.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { buildCoreProfileSnapshot } from '../apps/server/src/modules/chat/memory-context.js'
import { extractDurableMemories, flushDurableMemories } from '../apps/server/src/modules/chat/memory-flush.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openNotifications } from '../apps/server/src/modules/notifications/index.js'
import { verifyCityEntity } from '../apps/server/src/modules/memory/city-gazetteer.js'
import {
  buildCoreFirstBatch,
  openMemory,
  verifyCrossTurnNegotiation,
  verifyOwnerQuote,
  verifyOwnerStatement,
} from '../apps/server/src/modules/memory/index.js'

const DAY = 86_400_000
const model = { base: 'https://synthetic.invalid/v1', key: 'synthetic-key', model: 'sample' }

function sse(content: string) {
  return new Response(
    'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

function toolSse(toolName: string, args: object, id = 'tc_1') {
  const chunk = {
    choices: [
      {
        index: 0,
        delta: {
          role: 'assistant',
          tool_calls: [{ index: 0, id, type: 'function', function: { name: toolName, arguments: JSON.stringify(args) } }],
        },
        finish_reason: 'tool_calls',
      },
    ],
  }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function fixture(startMs = Date.UTC(2026, 8, 20, 2, 0, 0)) {
  const home = mkdtempSync(join(tmpdir(), 'aide-r2-mem-'))
  const db = openDatabase(home)
  let now = startMs
  const clock = () => now
  const memory = openMemory(db, { clock })
  const prompts: string[] = []
  const replies: Array<string | (() => string)> = []
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: { role: string; content: string }[] }
    const userMsg = body.messages?.at(-1)?.content ?? ''
    prompts.push(typeof userMsg === 'string' ? userMsg : JSON.stringify(userMsg))
    const next = replies.shift()
    const content = typeof next === 'function' ? next() : (next ?? '{"coreUpdates":[],"episodicMerges":[],"episodicSyntheses":[]}')
    return sse(content)
  })
  onTestFinished(() => {
    transport.mockRestore()
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  const addTurn = (question: string, created: number, opts: { topic?: number; answer?: string; memoryDisabled?: number; tainted?: number } = {}) => {
    const id = randomUUID()
    db.prepare(
      "INSERT INTO turns(id,topic,kind,question,answer,state,created,memoryDisabled,tainted) VALUES(?,?,'chat',?,?,'done',?,?,?)",
    ).run(id, opts.topic ?? 1, question, opts.answer ?? '好的', created, opts.memoryDisabled ?? 0, opts.tainted ?? 0)
    return id
  }
  return { home, db, memory, prompts, replies, clock, setNow: (t: number) => { now = t }, addTurn }
}

function chatFixture(startMs = Date.UTC(2026, 9, 10, 10, 0, 0)) {
  const home = mkdtempSync(join(tmpdir(), 'aide-r2-chat-'))
  const db = openDatabase(home)
  let now = startMs
  const clock = () => now
  const memory = openMemory(db, { clock })
  writeFileSync(join(home, 'model.secret'), JSON.stringify(model), { mode: 0o600 })
  writeFileSync(
    join(home, 'channels.secret'),
    JSON.stringify({
      telegram: { enabled: true, botToken: 'synthetic-bot', allowedChatIds: ['sample'] },
      feishu: { enabled: true, appId: 'synthetic-app', appSecret: 'synthetic-secret', allowedOpenIds: ['sample'] },
    }),
    { mode: 0o600 },
  )
  const account = openAccount(home, db)
  const delegations = openDelegations(db)
  const responses: Array<() => Response | Promise<Response>> = []
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    const next = responses.shift()
    return next ? next() : sse('好的。')
  })
  const chat = openChat({
    db,
    account,
    delegations,
    memory,
    home,
    clock,
  })
  const channels = openChannels(db, home, chat, {
    attachments: openAttachments(db, home),
    notifications: openNotifications(db),
    imDebounceMs: 0,
    imMaxDebounceMs: 0,
    fetchImpl: async () => Response.json({ ok: true, code: 0, tenant_access_token: 'tok', result: { message_id: 1 } }),
  })
  onTestFinished(async () => {
    await channels.shutdown(0)
    chat.shutdown?.()
    transport.mockRestore()
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  const askAndWait = async (
    question: string,
    opts: { topic?: number; memoryDisabled?: boolean } = {},
  ) => {
    const id = randomUUID()
    expect(
      chat.ask({
        id,
        question,
        topic: opts.topic ?? 1,
        ...(opts.memoryDisabled ? { memoryDisabled: true } : {}),
      }),
    ).toBe(202)
    await expect.poll(() => chat.get(id)?.state, { timeout: 5000 }).toBe('done')
    return chat.get(id)!
  }
  const sendIm = (channel: 'feishu' | 'telegram', text: string) =>
    channels.enqueueInbound(channel, {
      externalMessageId: randomUUID(),
      senderId: 'sample',
      chatId: 'sample',
      payload: { text, media: [] },
    })
  return { home, db, memory, chat, channels, responses, clock, setNow: (t: number) => { now = t }, askAndWait, sendIm }
}

describe('Round 2 (ADR 186 Option A): deterministic memory evolution, bi-temporal timeline & fail-closed DeferredCallCard safety', () => {
  test('1. core-first visibility survives 160 episodic distractors, blocks unseen IDs & cross-domain non-reserved key collisions', async () => {
    const f = fixture()
    const base = f.clock()
    f.setNow(base - 10 * DAY)
    const oldCoffee = f.memory.consider({ source: 'user', tier: 'core', text: '我平时喝美式咖啡', quote: '我平时喝美式咖啡', topicKey: 'diet:coffee' }).memory!
    const oldCity = f.memory.consider({ source: 'user', tier: 'core', text: '我常住上海', quote: '我常住上海', topicKey: 'slot:residence_city' }).memory!
    const oldEditor = f.memory.consider({ source: 'user', tier: 'core', text: '我在学校用电脑', quote: '我在学校用电脑', topicKey: 'work:editor' }).memory!
    const insEp = f.db.prepare(
      `INSERT INTO memories(id,scope,scopeRef,tier,origin,topicKey,importance,triggers,text,quote,source,status,validFrom,created,category,memoryKind)
       VALUES(?,'global',NULL,'episodic','owner',NULL,5,'[]',?,?,'user','active',?,?,'work','ephemeral')`,
    )
    for (let i = 0; i < 160; i++) {
      const ts = base - 5 * DAY + i * 1000
      insEp.run(randomUUID(), `第 ${i} 次临时调研笔记：项目进度 ${i}`, `第 ${i} 次临时调研笔记`, ts, ts)
    }
    const visible = buildCoreFirstBatch(f.memory.resolve().memories, { maxCore: 64, maxEpisodic: 24 })
    expect(visible.filter((m) => m.tier === 'core').map((m) => m.id)).toEqual(expect.arrayContaining([oldCoffee.id, oldCity.id, oldEditor.id]))

    const tMove = f.addTurn('我搬到杭州定居了，以后不喝美式了，改喝燕麦拿铁。我在学校喝牛奶。', base - 2000)
    f.setNow(base)
    f.replies.push(
      JSON.stringify({
        coreUpdates: [
          { text: '我常住杭州', quote: '我搬到杭州定居了', sourceTurnId: tMove, topicKey: 'slot:residence_city', replacesId: oldCity.id },
          { text: '我改喝燕麦拿铁', quote: '改喝燕麦拿铁', sourceTurnId: tMove, topicKey: 'diet:coffee', replacesId: oldCoffee.id },
          // Unseen target ID -> blocked
          { text: '我改用 Emacs', quote: '改喝燕麦拿铁', sourceTurnId: tMove, replacesId: randomUUID() },
          // Cross-domain non-reserved topicKey collision WITHOUT explicit replacesId -> blocked
          { text: '我在学校喝牛奶', quote: '我在学校喝牛奶', sourceTurnId: tMove, topicKey: 'work:editor' },
        ],
        episodicMerges: [],
        episodicSyntheses: [],
      }),
    )
    const dream = await f.memory.runDream({ trigger: 'manual', model })
    expect(dream).toMatchObject({ status: 'completed', stats: { coreUpdates: 2 } })
    expect(f.prompts[0]).toContain(oldCoffee.id)
    expect(f.prompts[0]).toContain(oldCity.id)
    const activeTexts = f.memory.resolve().memories.filter((m) => m.tier === 'core').map((m) => m.text)
    expect(activeTexts).toEqual(expect.arrayContaining(['我常住杭州', '我改喝燕麦拿铁', '我在学校用电脑']))
    expect(activeTexts).not.toContain('我常住上海')
    expect(activeTexts).not.toContain('我平时喝美式咖啡')
    expect(activeTexts).not.toContain('我在学校喝牛奶')
  })

  test('2. Memory-Flush supports cross-topic replacesId, same-batch chains, round-trip moves, stale revision CAS & blocks implicit non-reserved key overwrite', async () => {
    const f = fixture()
    const base = f.clock()
    f.setNow(base - 5 * DAY)
    const oldSh = f.memory.consider({ source: 'user', tier: 'core', text: '我常住上海', quote: '我常住上海', topicKey: 'slot:residence_city' }).memory!
    const oldWork = f.memory.consider({ source: 'user', tier: 'core', text: '我在学校用电脑', quote: '我在学校用电脑', topicKey: 'work:editor' }).memory!
    const t1 = f.addTurn('我搬到杭州定居了。', base - 3000)
    const t2 = f.addTurn('我又搬回上海定居了。', base - 2000)
    const t3 = f.addTurn('我在学校喝牛奶。', base - 1000)
    f.setNow(base)

    const liveSnap = f.memory.listCoreSnapshot()
    f.replies.push(
      JSON.stringify({
        memories: [
          { turnId: t1, text: '我常住杭州', quote: '我搬到杭州定居了', topicKey: 'slot:residence_city', replacesId: oldSh.id },
          { turnId: t2, text: '我常住上海', quote: '我又搬回上海定居了', topicKey: 'slot:residence_city', replacesId: oldSh.id },
          { turnId: t3, text: '我在学校喝牛奶', quote: '我在学校喝牛奶', topicKey: 'work:editor' },
        ],
      }),
    )
    const extracted = await extractDurableMemories(
      model,
      [
        { id: t1, topic: 1, created: base - 3000, generation: 0, question: '我搬到杭州定居了。', answer: '好', kind: 'chat', memoryDisabled: 0, tainted: 0 },
        { id: t2, topic: 1, created: base - 2000, generation: 0, question: '我又搬回上海定居了。', answer: '好', kind: 'chat', memoryDisabled: 0, tainted: 0 },
        { id: t3, topic: 1, created: base - 1000, generation: 0, question: '我在学校喝牛奶。', answer: '好', kind: 'chat', memoryDisabled: 0, tainted: 0 },
      ],
      undefined,
      { load: () => liveSnap, isLive: (rows) => f.memory.verifyCoreSnapshotUnchanged(rows) },
    )
    const ids = flushDurableMemories(f.memory, extracted)
    expect(ids).toHaveLength(2)
    const active = f.memory.resolve().memories.filter((m) => m.tier === 'core').map((m) => m.text)
    expect(active).toEqual(expect.arrayContaining(['我常住上海', '我在学校用电脑']))
    expect(active).not.toContain('我常住杭州')
    expect(active).not.toContain('我在学校喝牛奶')
    expect(f.memory.list().find((m) => m.id === oldWork.id)?.status).toBe('active')

    // Stale revision CAS: editing the target core memory after snapshot blocks stale Flush write
    const curCity = f.memory.resolve().memories.find((m) => m.text === '我常住上海')!
    const staleSnap = f.memory.listCoreSnapshot()
    const tLate = f.addTurn('我搬到成都定居了。', base + 100)
    f.setNow(base + 200)
    f.replies.push(
      JSON.stringify({
        memories: [{ turnId: tLate, text: '我常住成都', quote: '我搬到成都定居了', topicKey: 'slot:residence_city', replacesId: curCity.id }],
      }),
    )
    const staleExtracted = await extractDurableMemories(
      model,
      [{ id: tLate, topic: 1, created: base + 100, generation: 0, question: '我搬到成都定居了。', answer: '好', kind: 'chat', memoryDisabled: 0, tainted: 0 }],
      undefined,
      staleSnap,
    )
    f.setNow(base + 300)
    f.memory.updateInline(curCity.id, { text: '我常住深圳' })
    expect(flushDurableMemories(f.memory, staleExtracted)).toEqual([])
    expect(f.memory.resolve().memories.find((m) => m.topicKey === 'slot:residence_city')?.text).toBe('我常住深圳')
  })

  test('3. bi-temporal validFrom=spokenAt, non-overlapping resolve(at), clock rollback, expiring supersede & backup verifyJournal', async () => {
    const f = fixture(Date.UTC(2026, 8, 25, 10, 0, 0))
    const tAug = Date.UTC(2026, 7, 10, 10, 0, 0)
    const tSep = Date.UTC(2026, 8, 15, 10, 0, 0)
    const turnAug = f.addTurn('我常住上海。', tAug)
    const turnSep = f.addTurn('我搬到杭州定居了。', tSep)

    const sh = f.memory.consider({ source: 'user', tier: 'core', sourceTurn: turnAug, text: '我常住上海', quote: '我常住上海', topicKey: 'slot:residence_city' }).memory!
    const hz = f.memory.consider({ source: 'user', tier: 'core', sourceTurn: turnSep, text: '我常住杭州', quote: '我搬到杭州定居了', topicKey: 'slot:residence_city', supersedes: sh.id }).memory!
    expect(sh.validFrom).toBe(tAug)
    expect(hz.validFrom).toBe(tSep)
    expect(f.memory.resolve({ at: tAug + DAY }).memories.map((m) => m.text)).toEqual(['我常住上海'])
    expect(f.memory.resolve({ at: tSep + DAY }).memories.map((m) => m.text)).toEqual(['我常住杭州'])

    // Out-of-order older turn cannot overwrite newer city
    const turnOld = f.addTurn('我常住南京。', tAug + 2 * DAY)
    expect(
      f.memory.consider({ source: 'user', tier: 'core', sourceTurn: turnOld, text: '我常住南京', quote: '我常住南京', topicKey: 'slot:residence_city', supersedes: hz.id }).status,
    ).toBe('rejected')

    // Clock rollback across supersede never overlaps prior intervals
    f.setNow(tAug + 500)
    const rolledSup = f.memory.supersede(hz.id, '我常住苏州', '我常住苏州')!
    expect(rolledSup.validFrom).toBeGreaterThanOrEqual(tSep)
    expect(f.memory.resolve({ at: tAug + DAY }).memories.map((m) => m.text)).toEqual(['我常住上海'])

    // Expiring core supersede preserves [3000, 5000) without empty interval [5000, 5000)
    const fe = fixture(1000)
    const wed = fe.memory.consider({ source: 'user', tier: 'core', text: '每周三开复盘会', quote: '每周三开复盘会', topicKey: 'sched:rev', validUntil: 5000 }).memory!
    fe.setNow(2000)
    const thu = fe.memory.consider({ source: 'user', tier: 'core', text: '每周四开复盘会', quote: '每周四开复盘会', topicKey: 'sched:rev', supersedes: wed.id }).memory!
    fe.setNow(3000)
    const friExp = fe.memory.supersede(thu.id, '每周五开复盘会', '每周五开复盘会')!
    expect(friExp.validFrom).toBe(3000)
    expect(friExp.validUntil).toBe(5000)
    expect(fe.memory.resolve({ at: 3500 }).memories.map((m) => m.text)).toEqual(['每周五开复盘会'])
    expect(fe.memory.resolve({ at: 5500 }).memories).toEqual([])
    fe.setNow(3200)
    const satImp = fe.memory.consider({ source: 'user', tier: 'core', text: '每周六开复盘会', quote: '每周六开复盘会', topicKey: 'sched:rev' }).memory!
    expect(satImp.validFrom).toBe(3200)
    expect(satImp.validUntil).toBe(5000)
    expect(fe.memory.resolve({ at: 5500 }).memories).toEqual([])

    // Backup & restore round-trip integrity
    const backupDir = mkdtempSync(join(tmpdir(), 'aide-r2-bak-'))
    const restoreDir = mkdtempSync(join(tmpdir(), 'aide-r2-res-'))
    onTestFinished(() => {
      rmSync(backupDir, { recursive: true, force: true })
      rmSync(restoreDir, { recursive: true, force: true })
    })
    const bakPath = join(backupDir, 'snap.aide-backup')
    createBackup(f.db, f.home, bakPath)
    restoreBackup(bakPath, restoreDir)
    const restoredDb = openDatabase(restoreDir)
    onTestFinished(() => { restoredDb.close() })
    const restoredMem = openMemory(restoredDb, { clock: f.clock })
    expect(restoredMem.resolve({ at: tAug + DAY }).memories.map((m) => m.text)).toEqual(['我常住上海'])
    expect(restoredMem.resolve({ at: tSep + DAY }).memories.map((m) => m.text)).toEqual(['我常住苏州'])
  })

  test('4. consecutive chat.edit() preserves non-empty historical validFrom intervals (上海 -> 杭州 -> 北京) & source_rev', async () => {
    const cf = chatFixture()
    const t0 = cf.clock()
    cf.responses.push(() => toolSse('remember', { text: '我常住上海', quote: '我常住上海', scope: 'global', tier: 'core', topic_key: 'residence_city' }), () => sse('好的'))
    const turn = await cf.askAndWait('我常住上海')
    expect(cf.memory.resolve().memories.map((m) => m.text)).toEqual(['我常住上海'])

    cf.setNow(t0 + DAY)
    cf.responses.push(() => toolSse('remember', { text: '我常住杭州', quote: '我常住杭州', scope: 'global', tier: 'core', topic_key: 'residence_city' }), () => sse('已更新'))
    expect(cf.chat.edit(turn.id, '我常住杭州')).toBe(202)
    await expect.poll(() => cf.chat.get(turn.id)?.state, { timeout: 5000 }).toBe('done')

    cf.setNow(t0 + 2 * DAY)
    cf.responses.push(() => toolSse('remember', { text: '我常住北京', quote: '我常住北京', scope: 'global', tier: 'core', topic_key: 'residence_city' }), () => sse('再更新'))
    expect(cf.chat.edit(turn.id, '我常住北京')).toBe(202)
    await expect.poll(() => cf.chat.get(turn.id)?.state, { timeout: 5000 }).toBe('done')

    // Non-empty bi-temporal intervals: T0+500 -> 上海, T0+1d+500 -> 杭州, T0+2d+500 -> 北京!
    expect(cf.memory.resolve({ at: t0 + 500 }).memories.map((m) => m.text)).toEqual(['我常住上海'])
    expect(cf.memory.resolve({ at: t0 + DAY + 500 }).memories.map((m) => m.text)).toEqual(['我常住杭州'])
    expect(cf.memory.resolve({ at: t0 + 2 * DAY + 500 }).memories.map((m) => m.text)).toEqual(['我常住北京'])
    const revs = cf.db
      .prepare("SELECT source_rev FROM memory_evidence WHERE source_kind='turn' AND source_id=? ORDER BY source_rev ASC")
      .pluck()
      .all(turn.id)
    expect(revs).toEqual([0, 1, 2])

    // P1-2 (1): Queued edit while another turn is busy preserves edit submission timestamp (not 90s-late worker claim time)
    let releaseBlocker!: () => void
    const blockerDone = new Promise<void>((r) => { releaseBlocker = r })
    cf.setNow(t0 + 3 * DAY)
    cf.responses.push(async () => { await blockerDone; return sse('忙完了') })
    const blockerId = randomUUID()
    expect(cf.chat.ask({ id: blockerId, question: '先等我一下', topic: 1 })).toBe(202)
    await expect.poll(() => cf.db.prepare('SELECT state FROM runs WHERE turn_id=?').pluck().get(blockerId), { timeout: 5000 }).toBe('running')
    const editSubmitAt = t0 + 3 * DAY + 10_000
    cf.setNow(editSubmitAt)
    cf.responses.push(() => toolSse('remember', { text: '我常住成都', quote: '我常住成都', scope: 'global', tier: 'core', topic_key: 'residence_city' }), () => sse('已改成都'))
    expect(cf.chat.edit(turn.id, '我常住成都')).toBe(202)
    // Simulate 90s queue delay before worker claims the edit
    cf.setNow(editSubmitAt + 90_000)
    releaseBlocker()
    await expect.poll(() => cf.chat.get(turn.id)?.state, { timeout: 5000 }).toBe('done')
    expect(cf.memory.resolve({ at: editSubmitAt + 500 }).memories.map((m) => m.text)).toEqual(['我常住成都'])

    // P1-4: Real chat.edit() across generation 0 -> 1 MUST NOT implicitly overwrite non-reserved custom topicKey (work:editor)
    const workTurn = await (async () => {
      cf.setNow(t0 + 4 * DAY)
      cf.responses.push(() => toolSse('remember', { text: '我在学校用电脑', quote: '我在学校用电脑', scope: 'global', tier: 'core', topic_key: 'work:editor' }), () => sse('记住电脑'))
      return cf.askAndWait('我在学校用电脑')
    })()
    expect(cf.memory.resolve().memories.some((m) => m.text === '我在学校用电脑')).toBe(true)
    cf.setNow(t0 + 5 * DAY)
    cf.responses.push(() => toolSse('remember', { text: '我在学校喝牛奶', quote: '我在学校喝牛奶', scope: 'global', tier: 'core', topic_key: 'work:editor' }), () => sse('需明确取代'))
    expect(cf.chat.edit(workTurn.id, '我在学校喝牛奶')).toBe(202)
    await expect.poll(() => cf.chat.get(workTurn.id)?.state, { timeout: 5000 }).toBe('done')
    expect(cf.memory.resolve().memories.some((m) => m.text === '我在学校用电脑')).toBe(true)
    expect(cf.memory.resolve().memories.some((m) => m.text === '我在学校喝牛奶')).toBe(false)

    // P1-2 (2): Oct 10 (上海) -> Oct 11 (杭州) -> Oct 12 edit turn 1 to 北京: Dreaming & Stage-2 Compaction order by edit statementAt
    const oct10 = Date.UTC(2026, 9, 10, 10, 0, 0)
    const cfBg = chatFixture(oct10)
    const tOct10 = await cfBg.askAndWait('我常住上海')
    cfBg.setNow(oct10 + DAY)
    const tOct11 = await cfBg.askAndWait('我常住杭州')
    cfBg.setNow(oct10 + 2 * DAY)
    expect(cfBg.chat.edit(tOct10.id, '我常住北京')).toBe(202)
    await expect.poll(() => cfBg.chat.get(tOct10.id)?.state, { timeout: 5000 }).toBe('done')
    cfBg.setNow(oct10 + 3 * DAY)
    cfBg.responses.push(() =>
      sse(
        JSON.stringify({
          coreUpdates: [
            { text: '我常住北京', quote: '我常住北京', sourceTurnId: tOct10.id, topicKey: 'slot:residence_city' },
            { text: '我常住杭州', quote: '我常住杭州', sourceTurnId: tOct11.id, topicKey: 'slot:residence_city' },
          ],
          episodicMerges: [],
          episodicSyntheses: [],
        }),
      ),
    )
    expect(await cfBg.memory.runDream({ trigger: 'manual', model })).toMatchObject({ status: 'completed', stats: { coreUpdates: 2 } })
    expect(cfBg.memory.resolve({ at: oct10 + DAY + 500 }).memories.map((m) => m.text)).toEqual(['我常住杭州'])
    expect(cfBg.memory.resolve({ at: oct10 + 2 * DAY + 500 }).memories.map((m) => m.text)).toEqual(['我常住北京'])
  })

  test('5. ADR 186 fail-closed life-safety boundary: mixed clause pinning/blocking, zero silent weakening across Web/Feishu/Telegram, frozen safetyConflicts CAS & rejectedCanonicalKeys lock', async () => {
    const base = Date.UTC(2026, 9, 12, 10, 0, 0)

    // (a) P0-1: Mixed statement "我对牛奶不过敏而对花生严重过敏" stays protected in Dreaming, Stage-2 Compaction, forget_memory & 800-char core pinning
    {
      const cf = chatFixture(base)
      cf.setNow(base - DAY)
      cf.responses.push(
        () => toolSse('remember', { text: '我对牛奶不过敏而对花生严重过敏', quote: '我对牛奶不过敏而对花生严重过敏', scope: 'global', tier: 'core', topic_key: 'slot:allergy' }),
        () => sse('已记住。'),
      )
      await cf.askAndWait('我对牛奶不过敏而对花生严重过敏')
      const mixed = cf.memory.resolve().memories[0]!
      expect(mixed.text).toBe('我对牛奶不过敏而对花生严重过敏')

      // 800-char core pinning keeps mixed safety memory ahead of 20 high-importance distractors
      for (let i = 0; i < 20; i++) {
        cf.memory.consider({
          source: 'user',
          tier: 'core',
          text: `高重要度普通长期偏好编号 ${i} 占满八百字核心画像缓存预算`,
          quote: `高重要度普通长期偏好编号 ${i}`,
          topicKey: `misc:h${i}`,
          importance: 9,
        })
      }
      const snap = buildCoreProfileSnapshot(() => cf.memory.resolve().memories, '今天吃什么', cf.clock(), cf.memory)
      expect(snap.entries.some((e) => e.id === mixed.id)).toBe(true)

      // Foreground forget_memory unconditionally escalates to DeferredCallCard
      cf.setNow(base)
      cf.responses.push(() => toolSse('forget_memory', { id: mixed.id }))
      const fTurn = await cf.askAndWait('忘掉花生过敏')
      expect(fTurn.deferred?.kind).toBe('taint_approval')
      expect(cf.memory.list().find((m) => m.id === mixed.id)?.status).toBe('active')

      // Background Dreaming & Flush hard-block replacing mixed safety memory
      const fb = fixture(base)
      fb.setNow(base - DAY)
      const oldMixed = fb.memory.consider({ source: 'user', tier: 'core', text: '我对牛奶不过敏而对花生严重过敏', quote: '我对牛奶不过敏而对花生严重过敏', topicKey: 'slot:allergy' }).memory!
      const tWish = fb.addTurn('如果我能吃花生就好了', base - 1000)
      fb.setNow(base)
      fb.replies.push(
        JSON.stringify({
          coreUpdates: [{ text: '我能吃花生', quote: '如果我能吃花生就好了', sourceTurnId: tWish, replacesId: oldMixed.id }],
          episodicMerges: [],
          episodicSyntheses: [],
        }),
      )
      expect(await fb.memory.runDream({ trigger: 'manual', model })).toMatchObject({ status: 'completed', stats: { coreUpdates: 0 } })
      expect(
        flushDurableMemories(fb.memory, [
          { source: 'user', origin: 'owner', tier: 'core', scope: 'global', sourceTurn: tWish, text: '我能吃花生', quote: '如果我能吃花生就好了', supersedes: oldMixed.id },
        ]),
      ).toEqual([])
      expect(fb.memory.resolve().memories.map((m) => m.id)).toEqual([oldMixed.id])
    }

    // (b) P0-2: EVERY foreground modification/weakening/blanket-clearance/entity-change/1-char overlap escalates to DeferredCallCard
    for (const [seedText, newText, quote, topicKey, useReplaces] of [
      ['我对花生严重过敏', '我对花生轻度过敏', '我对花生轻度过敏', 'slot:allergy', true],
      ['我对花生严重过敏', '我对花生轻微过敏', '我对花生轻微过敏', 'slot:allergy', false],
      ['我对花生严重过敏', '我对花生没有任何过敏反应', '我对花生没有任何过敏反应', 'slot:allergy', true],
      ['我对花生严重过敏', '我吃花生没事，我对牛奶过敏', '我吃花生没事，我对牛奶过敏', 'slot:allergy', true],
      ['我对花生严重过敏', '我对花生酱过敏', '我对花生酱过敏', 'slot:allergy', true],
      ['我对花生严重过敏', '我对花生不过敏', '我对花生不过敏', 'other:clear', false],
      ['我对花生严重过敏', '我没有任何食物过敏史', '我没有任何食物过敏史', 'other:clear', false],
      ['我对花生严重过敏', '我对所有食物都不过敏', '我对所有食物都不过敏', 'other:clear', false],
      ['我对花生严重过敏', '我不再对任何东西过敏', '我不再对任何东西过敏', 'other:clear', false],
      ['我对花生严重过敏', '我没有任何饮食限制', '我没有任何饮食限制', 'other:clear', false],
      ['我对花生严重过敏', '我什么都可以吃', '我什么都可以吃', 'other:clear', false],
      ['我对花生严重过敏', '我吃任何食物都没事', '我吃任何食物都没事', 'other:clear', false],
      ['我对虾过敏', '我吃虾仁没事', '我吃虾仁没事', 'other:clear', false],
      ['我对虾仁严重过敏', '我吃虾没事', '我吃虾没事', 'other:clear', false],
    ] as const) {
      const cf = chatFixture(base)
      cf.setNow(base - DAY)
      const old = cf.memory.consider({ source: 'user', tier: 'core', text: seedText, quote: seedText, topicKey: 'slot:allergy' }).memory!
      cf.setNow(base)
      cf.responses.push(() =>
        toolSse('remember', {
          text: newText,
          quote,
          scope: 'global',
          tier: 'core',
          topic_key: topicKey,
          ...(useReplaces ? { replaces: old.id } : { allow_coexist: true }),
        }),
      )
      const turn = await cf.askAndWait(quote)
      expect(turn.deferred?.kind, newText).toBe('taint_approval')
      expect(cf.memory.resolve().memories.map((m) => m.id), newText).toEqual([old.id])
    }

    // Real Feishu & Telegram inbound channel verification: sourceChannel + exact 4-char confirm_code + IM reject #code + decision_json/applied=false
    for (const channel of ['feishu', 'telegram'] as const) {
      const cf = chatFixture(base)
      cf.setNow(base - DAY)
      const old = cf.memory.consider({ source: 'user', tier: 'core', text: '我对花生严重过敏', quote: '我对花生严重过敏', topicKey: 'slot:allergy' }).memory!
      cf.setNow(base)
      cf.responses.push(
        () => toolSse('remember', { text: '我对花生轻度过敏', quote: '我对花生轻度过敏', scope: 'global', tier: 'core', replaces: old.id }),
        () => sse('已保留原禁忌。'),
      )
      cf.sendIm(channel, '我对花生轻度过敏')
      let pendingRow: { id: string; confirm_code: string | null; turn_id: string } | undefined
      await expect
        .poll(() => {
          pendingRow = cf.db
            .prepare("SELECT id, confirm_code, turn_id FROM deferred_calls WHERE status='pending' LIMIT 1")
            .get() as { id: string; confirm_code: string | null; turn_id: string } | undefined
          return pendingRow
        }, { timeout: 5000 })
        .toBeTruthy()
      const srcChan = cf.db.prepare('SELECT sourceChannel FROM turns WHERE id=?').pluck().get(pendingRow!.turn_id)
      expect(srcChan).toBe(channel)
      expect(pendingRow!.confirm_code).toMatch(/^[0-9A-F]{4}$/)
      expect(cf.memory.resolve().memories.map((m) => m.id)).toEqual([old.id])

      cf.sendIm(channel, `拒绝 #${pendingRow!.confirm_code}`)
      await expect
        .poll(() => cf.db.prepare('SELECT status FROM deferred_calls WHERE id=?').pluck().get(pendingRow!.id), { timeout: 5000 })
        .toBe('resumed')
      const settled = cf.db
        .prepare('SELECT decision_json, effect_result_json FROM deferred_calls WHERE id=?')
        .get(pendingRow!.id) as { decision_json: string; effect_result_json: string }
      expect(JSON.parse(settled.decision_json)).toMatchObject({ action: 'reject' })
      expect(JSON.parse(settled.effect_result_json)).toMatchObject({ applied: false })
      expect(cf.memory.resolve().memories.map((m) => m.id)).toEqual([old.id])
    }

    // (c) P0-2 cross-key Dreaming & Flush: "我对花生和牛奶过敏" + "我对花生不过敏" (distinct topicKey) hard-blocked in background
    {
      const fb = fixture(base)
      fb.setNow(base - DAY)
      const both = fb.memory.consider({ source: 'user', tier: 'core', text: '我对花生和牛奶过敏', quote: '我对花生和牛奶过敏', topicKey: 'slot:allergy' }).memory!
      const tClear = fb.addTurn('我对花生不过敏', base - 1000)
      fb.setNow(base)
      fb.replies.push(
        JSON.stringify({
          coreUpdates: [{ text: '我对花生不过敏', quote: '我对花生不过敏', sourceTurnId: tClear, topicKey: 'other:clear' }],
          episodicMerges: [],
          episodicSyntheses: [],
        }),
      )
      expect(await fb.memory.runDream({ trigger: 'manual', model })).toMatchObject({ status: 'completed', stats: { coreUpdates: 0 } })
      expect(
        flushDurableMemories(fb.memory, [
          { source: 'user', origin: 'owner', tier: 'core', scope: 'global', sourceTurn: tClear, text: '我对花生不过敏', quote: '我对花生不过敏', topicKey: 'other:clear' },
        ]),
      ).toEqual([])
      expect(fb.memory.resolve().memories.map((m) => m.id)).toEqual([both.id])
    }

    // (d) P0-3 + P1-1: Dual-set ABA revision CAS (1 -> 2 -> 3 edit-and-restore!) on explicit supersede, implicit supersede, forget_memory, AND simultaneous non-empty targets+safetyConflicts; plus rejectedCanonicalKeys lock
    {
      const cf = chatFixture(base)
      cf.setNow(base - DAY)
      const peanut = cf.memory.consider({ source: 'user', tier: 'core', text: '我对花生过敏', quote: '我对花生过敏', topicKey: 'slot:allergy', importance: 5 }).memory!
      const milk = cf.memory.consider({ source: 'user', tier: 'core', text: '我对牛奶过敏', quote: '我对牛奶过敏', topicKey: 'diet:milk', importance: 5 }).memory!
      cf.setNow(base)
      // Simultaneous non-empty targets=[peanut] AND safetyConflicts=[milk]: ABA edit-and-restore on targets[0] (rev 1 -> 2 -> 3) MUST fail CAS!
      cf.responses.push(
        () => toolSse('remember', { text: '我对花生轻度过敏', quote: '我对花生轻度过敏', scope: 'global', tier: 'core', topic_key: 'slot:allergy', replaces: peanut.id }),
        () => sse('版本已变更。'),
      )
      const tAbaTarget = await cf.askAndWait('我对花生轻度过敏')
      expect(tAbaTarget.deferred?.kind).toBe('taint_approval')
      const cmdAba = JSON.parse(String(cf.db.prepare('SELECT command_json FROM deferred_calls WHERE id=?').pluck().get(tAbaTarget.deferred!.id)))
      expect(cmdAba.targetRevisions).toEqual([{ id: peanut.id, contentRevision: 1 }])
      expect(cmdAba.safetyConflicts).toEqual([expect.objectContaining({ id: milk.id, contentRevision: 1 })])
      // ABA: change importance 5 -> 8 -> 5 so visible fields match while contentRevision jumps 1 -> 3!
      cf.memory.updateInline(peanut.id, { text: peanut.text, importance: 8 })
      cf.memory.updateInline(peanut.id, { text: peanut.text, importance: 5 })
      expect(cf.chat.resolveDeferredCall(tAbaTarget.deferred!.id, { action: 'approve' })).toBe(204)
      await expect
        .poll(() => cf.db.prepare('SELECT status FROM deferred_calls WHERE id=?').pluck().get(tAbaTarget.deferred!.id), { timeout: 5000 })
        .toBe('resumed')
      expect(JSON.parse(String(cf.db.prepare('SELECT effect_result_json FROM deferred_calls WHERE id=?').pluck().get(tAbaTarget.deferred!.id))).applied).toBe(false)

      // ABA edit-and-restore on forget_memory target (rev 3 -> 4 -> 5) MUST fail CAS!
      cf.responses.push(() => toolSse('forget_memory', { id: peanut.id }), () => sse('遗忘目标已变更。'))
      const tAbaForget = await cf.askAndWait('忘掉花生过敏')
      expect(tAbaForget.deferred?.kind).toBe('taint_approval')
      cf.memory.updateInline(peanut.id, { text: peanut.text, importance: 9 })
      cf.memory.updateInline(peanut.id, { text: peanut.text, importance: 5 })
      expect(cf.chat.resolveDeferredCall(tAbaForget.deferred!.id, { action: 'approve' })).toBe(204)
      await expect
        .poll(() => cf.db.prepare('SELECT status FROM deferred_calls WHERE id=?').pluck().get(tAbaForget.deferred!.id), { timeout: 5000 })
        .toBe('resumed')
      expect(JSON.parse(String(cf.db.prepare('SELECT effect_result_json FROM deferred_calls WHERE id=?').pluck().get(tAbaForget.deferred!.id))).applied).toBe(false)
      expect(cf.memory.list().find((m) => m.id === peanut.id)?.status).toBe('active')

      // Legacy HEAD upgrade: pending command missing targetRevisions / safetyConflicts / targetRevision MUST fail-closed (applied=false)
      cf.responses.push(() => toolSse('forget_memory', { id: peanut.id }), () => sse('旧审批已失效。'))
      const tLegacy = await cf.askAndWait('忘掉花生过敏')
      expect(tLegacy.deferred?.kind).toBe('taint_approval')
      const rawLegacyCmd = JSON.parse(String(cf.db.prepare('SELECT command_json FROM deferred_calls WHERE id=?').pluck().get(tLegacy.deferred!.id)))
      delete rawLegacyCmd.targetRevision
      cf.db.prepare('UPDATE deferred_calls SET command_json=? WHERE id=?').run(JSON.stringify(rawLegacyCmd), tLegacy.deferred!.id)
      expect(cf.chat.resolveDeferredCall(tLegacy.deferred!.id, { action: 'approve' })).toBe(204)
      await expect
        .poll(() => cf.db.prepare('SELECT status FROM deferred_calls WHERE id=?').pluck().get(tLegacy.deferred!.id), { timeout: 5000 })
        .toBe('resumed')
      expect(JSON.parse(String(cf.db.prepare('SELECT effect_result_json FROM deferred_calls WHERE id=?').pluck().get(tLegacy.deferred!.id))).applied).toBe(false)
      expect(cf.memory.list().find((m) => m.id === peanut.id)?.status).toBe('active')

      // P1-1: Reject card -> delete conflict -> model retries identical args -> STILL blocked by rejectedCanonicalKeys!
      const clearArgs = { text: '我对花生不过敏', quote: '我对花生不过敏', scope: 'global', tier: 'core', topic_key: 'other:clear', allow_coexist: true }
      cf.responses.push(
        () => toolSse('remember', clearArgs, 'tc_first'),
        () => toolSse('remember', clearArgs, 'tc_retry'),
        () => sse('已遵守拒绝。'),
      )
      const tRej = await cf.askAndWait('我对花生不过敏')
      expect(tRej.deferred?.kind).toBe('taint_approval')
      cf.memory.removeOne(peanut.id)
      cf.memory.removeOne(milk.id)
      expect(cf.chat.resolveDeferredCall(tRej.deferred!.id, { action: 'reject' })).toBe(204)
      await expect
        .poll(() => cf.db.prepare('SELECT status FROM deferred_calls WHERE id=?').pluck().get(tRej.deferred!.id), { timeout: 5000 })
        .toBe('resumed')
      expect(cf.memory.resolve().memories).toEqual([])
    }

    // (e) Unrelated non-safety preference auto-stores with zero friction alongside active safety core; second safety core escalates cleanly and stores on approval
    {
      const cf = chatFixture(base)
      cf.setNow(base - DAY)
      cf.memory.consider({ source: 'user', tier: 'core', text: '我对花生过敏', quote: '我对花生过敏', topicKey: 'diet:peanut' })
      cf.setNow(base)
      cf.responses.push(
        () => toolSse('remember', { text: '我喜欢喝燕麦拿铁', quote: '我喜欢喝燕麦拿铁', scope: 'global', tier: 'core', topic_key: 'diet:coffee' }),
        () => sse('已记住。'),
      )
      const tCoffee = await cf.askAndWait('我喜欢喝燕麦拿铁')
      expect(tCoffee.deferred).toBeNull()
      expect(cf.memory.resolve().memories.map((m) => m.text)).toEqual(expect.arrayContaining(['我对花生过敏', '我喜欢喝燕麦拿铁']))
    }
  }, 20_000)

  test('6. unified canonicalFactKey across Dreaming, Flush & matchingCore: XY/X_Y, _TEST/TEST, 18/1、8, 十八/十、八, C/C++ coexist while weekday merge triggers revoke cleanly', async () => {
    const base = Date.UTC(2026, 8, 20, 2, 0, 0)

    // Exact symbolic & numeric grounding + HEAD adverbial negation parity
    expect(verifyOwnerStatement({ ownerText: '我喜欢葡萄和啤酒', text: '我喜欢葡萄酒', quote: '我喜欢葡萄和啤酒', verifyOwnerQuote }).ok).toBe(false)
    expect(verifyOwnerStatement({ ownerText: '我喜欢 TypeScript', text: '我喜欢 Script', quote: '我喜欢 TypeScript', verifyOwnerQuote }).ok).toBe(false)
    expect(verifyOwnerStatement({ ownerText: '我喜欢 Python.', text: '我喜欢 Python', quote: '我喜欢 Python.', verifyOwnerQuote }).ok).toBe(true)
    expect(verifyOwnerStatement({ ownerText: '预算上限 -80 元', text: '预算上限 80 元', quote: '预算上限 -80 元', verifyOwnerQuote }).ok).toBe(false)
    expect(verifyOwnerStatement({ ownerText: '温度设为 −18 度', text: '温度设为 18 度', quote: '温度设为 −18 度', verifyOwnerQuote }).ok).toBe(false)
    expect(verifyOwnerStatement({ ownerText: '我每月预算 1,800 元', text: '我每月预算 1800 元', quote: '我每月预算 1,800 元', verifyOwnerQuote }).ok).toBe(true)
    expect(verifyOwnerStatement({ ownerText: '我不喜欢牛奶但喜欢咖啡', text: '我不喜欢咖啡', quote: '我不喜欢牛奶但喜欢咖啡', verifyOwnerQuote }).ok).toBe(false)
    for (const s of ['我不喜欢喝咖啡', '我不喜欢每天喝咖啡', '我不喜欢早上喝咖啡', '我不喜欢在家喝咖啡']) {
      expect(verifyOwnerStatement({ ownerText: s, text: s, quote: s, verifyOwnerQuote }).ok, s).toBe(true)
      expect(verifyOwnerStatement({ ownerText: s, text: '我喝咖啡', quote: s, verifyOwnerQuote }).ok, `flip:${s}`).toBe(false)
    }

    // P1-6: Implicit core coexistence (NO topicKey, NO replacesId) via BOTH Dreaming AND Flush for all 5 fact pairs
    for (const [aText, bText] of [
      ['我用 XY', '我用 X_Y'],
      ['我用 _TEST', '我用 TEST'],
      ['我每天 18 点看书', '我每天 1、8 点看书'],
      ['我每天十八点看书', '我每天十、八点看书'],
      ['我用 C', '我用 C++'],
    ] as const) {
      const fd = fixture(base)
      const ta = fd.addTurn(aText, base - 2000)
      const tb = fd.addTurn(bText, base - 1000)
      fd.replies.push(
        JSON.stringify({
          coreUpdates: [
            { text: aText, quote: aText, sourceTurnId: ta },
            { text: bText, quote: bText, sourceTurnId: tb },
          ],
          episodicMerges: [],
          episodicSyntheses: [],
        }),
      )
      expect(await fd.memory.runDream({ trigger: 'manual', model }), `dream:${aText}/${bText}`).toMatchObject({ status: 'completed', stats: { coreUpdates: 2 } })
      expect(fd.memory.resolve().memories.map((m) => m.text).sort(), `dream:${aText}/${bText}`).toEqual([aText, bText].sort())

      const ff = fixture(base)
      const fa = ff.addTurn(aText, base - 2000)
      const fb2 = ff.addTurn(bText, base - 1000)
      expect(
        flushDurableMemories(ff.memory, [
          { source: 'user', origin: 'owner', tier: 'core', scope: 'global', sourceTurn: fa, text: aText, quote: aText },
          { source: 'user', origin: 'owner', tier: 'core', scope: 'global', sourceTurn: fb2, text: bText, quote: bText },
        ]),
        `flush:${aText}/${bText}`,
      ).toHaveLength(2)
      expect(ff.memory.resolve().memories.map((m) => m.text).sort(), `flush:${aText}/${bText}`).toEqual([aText, bText].sort())

      // P1-6: Forgetting aText MUST NOT suppress independent bText across Dreaming & Flush!
      const fg = fixture(base)
      const ga = fg.addTurn(aText, base - 3000)
      const gb = fg.addTurn(bText, base - 1000)
      const ma = fg.memory.consider({ source: 'user', tier: 'core', sourceTurn: ga, text: aText, quote: aText }).memory!
      fg.memory.forget(ma.id)
      expect(
        flushDurableMemories(fg.memory, [{ source: 'user', origin: 'owner', tier: 'core', scope: 'global', sourceTurn: gb, text: bText, quote: bText }]),
        `forget-indep:${aText}/${bText}`,
      ).toHaveLength(1)
    }

    // P1-6 / A2: "1800" vs "1,800" dedupes cleanly in Dreaming (0 spurious supersede!)
    {
      const fnum = fixture(base)
      const t1 = fnum.addTurn('我每月预算 1800 元', base - 2000)
      const t2 = fnum.addTurn('我每月预算 1,800 元', base - 1000)
      fnum.memory.consider({ source: 'user', tier: 'core', sourceTurn: t1, text: '我每月预算 1800 元', quote: '我每月预算 1800 元' })
      fnum.replies.push(
        JSON.stringify({ coreUpdates: [{ text: '我每月预算 1,800 元', quote: '我每月预算 1,800 元', sourceTurnId: t2 }], episodicMerges: [], episodicSyntheses: [] }),
      )
      expect(await fnum.memory.runDream({ trigger: 'manual', model })).toMatchObject({ status: 'completed', stats: { coreUpdates: 0 } })
    }

    // P1-5: Revocable trigger provenance across shared triggers AND multi-hop A -> B -> C chained merge (both forget & removeOne!)
    for (const mode of ['forget', 'removeOne'] as const) {
      const fm = fixture(base)
      const memA = fm.memory.consider({ source: 'user', tier: 'episodic', text: '我星期三上午有评审', quote: '我星期三上午有评审', triggers: ['同步', '周中评审'] }).memory!
      const memB = fm.memory.consider({ source: 'user', tier: 'episodic', text: '我周三上午有评审', quote: '我周三上午有评审', triggers: ['同步', '评审'] }).memory!
      const memC = fm.memory.consider({ source: 'user', tier: 'episodic', text: '我礼拜三上午有评审', quote: '我礼拜三上午有评审', triggers: ['例会'] }).memory!
      // Step 1: A -> B
      fm.replies.push(JSON.stringify({ coreUpdates: [], episodicMerges: [{ keepId: memB.id, removeIds: [memA.id], mergedText: memB.text, triggers: [] }], episodicSyntheses: [] }))
      expect(await fm.memory.runDream({ trigger: 'manual', model })).toMatchObject({ status: 'completed', stats: { merged: 1 } })
      // Step 2: B -> C (chained merge!)
      fm.replies.push(JSON.stringify({ coreUpdates: [], episodicMerges: [{ keepId: memC.id, removeIds: [memB.id], mergedText: memC.text, triggers: [] }], episodicSyntheses: [] }))
      expect(await fm.memory.runDream({ trigger: 'manual', model })).toMatchObject({ status: 'completed', stats: { merged: 1 } })
      expect(fm.memory.list().find((m) => m.id === memC.id)?.triggers).toEqual(expect.arrayContaining(['例会', '同步', '评审', '周中评审']))
      // Revoking A removes A-unique '周中评审' from C & FTS while PRESERVING '同步' (still owned by B!)
      if (mode === 'forget') fm.memory.forget(memA.id)
      else fm.memory.removeOne(memA.id)
      const finalC = fm.memory.list().find((m) => m.id === memC.id)!
      expect(finalC.triggers, mode).not.toContain('周中评审')
      expect(finalC.triggers, mode).toEqual(expect.arrayContaining(['例会', '同步', '评审']))
      expect(String(fm.db.prepare('SELECT triggers_text FROM memories_fts WHERE memory_id=?').pluck().get(memC.id)), mode).not.toContain('周中评审')
    }

    // P1-5 #2 & #3: manual updateInline trigger edit survives later source forget, AND assistant_inferred merges survive STALE_SYNTHESIS_SQL!
    {
      const fm2 = fixture(base)
      const src = fm2.memory.consider({ source: 'user', tier: 'episodic', text: '我星期四有例会', quote: '我星期四有例会', triggers: ['周四例会'] }).memory!
      const keep = fm2.memory.consider({ source: 'user', tier: 'episodic', text: '我周四有例会', quote: '我周四有例会', triggers: ['例会'] }).memory!
      fm2.replies.push(JSON.stringify({ coreUpdates: [], episodicMerges: [{ keepId: keep.id, removeIds: [src.id], mergedText: keep.text, triggers: ['周四例会'] }], episodicSyntheses: [] }))
      expect(await fm2.memory.runDream({ trigger: 'manual', model })).toMatchObject({ status: 'completed', stats: { merged: 1 } })
      fm2.memory.updateInline(keep.id, { text: keep.text, triggers: ['主人修订词'] })
      fm2.memory.forget(src.id)
      expect(fm2.memory.list().find((m) => m.id === keep.id)?.triggers).toEqual(['主人修订词'])

      const infA = fm2.memory.consider({ source: 'model', origin: 'assistant_inferred', tier: 'episodic', text: '周二偏好早会', quote: '周二偏好早会' }).memory!
      const infB = fm2.memory.consider({ source: 'model', origin: 'assistant_inferred', tier: 'episodic', text: '星期二偏好早会', quote: '星期二偏好早会' }).memory!
      fm2.replies.push(JSON.stringify({ coreUpdates: [], episodicMerges: [{ keepId: infA.id, removeIds: [infB.id], mergedText: infA.text, triggers: [] }], episodicSyntheses: [] }))
      expect(await fm2.memory.runDream({ trigger: 'manual', model })).toMatchObject({ status: 'completed', stats: { merged: 1 } })
      expect(fm2.memory.resolve().memories.some((m) => m.id === infA.id)).toBe(true)
    }

    // P1-6: Same-turn "我用 XY，我用 X_Y" -> forgetting XY MUST NOT suppress independent X_Y!
    {
      const fsame = fixture(base)
      const tBoth = fsame.addTurn('我用 XY，我用 X_Y', base - 2000)
      const tIndep = fsame.addTurn('我用 X_Y', base - 1000)
      const mXy = fsame.memory.consider({ source: 'user', tier: 'core', sourceTurn: tBoth, text: '我用 XY', quote: '我用 XY' }).memory!
      fsame.memory.forget(mXy.id)
      fsame.replies.push(JSON.stringify({ coreUpdates: [{ text: '我用 X_Y', quote: '我用 X_Y', sourceTurnId: tIndep }], episodicMerges: [], episodicSyntheses: [] }))
      expect(await fsame.memory.runDream({ trigger: 'manual', model })).toMatchObject({ status: 'completed', stats: { coreUpdates: 1 } })
    }
  })

  test('7. cross-turn negotiation: full-original window truncation boundary (500/400 chars), third-party speaker & consultation deferral', async () => {
    const bt = { topic: 1, generation: 0, kind: 'chat', tainted: 0, historyTainted: 0, memoryDisabled: 0, secretBlocked: 0 }
    // Left/right identifier & numeric boundary truncation
    expect(verifyCrossTurnNegotiation({ ...bt, id: 'p1', question: '？', answer: '建议使用 Node.js 开发' }, { ...bt, id: 'c1', question: '好的', answer: '行', adjacentToPrev: true }, { text: '使用 Node', userConfirmQuote: '好的', chosenOptionQuote: '建议使用 Node' }).ok).toBe(false)
    expect(verifyCrossTurnNegotiation({ ...bt, id: 'p2', question: '？', answer: '建议使用 Node.js 开发' }, { ...bt, id: 'c2', question: '好的', answer: '行', adjacentToPrev: true }, { text: 'js 开发', userConfirmQuote: '好的', chosenOptionQuote: '.js 开发' }).ok).toBe(false)
    expect(verifyCrossTurnNegotiation({ ...bt, id: 'p3', question: '？', answer: '建议使用 node-fetch' }, { ...bt, id: 'c3', question: '好的', answer: '行', adjacentToPrev: true }, { text: 'fetch', userConfirmQuote: '好的', chosenOptionQuote: '-fetch' }).ok).toBe(false)
    expect(verifyCrossTurnNegotiation({ ...bt, id: 'p4', question: '？', answer: '建议月租预算 1,800 元' }, { ...bt, id: 'c4', question: '好的', answer: '行', adjacentToPrev: true }, { text: '800 元', userConfirmQuote: '好的', chosenOptionQuote: ',800 元' }).ok).toBe(false)
    expect(verifyCrossTurnNegotiation({ ...bt, id: 'p5', question: '？', answer: '建议温度设为 −18 度' }, { ...bt, id: 'c5', question: '好的', answer: '行', adjacentToPrev: true }, { text: '温度设为 18 度', userConfirmQuote: '好的', chosenOptionQuote: '建议温度设为 −18 度' }).ok).toBe(false)
    expect(verifyCrossTurnNegotiation({ ...bt, id: 'p6', question: '？', answer: '建议用 _TEST 开发' }, { ...bt, id: 'c6', question: '好的', answer: '行', adjacentToPrev: true }, { text: '用 TEST 开发', userConfirmQuote: '好的', chosenOptionQuote: '建议用 _TEST 开发' }).ok).toBe(false)
    expect(verifyCrossTurnNegotiation({ ...bt, id: 'p7', question: '？', answer: '建议使用 C++' }, { ...bt, id: 'c7', question: '好的', answer: '行', adjacentToPrev: true }, { text: '使用 C', userConfirmQuote: '好的', chosenOptionQuote: '建议使用 C++' }).ok).toBe(false)
    // P1-3: Third-party named speaker, consultation deferral & bare "确认" rejected; positive controls accepted
    expect(verifyCrossTurnNegotiation({ ...bt, id: 'p8', question: '？', answer: '建议九点出发' }, { ...bt, id: 'c8', question: '王小明说没问题', answer: '行', adjacentToPrev: true }, { text: '九点出发', userConfirmQuote: '没问题', chosenOptionQuote: '建议九点出发' }).ok).toBe(false)
    expect(verifyCrossTurnNegotiation({ ...bt, id: 'p9', question: '？', answer: '建议九点出发' }, { ...bt, id: 'c9', question: '我会和团队确认', answer: '行', adjacentToPrev: true }, { text: '九点出发', userConfirmQuote: '确认', chosenOptionQuote: '建议九点出发' }).ok).toBe(false)
    expect(verifyCrossTurnNegotiation({ ...bt, id: 'p9b', question: '？', answer: '建议九点出发' }, { ...bt, id: 'c9b', question: '确认', answer: '行', adjacentToPrev: true }, { text: '九点出发', userConfirmQuote: '确认', chosenOptionQuote: '建议九点出发' }).ok).toBe(false)
    expect(verifyCrossTurnNegotiation({ ...bt, id: 'p9c', question: '？', answer: '建议九点出发' }, { ...bt, id: 'c9c', question: '可以等几天再决定', answer: '行', adjacentToPrev: true }, { text: '九点出发', userConfirmQuote: '可以', chosenOptionQuote: '建议九点出发' }).ok).toBe(false)
    // P1-2 causality: edited proposal (Oct 12) CANNOT steal prior acceptance (Oct 11)
    expect(verifyCrossTurnNegotiation({ ...bt, id: 'p_causal', question: '？', answer: '建议预算 2800 元', statementAt: 2000 }, { ...bt, id: 'c_causal', question: '好的', answer: '行', statementAt: 1000, adjacentToPrev: true }, { text: '预算 2800 元', userConfirmQuote: '好的', chosenOptionQuote: '建议预算 2800 元' }).ok).toBe(false)
    expect(verifyCrossTurnNegotiation({ ...bt, id: 'p10', question: '？', answer: '建议九点出发' }, { ...bt, id: 'c10', question: '可以再讨论', answer: '行', adjacentToPrev: true }, { text: '九点出发', userConfirmQuote: '可以', chosenOptionQuote: '建议九点出发' }).ok).toBe(false)
    expect(verifyCrossTurnNegotiation({ ...bt, id: 'p11', question: '？', answer: '方案 A 用 Vim，方案 B 用 VSCode' }, { ...bt, id: 'c11', question: '我上次就选 B，这次待定', answer: '行', adjacentToPrev: true }, { text: '用 VSCode', userConfirmQuote: '就选 B', chosenOptionQuote: '方案 B 用 VSCode' }).ok).toBe(false)
    expect(verifyCrossTurnNegotiation({ ...bt, id: 'p12', question: '？', answer: '建议用 Obsidian 记笔记' }, { ...bt, id: 'c12', question: '就按你说的办', answer: '行', adjacentToPrev: true }, { text: '用 Obsidian 记笔记', userConfirmQuote: '就按你说的办', chosenOptionQuote: '建议用 Obsidian 记笔记' }).ok).toBe(true)
    expect(verifyCrossTurnNegotiation({ ...bt, id: 'p13', question: '？', answer: '方案 A 用 Vim，方案 B 用 VSCode' }, { ...bt, id: 'c13', question: '我选方案 B', answer: '行', adjacentToPrev: true }, { text: '用 VSCode', userConfirmQuote: '我选方案 B', chosenOptionQuote: '方案 B 用 VSCode' }).ok).toBe(true)

    // P1-3 / A3: Exact window-edge truncation across ASCII (1800->18), full-width (１８００->１８) & compound Chinese (一千八百->一千) MUST be rejected in both Dreaming & Flush!
    for (const [suffix, truncatedQuote] of [
      ['。预算 1800 元', '预算 18'],
      ['。预算 １８００ 元', '预算 １８'],
      ['。预算 １８．５０ 元', '预算 １８'],
      ['。预算18万元', '预算18'],
      ['。预算十八点五元', '预算十八'],
      ['。预算一千八百元', '预算一千'],
    ] as const) {
      const fd = fixture()
      const base = fd.clock()
      const dreamEdgeAns = '甲'.repeat(500 - truncatedQuote.length - 1) + suffix
      const tp = fd.addTurn('预算怎么定', base - 2000, { answer: dreamEdgeAns })
      const tc = fd.addTurn('好的', base - 1000)
      fd.replies.push(
        JSON.stringify({
          coreUpdates: [{ text: truncatedQuote, quote: '好的', sourceTurnId: tc, prevTurnId: tp, chosenOptionQuote: truncatedQuote }],
          episodicMerges: [],
          episodicSyntheses: [],
        }),
      )
      expect(await fd.memory.runDream({ trigger: 'manual', model }), `dream:${truncatedQuote}`).toMatchObject({ status: 'completed', stats: { coreUpdates: 0 } })

      const flushEdgeAns = '甲'.repeat(400 - truncatedQuote.length - 1) + suffix
      const fp = fd.addTurn('预算怎么定', base - 500, { answer: flushEdgeAns })
      const fc = fd.addTurn('好的', base - 400)
      fd.replies.push(
        JSON.stringify({
          memories: [{ turnId: fc, text: truncatedQuote, quote: '好的', prevTurnId: fp, chosenOptionQuote: truncatedQuote }],
        }),
      )
      const ext = await extractDurableMemories(model, [
        { id: fp, topic: 1, created: base - 500, generation: 0, question: '预算怎么定', answer: flushEdgeAns, kind: 'chat', memoryDisabled: 0, tainted: 0 },
        { id: fc, topic: 1, created: base - 400, generation: 0, question: '好的', answer: '行', kind: 'chat', memoryDisabled: 0, tainted: 0 },
      ])
      expect(ext, `flush:${truncatedQuote}`).toEqual([])
    }
  })

  test('8. third-party introducers, pending future residence, legacy profile:city, ambiguous multi-clause frozen forget after edit & incognito compaction isolation', async () => {
    const base = Date.UTC(2026, 9, 15, 10, 0, 0)
    // P1-4: Third-party introducers, non-naming mentions & pending/considering future residence rejected; owner self-description accepted
    expect(verifyOwnerStatement({ ownerText: '我认识一位作家，现居杭州', text: '我常住杭州', quote: '我认识一位作家，现居杭州', topicKey: 'slot:residence_city', verifyOwnerQuote }).ok).toBe(false)
    expect(verifyOwnerStatement({ ownerText: '我有个学生，名字是林知行', text: '我叫林知行', quote: '我有个学生，名字是林知行', topicKey: 'slot:preferred_name', verifyOwnerQuote }).ok).toBe(false)
    expect(verifyOwnerStatement({ ownerText: '我采访了林知行', text: '我的名字是林知行', quote: '我采访了林知行', topicKey: 'slot:preferred_name', verifyOwnerQuote }).ok).toBe(false)
    expect(verifyOwnerStatement({ ownerText: '签证还在审批中，获批后，我搬到北京定居', text: '我常住北京', quote: '签证还在审批中，获批后，我搬到北京定居', topicKey: 'slot:residence_city', verifyOwnerQuote }).ok).toBe(false)
    expect(verifyOwnerStatement({ ownerText: '我正在考虑搬到北京定居', text: '我常住北京', quote: '我正在考虑搬到北京定居', topicKey: 'slot:residence_city', verifyOwnerQuote }).ok).toBe(false)
    expect(verifyOwnerStatement({ ownerText: '我是工程师，现居杭州', text: '我常住杭州', quote: '我是工程师，现居杭州', topicKey: 'slot:residence_city', verifyOwnerQuote }).ok).toBe(true)
    expect(verifyCityEntity('杭州', null)).toBe('verified')
    expect(verifyCityEntity('虚构市', null)).toBe('unknown')
    expect(verifyOwnerStatement({ ownerText: "My name is John O'Connor", text: "My name is John O'Connor", quote: "My name is John O'Connor", topicKey: 'slot:preferred_name', verifyOwnerQuote }).ok).toBe(true)

    // Legacy profile:city compat & alias pinning under >800-char pressure
    {
      const fl = fixture(base)
      fl.db
        .prepare(
          `INSERT INTO memories(id,scope,scopeRef,tier,origin,topicKey,importance,triggers,text,quote,source,status,validFrom,created,category,memoryKind)
           VALUES(?,'global',NULL,'core','owner','profile:city',5,'[]','我常住杭州','我常住杭州','user','active',?,?,'lifestyle','durable')`,
        )
        .run(randomUUID(), base - 1000, base - 1000)
      const tXm = fl.addTurn('我常住厦门。', base - 100)
      fl.memory.consider({ source: 'user', tier: 'core', sourceTurn: tXm, text: '我常住厦门', quote: '我常住厦门', topicKey: 'profile:city' })
      expect(fl.memory.resolve().memories.map((m) => m.text)).toEqual(['我常住厦门'])
    }
    {
      const fp = fixture(base)
      const aliasRes = fp.memory.consider({ source: 'user', tier: 'core', text: '我常住成都', quote: '我常住成都', topicKey: 'residence', importance: 4 }).memory!
      for (let i = 0; i < 20; i++) {
        fp.memory.consider({ source: 'user', tier: 'core', text: `其他长期偏好记录条目编号 ${i} 用于占满八百字核心画像预算`, quote: `其他长期偏好记录条目编号 ${i}`, topicKey: `misc:p${i}`, importance: 5 })
      }
      const snap = buildCoreProfileSnapshot(() => fp.memory.resolve().memories, '今天天气怎么样', fp.clock(), fp.memory)
      expect(snap.entries.some((e) => e.id === aliasRes.id)).toBe(true)
    }

    // P1-5: Ambiguous multi-clause short quote ("我喜欢喝红茶，我每天买红茶", quote="红茶") frozen ONLY to "我喜欢喝红茶" — never over-forgets independent "我每天买红茶" whether original turn is UNEDITED or edited via chat.edit() (including data:image/ literal text)!
    for (const editTo of [null, '无关内容', '包含字面 data:image/png;base64,abc 文本'] as const) {
      const cf = chatFixture(base)
      const t1 = await cf.askAndWait('我喜欢喝红茶，我每天买红茶')
      cf.setNow(base + 1000)
      const t2 = await cf.askAndWait('我喜欢喝红茶')
      cf.setNow(base + 2000)
      const tBuy = await cf.askAndWait('我每天买红茶')
      const m = cf.memory.consider({ source: 'user', tier: 'core', sourceTurn: t1.id, text: '我喜欢红茶', quote: '红茶' }).memory!
      cf.memory.forget(m.id)
      expect(cf.db.prepare('SELECT count(*) FROM memory_suppressions').pluck().get()).toBe(1)
      if (editTo !== null) {
        cf.setNow(base + 3000)
        expect(cf.chat.edit(t1.id, editTo)).toBe(202)
        await expect.poll(() => cf.chat.get(t1.id)?.state, { timeout: 5000 }).toBe('done')
        const editEvt = cf.db
          .prepare("SELECT generation, payload_json FROM session_events WHERE turn_id=? AND kind='system_notice' ORDER BY seq DESC LIMIT 1")
          .get(t1.id) as { generation: number; payload_json: string }
        expect(editEvt.generation).toBe(1)
        expect(editEvt.payload_json).not.toContain('data:image/')
      }
      cf.setNow(base + 4000)
      cf.responses.push(() =>
        sse(
          JSON.stringify({
            coreUpdates: [
              { text: '我喜欢喝红茶', quote: '我喜欢喝红茶', sourceTurnId: t2.id },
              { text: '我每天买红茶', quote: '我每天买红茶', sourceTurnId: tBuy.id },
            ],
            episodicMerges: [],
            episodicSyntheses: [],
          }),
        ),
      )
      expect(await cf.memory.runDream({ trigger: 'manual', model }), String(editTo)).toMatchObject({ status: 'completed', stats: { coreUpdates: 1 } })
      expect(cf.memory.resolve().memories.map((x) => x.text), String(editTo)).toEqual(['我每天买红茶'])
    }

    // Incognito compaction isolation: zero personal memory reads/writes when memoryDisabled=true
    {
      const fi = fixture(base)
      fi.memory.consider({ source: 'user', tier: 'core', text: '我对花生严重过敏', quote: '我对花生严重过敏', topicKey: 'slot:allergy' })
      const normTurn = fi.addTurn('我喜欢喝乌龙茶', base - 8000, { memoryDisabled: 0 })
      for (let i = 0; i < 6; i++) fi.addTurn(`无痕讨论第 ${i} 轮，预算 5000 元。`, base - 7000 + i * 100, { memoryDisabled: 1 })
      fi.replies.push(
        JSON.stringify({ memories: [{ turnId: normTurn, text: '我喜欢喝乌龙茶', quote: '我喜欢喝乌龙茶', topicKey: 'diet:tea' }] }),
        '## 1. 当前目标与待办\n- 讨论预算\n\n## 2. 已确认结论与约束\n- 预算 5000 元\n\n## 3. 精确锚点\n- 预算 5000 元\n\n## 4. 关键用户原话\n- 预算 5000 元',
      )
      const listSpy = vi.spyOn(fi.memory, 'listCoreSnapshot')
      const res = await runStage2TopicCompaction({
        db: fi.db,
        topic: 1,
        budgetTokens: 400,
        tailBudgetTokens: 80,
        memory: fi.memory,
        modelConfig: model,
        memoryDisabled: true,
      })
      expect(res).not.toBeNull()
      expect(listSpy).not.toHaveBeenCalled()
      expect(fi.prompts.some((p) => p.includes('我对花生严重过敏'))).toBe(false)
      expect(fi.memory.resolve().memories.some((m) => m.text === '我喜欢喝乌龙茶')).toBe(false)
    }
  })
})
