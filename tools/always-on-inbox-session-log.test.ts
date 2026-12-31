import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { expect, onTestFinished, test, vi } from 'vitest'
import { openDatabase, readProgressSnapshot } from '../apps/server/src/database.js'
import { SECRET_TRIPWIRE } from '../apps/server/src/inference-guard.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { createBackup, restoreBackup, verifyHome } from '../apps/server/src/modules/backup/index.js'
import { openChannels } from '../apps/server/src/modules/channels/index.js'
import { startTelegramLongPolling } from '../apps/server/src/modules/channels/telegram.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { createChatRuntime } from '../apps/server/src/modules/chat/runtime.js'
import { saveSandboxCompletion } from '../apps/server/src/modules/chat/sandbox-settlement.js'
import { turnUsage } from '../apps/server/src/modules/chat/turn-output.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openDiagnostics } from '../apps/server/src/modules/diagnostics/index.js'

const web = (question: string) => ({ id: randomUUID(), question })
const secret = 'synthetic-inbox-key'
const card = [{ id: 'q', question: '交通方式', options: [{ id: 'a', label: '步行' }, { id: 'b', label: '地铁' }] }]
const success = () => Response.json({ ok: true, result: { message_id: 1 } })
function response(content: string | { name: string; args: object }[]) {
  const delta = typeof content === 'string' ? { content } : { tool_calls: content.map(({ name, args }, index) => ({
    index, id: 'call' + index, type: 'function', function: { name, arguments: JSON.stringify(args) },
  })) }
  const choices = [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: 'content' in delta ? 'stop' : 'tool_calls' }]
  return new Response('data: ' + JSON.stringify({ choices }) + '\n\ndata: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function fixture(debounce = 25, max = 1400) {
  const home = mkdtempSync(join(tmpdir(), 'aide-v3-journal-'))
  writeFileSync(join(home, 'model.secret'), JSON.stringify({ model: 'sample', key: secret, base: 'https://model.invalid/v1' }))
  const credentials = join(home, 'channels.secret')
  const configure = () => writeFileSync(credentials, JSON.stringify({
    telegram: { enabled: true, botToken: 'synthetic-bot', allowedChatIds: ['owner', 'second'] },
  }))
  configure()
  const fetchModel = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => response('完成'))
  const send = vi.fn(async (_text: string) => success())
  const download = vi.fn(async () => new Response('sample', { headers: { 'content-type': 'text/plain' } }))
  const releases: (() => void)[] = []
  function hold() {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    releases.push(release)
    fetchModel.mockImplementationOnce(async () => { await gate; return response('迟到的回答') })
    return release
  }
  const tool = vi.fn(async () => '结果')
  const clock = { now: 1000 }
  function create() {
    const db = openDatabase(home)
    const model = openAccount(home, db).model
    const delegations = openDelegations(db)
    const attachments = openAttachments(db, home)
    const options = {
      home, attachments,
      permissions: {
        evaluateClassifier: async () => ({
          verdict: 'allow' as const, stage: 1 as const, reason: 'test', stage1Flagged: false, stage1Ms: 0, stage2Ms: 0,
        }),
      },
      extraTools: [{
        name: 'example', label: '示例', description: '读取合成数据',
        parameters: { type: 'object', properties: { query: { type: 'string' }, password: { type: 'string' } } },
        execute: tool,
      }],
    }
    const chat = openChat(db, model, delegations, undefined, undefined, options)
    const runtime = createChatRuntime(db, model, delegations, undefined, undefined, options)
    const channels = openChannels(db, home, chat, {
      attachments, clock: () => clock.now, imDebounceMs: debounce, imMaxDebounceMs: max,
      fetchImpl: async (url, init) => {
        if (String(url).endsWith('/getMe')) return Response.json({ ok: true, result: { id: 1, username: 'bot' } })
        if (String(url).endsWith('/getUpdates')) return new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
        })
        if (String(url).endsWith('/getFile')) return Response.json({ ok: true, result: { file_path: 'docs/demo.txt' } })
        if (String(url).includes('/file/bot')) return download()
        return send(JSON.parse(String(init?.body)).text)
      },
    })
    return { db, chat, channels, runtime, attachments, delegations }
  }
  let app = create()
  async function restart() {
    app.db.close()
    await app.channels.shutdown(0)
    app = create()
    return app
  }
  const im = (text: string, externalMessageId = randomUUID() as string, senderId = 'owner', media = false) =>
    app.channels.enqueueInbound('telegram', {
      externalMessageId, senderId, chatId: senderId,
      payload: { text, media: media ? [{
        kind: 'telegram_file', fileId: 'test', fileName: 'demo.txt', mimeHint: 'text/plain', asVisionImage: false,
      }] : [] },
    })
  const rows = () => app.db.prepare(`SELECT external_id,state,batch_owner,batch_id,turn_id,turn_generation,
    attempts,payload_json FROM event_inbox WHERE source='telegram' ORDER BY seq`).all()
  const events = () => app.db.prepare<[], { kind: string; payload_json: string; tainted: number }>(
    'SELECT kind,payload_json,tainted FROM session_events ORDER BY seq').all()
    .map(e => ({ kind: e.kind, dbTainted: e.tainted, ...JSON.parse(e.payload_json) }))
  const completion = () => ({
    topic: 1, turnId: randomUUID(), jobId: randomUUID(), outputs: [], memoryDisabled: 0,
    question: '沙盒完成', answer: '已发布', failure: null, totals: turnUsage().totals,
  })
  onTestFinished(async () => {
    vi.useRealTimers()
    releases.forEach(release => release())
    await Promise.all([app.channels.shutdown(0), app.chat.shutdown(0)])
    fetchModel.mockRestore()
    if (app.db.open) app.db.close()
    rmSync(home, { recursive: true, force: true })
  })
  return { ...app, home, clock, configure, credentials, im, rows, events, send, download, fetchModel, tool, hold, restart, completion }
}

test('三条 IM 同批中间成员换代被 IGNORE，整批回滚且原队位拦住后继', async () => {
  const f = fixture()
  f.hold()
  f.im('甲', 'a')
  f.im('乙', 'b')
  f.im('丙', 'c')
  await expect.poll(() => f.fetchModel.mock.calls.length).toBe(1)
  const original = f.db.prepare('SELECT id,admissionSeq FROM turns').get()
  const { db, channels, chat } = await f.restart()
  let attempts = 0
  db.function('refuse', () => ++attempts)
  db.exec(`CREATE TEMP TRIGGER refuse_second BEFORE UPDATE OF turn_generation ON event_inbox
    WHEN OLD.external_id='b' AND NEW.turn_generation=1 BEGIN SELECT refuse(); SELECT RAISE(IGNORE); END`)
  const next = web('后继')
  chat.ask(next)
  const done = channels.startup()
  await expect.poll(() => attempts).toBeGreaterThan(0)
  expect(f.rows()).toMatchObject([0, 0, 0].map(turn_generation => ({ turn_generation })))
  expect(f.fetchModel).toHaveBeenCalledOnce()
  expect(db.prepare('SELECT generation FROM turn_output ORDER BY rowid').pluck().all()).toEqual([0, 0])
  db.exec('DROP TRIGGER refuse_second')
  await done
  await chat.waitForTurn(next.id)
  expect(db.prepare('SELECT id,admissionSeq FROM turns ORDER BY rowid LIMIT 1').get()).toEqual(original)
  expect(f.rows()).toMatchObject([1, 1, 1].map(turn_generation => ({ turn_generation, state: 'done' })))
  expect(db.prepare('SELECT state FROM runs ORDER BY rowid').pluck().all()).toEqual(['failed', 'delivered', 'delivered'])
  expect(f.send).toHaveBeenCalledOnce()
})

test('同批回信第二段失败，重启只补未确认分片，投递元数据统一在发件箱', async () => {
  const f = fixture()
  const body = '甲'.repeat(4000) + '乙'.repeat(4000) + '丙'.repeat(500)
  f.fetchModel.mockResolvedValueOnce(response(body))
  f.send.mockResolvedValueOnce(success()).mockResolvedValueOnce(new Response('', { status: 503 }))
  for (const text of ['一', '二', '三']) f.im(text)
  await expect.poll(() => f.send.mock.calls.length, { interval: 5 }).toBe(2)
  await f.channels.shutdown()
  expect(f.rows()).toMatchObject([
    { batch_owner: 1, state: 'done', attempts: 0 },
    ...[0, 0].map(batch_owner => ({ batch_owner, state: 'done', attempts: 0 })),
  ])
  expect(f.db.prepare("SELECT kind,state,attempts,receipts_json,text FROM outbox WHERE surface='telegram'").get()).toMatchObject({
    kind: 'im_reply', state: 'retry', attempts: 1, receipts_json: '["text:0"]', text: expect.stringContaining('丙'),
  })
  f.clock.now += 30_000
  const { db, channels } = await f.restart()
  await channels.startup()
  const parts = f.send.mock.calls.flat()
  expect(parts).toHaveLength(4)
  expect(parts[0]! + parts[2]! + parts[3]!).toBe(body)
  expect(parts[1]).toBe(parts[2])
  expect(f.fetchModel).toHaveBeenCalledOnce()
  expect(f.rows()).toMatchObject([1, 0, 0].map(batch_owner => ({ batch_owner, state: 'done' })))
  expect(db.prepare("SELECT state FROM outbox WHERE surface='telegram'").pluck().get()).toBe('sent')
  expect(() => db.exec("UPDATE event_inbox SET sender_id='other' WHERE batch_owner=0")).toThrow(/sealed/)
})

test('Web 在防抖内同步准入 IM 前缀，不等定时器，IM 与 Web 按行号共用历史', async () => {
  const f = fixture(700)
  f.im('先到')
  f.im('补充')
  expect(f.chat.timeline()).toHaveLength(0)
  const input = web('桌面')
  expect(f.chat.ask(input)).toBe(202)
  expect(f.chat.timeline().map(t => t.question)).toEqual(['先到\n补充', '桌面'])
  await f.chat.waitForTurn(input.id)
  await f.channels.waitForIdle()
  expect(f.db.prepare('SELECT source FROM event_inbox ORDER BY seq').pluck().all()).toEqual(['telegram','telegram','web'])
  expect(String(f.fetchModel.mock.calls[1]?.[1]?.body)).toContain('补充')
  expect(f.chat.ask(input)).toBe(204)
  expect(f.db.prepare("SELECT COUNT(*) FROM event_inbox WHERE source='web'").pluck().get()).toBe(1)
})

function stageCard(db: Database.Database, parent: string) {
  db.prepare(`INSERT INTO turn_clarifications(id,topic,parent_turn_id,status,questions_json,created,updated)
    VALUES(?,1,?,'pending',?,1,1)`).run(randomUUID(), parent, JSON.stringify(card))
}

test('无痕澄清卡后的 1B 单独消费，后续普通消息不会继承无痕', async () => {
  const f = fixture()
  const parent = randomUUID()
  f.db.prepare("INSERT INTO turns(id,state,question,memoryDisabled) VALUES(?,'done','选路线',1)").run(parent)
  stageCard(f.db, parent)
  f.im('1B')
  f.im('明天出发')
  await f.channels.waitForIdle()
  const [, first, second] = f.chat.timeline()
  expect(first).toMatchObject({ question: '1B', memoryDisabled: true })
  expect(second).toMatchObject({ question: '明天出发', memoryDisabled: false })
  expect(f.chat.get(parent)?.clarification).toMatchObject({ status: 'answered', replyTurnId: first?.id })
})

test('已提交 ask_user 后进程中断，开放 Web 前同步固定 IM 快照与运行终态', async () => {
  const f = fixture(0)
  f.hold()
  f.im('选路线')
  const parent = f.chat.timeline()[0]!.id
  await expect.poll(() => f.fetchModel.mock.calls.length).toBe(1)
  stageCard(f.db, parent)
  const { db, chat, channels } = await f.restart()
  expect(chat.get(parent)?.clarification?.status).toBe('pending')
  expect(f.rows()).toMatchObject([{ state: 'done' }])
  expect(db.prepare("SELECT kind,text,plain_text FROM outbox WHERE surface='telegram'").get())
    .toMatchObject({ kind: 'im_reply', text: expect.stringContaining('交通方式'), plain_text: 1 })
  expect(db.prepare('SELECT state FROM runs').pluck().get()).toBe('delivered')
  expect(f.events().at(-1)).toMatchObject({ kind: 'assistant_final', text: expect.stringContaining('地铁') })
  const input = web('另一个问题')
  chat.ask(input)
  expect(chat.get(parent)?.clarification?.status).toBe('superseded')
  await channels.startup()
  await chat.waitForTurn(input.id)
  expect(f.send.mock.calls.flat()).toEqual([expect.stringContaining('交通方式')])
})

test('700ms 滑窗仅由新消息延长，1400ms 封顶，三条同批一轮一次回信', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const f = fixture(700)
  f.im('甲', 'a')
  async function tick(ms: number) {
    await vi.advanceTimersByTimeAsync(0)
    f.clock.now += ms
    await vi.advanceTimersByTimeAsync(ms)
  }
  await tick(600)
  f.im('乙', 'b')
  await tick(600)
  f.im('丙', 'c')
  await tick(199)
  expect(f.im('丙', 'c')).toBe(false)
  expect(f.chat.timeline()).toHaveLength(0)
  await tick(1)
  await f.channels.waitForIdle()
  expect(f.chat.timeline().map(t => t.question)).toEqual(['甲\n乙\n丙'])
  expect(f.send).toHaveBeenCalledOnce()
  expect(f.fetchModel).toHaveBeenCalledOnce()
  expect(f.db.prepare('SELECT trigger_kind,state FROM runs').all()).toEqual([{ trigger_kind: 'telegram', state: 'delivered' }])
  expect(f.events().map(e => e.kind)).toEqual(['user_message','assistant_final'])
})

test('回拨时钟仍按 seq，重复投递不重置计时，不同发送者隔离', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const f = fixture(700)
  f.im('甲', 'first')
  await vi.advanceTimersByTimeAsync(500)
  f.clock.now = 1500
  expect(f.im('重复', 'first')).toBe(false)
  await vi.advanceTimersByTimeAsync(200)
  expect(f.chat.timeline()[0]?.question).toBe('甲')
  f.im('乙')
  f.clock.now -= 500
  f.im('丙', 'other', 'second')
  await vi.advanceTimersByTimeAsync(800)
  await f.channels.waitForIdle()
  expect(f.chat.timeline().map(t => t.question)).toEqual(['甲','乙','丙'])
})

test('人类消息不跨沙盒指针或凭据熔断边界，三个 6000 字输入按 16000 字上限拆批', async () => {
  const f = fixture()
  f.im('先到')
  const job = f.completion()
  saveSandboxCompletion(f.runtime, job)
  f.im('后到')
  f.im('含凭据 ' + secret)
  for (const word of ['甲','乙','丙']) f.im(word.repeat(6000))
  await f.channels.waitForIdle()
  const questions = f.chat.timeline().map(t => t.question)
  expect(questions).toEqual(['先到','后到','甲'.repeat(6000) + '\n' + '乙'.repeat(6000),'丙'.repeat(6000)])
  expect(f.send.mock.calls.flat().filter(text => text.includes(SECRET_TRIPWIRE))).toHaveLength(1)
  expect(JSON.stringify(f.rows())).not.toContain(secret)
  expect(f.db.prepare("SELECT batch_id,state FROM event_inbox WHERE source='sandbox'").get())
    .toEqual({ batch_id: null, state: 'pending' })
})

test('话题删除失败不释放运行，事件拒绝修改和冲突替换，成功删除级联清理隐私数据', async () => {
  const f = fixture()
  const topic = f.chat.createTopic().id
  const release = f.hold()
  const input = { ...web('私有问题'), topic, memoryDisabled: true }
  const pending = f.chat.askAndWait(input)
  await expect.poll(() => f.fetchModel.mock.calls.length).toBe(1)
  f.db.exec("CREATE TEMP TRIGGER veto BEFORE DELETE ON chat_topics BEGIN SELECT RAISE(ABORT,'拒绝删除'); END")
  expect(() => f.chat.deleteTopic(topic)).toThrow('拒绝删除')
  f.db.exec('DROP TRIGGER veto')
  release()
  expect((await pending).turn?.state).toBe('done')
  expect(() => f.db.exec("UPDATE session_events SET payload_json='{}'")).toThrow('append-only')
  expect(() => f.db.exec('DELETE FROM session_events')).toThrow('append-only')
  expect(() => f.db.exec(`REPLACE INTO session_events(seq,topic,kind,payload_json,created_at)
    VALUES(1,${topic},'system_notice','{}',0)`)).toThrow('append-only')
  expect(f.chat.deleteTopic(topic)).toBe(204)
  for (const name of ['runs','turns','session_events','event_inbox'])
    expect(f.db.prepare(`SELECT count(*) FROM ${name}`).pluck().get()).toBe(0)
  expect(f.db.pragma('foreign_key_check')).toEqual([])
})

test('Pi 有序记录拒绝与授权，过滤凭据，48000 中文字工具输出和回答都不依赖临时溢出文件', async () => {
  const f = fixture()
  const long = '甲'.repeat(48_000)
  f.tool.mockResolvedValueOnce(long)
  f.fetchModel.mockResolvedValueOnce(response([
    { name: 'unknown', args: { config: 'never' } },
    { name: 'example', args: { query: '合成', password: 'hidden' } },
  ])).mockResolvedValueOnce(response(long))
  const answer = await f.chat.askAndWait(web('检查'))
  expect(answer.turn?.answer.length).toBe(48_000)
  const events = f.events()
  expect(events.map(e => e.kind)).toEqual(['user_message','assistant_tool_call','tool_result','assistant_tool_call','tool_result','assistant_final'])
  expect(events[1]).toMatchObject({ ordinal: 0, round: 0, authorized: false, blockReason: expect.any(String), args: {} })
  expect(events[2]).toMatchObject({ isError: true, toolCallId: 'call0' })
  expect(events[3]).toMatchObject({ ordinal: 1, authorized: true, args: { query: '合成' } })
  expect(events[4].text.length).toBe(long.length)
  expect(events[5].text.length).toBe(long.length)
  expect(JSON.stringify(events)).not.toMatch(/hidden|never|synthetic-inbox-key/)
  const insert = f.db.prepare("INSERT INTO session_events(topic,kind,payload_json,created_at) VALUES(1,'system_notice',?,1)")
  for (const raw of ['data:image/png;base64,...', 'DATA:AUDIO/mp3', 'data:video/mpeg', { nested: [{ base64: 'A'.repeat(500) }] },
    { jpeg: 'B'.repeat(500) }, { 'data:image/png': '拒绝' }, '超'.repeat(180_000)])
    expect(() => insert.run(JSON.stringify(raw))).toThrow(/binary|oversized/)
  rmSync(join(f.home, 'cache', 'spillover'), { recursive: true, force: true })
  const backup = join(f.home, 'backup')
  createBackup(f.db, f.home, backup)
  expect(verifyHome(backup).sessionEvents).toBe(6)
})

test('超出 UTF-8 上限的正文截断并记录完整事件 SHA-256', async () => {
  const f = fixture()
  f.fetchModel.mockResolvedValueOnce(response('超'.repeat(180_000)))
  expect((await f.chat.askAndWait(web('长答'))).turn?.state).toBe('done')
  expect(f.events().at(-1)).toMatchObject({ truncated: true, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) })
  expect(f.db.prepare("SELECT octet_length(payload_json) FROM session_events WHERE kind='assistant_final'").pluck().get())
    .toBeLessThanOrEqual(524288)
})

test.each([
  'DROP TABLE schema_meta', 'DELETE FROM schema_meta', 'UPDATE schema_meta SET schema_version=2',
  'UPDATE schema_meta SET schema_version=3',
  'CREATE TABLE channel_inbound_dedup(id TEXT)', 'CREATE TABLE job_matches(id TEXT)', 'PRAGMA user_version=1',
  'DROP TABLE timers', 'DROP INDEX timers_turn_effect', 'DROP TRIGGER interrupt_timer_run',
  'DROP TABLE event_inbox', 'DROP TABLE runs', 'DROP TABLE session_events', 'DROP TABLE turns',
  'DROP TABLE memories', 'DROP TABLE attachments', 'DROP TABLE artifact_versions',
  'ALTER TABLE turns DROP COLUMN secretBlocked', 'DROP INDEX event_inbox_batch_owner',
  'DROP TRIGGER immutable_session_events',
  'DROP TRIGGER attempt_started', 'DROP TRIGGER progress_event_inbox_UPDATE',
])('核验与恢复在任何补表前拒绝 %s 且文件原封不动，常规启动自动删旧库重建 v4', sql => {
  const f = fixture()
  const source = join(f.home, 'backup')
  const target = join(f.home, 'copy')
  const manifest = createBackup(f.db, f.home, source)
  expect(manifest.version).toBe(4)
  const path = join(source, 'aide.sqlite')
  const snapshot = new Database(path)
  snapshot.exec('PRAGMA foreign_keys=OFF; ' + sql)
  snapshot.close()
  const bytes = readFileSync(path)
  manifest.database.digest = createHash('sha256').update(bytes).digest('hex')
  writeFileSync(join(source, 'manifest.json'), JSON.stringify(manifest))
  expect(() => openDatabase(source, { verifyExisting: true })).toThrow(/aide\.sqlite/)
  expect(() => verifyHome(source)).toThrow(/aide\.sqlite/)
  expect(() => restoreBackup(source, target)).toThrow(/aide\.sqlite/)
  expect(bytes.equals(readFileSync(path))).toBe(true)
  writeFileSync(join(source, 'model.secret'), 'keep-secret')
  const rebuilt = openDatabase(source)
  try {
    expect(rebuilt.prepare('SELECT schema_version FROM schema_meta WHERE id=1').pluck().get()).toBe(4)
  } finally {
    rebuilt.close()
  }
  expect(readFileSync(join(source, 'model.secret'), 'utf8')).toBe('keep-secret')
})

test('旧版清单、非空旧库和空快照一律被核验/恢复拒绝，常规启动自动重建完整 v4', () => {
  const f = fixture()
  const source = join(f.home, 'backup')
  const manifest = createBackup(f.db, f.home, source)
  writeFileSync(join(source, 'manifest.json'), JSON.stringify({ ...manifest, version: 3 }))
  expect(() => restoreBackup(source, join(f.home, 'copy'))).toThrow(/清单/)
  const path = join(source, 'aide.sqlite')
  rmSync(path)
  new Database(path).close()
  expect(() => openDatabase(source, { verifyExisting: true })).toThrow(/核心表/)
  const old = new Database(path)
  old.exec('CREATE TABLE schema_meta(id INTEGER PRIMARY KEY,schema_version INTEGER); INSERT INTO schema_meta VALUES(1,3)')
  old.close()
  expect(() => openDatabase(source, { verifyExisting: true })).toThrow(/需要 v4/)
  const rebuilt = openDatabase(source)
  try {
    expect(rebuilt.prepare('SELECT schema_version FROM schema_meta').pluck().get()).toBe(4)
  } finally {
    rebuilt.close()
  }
  const copy = openDatabase(f.home, { verifyExisting: true })
  expect(copy.prepare('SELECT schema_version FROM schema_meta').pluck().get()).toBe(4)
  copy.close()
})

test('在线备份只在副本回收运行与已领取批次，保留代次、队位和发件箱回执，拒绝破裂批次', async () => {
  const f = fixture()
  const release = f.hold()
  for (const part of ['甲','乙','丙']) f.im(part)
  await expect.poll(() => f.fetchModel.mock.calls.length).toBe(1)
  const t = f.db.prepare('SELECT id,admissionSeq FROM turns').get()
  const facts = `SELECT seq,batch_id,batch_owner,turn_id,turn_generation FROM event_inbox ORDER BY seq`
  const source = join(f.home, 'backup')
  const target = join(f.home, 'copy')
  createBackup(f.db, f.home, source)
  expect(f.db.prepare("SELECT state FROM runs").pluck().get()).toBe('running')
  expect(f.db.prepare("SELECT DISTINCT state FROM event_inbox").pluck().all()).toEqual(['claimed'])
  const summary = restoreBackup(source, target)
  expect(summary).toMatchObject({ eventInbox: 3, runs: 1, sessionEvents: 2, queuedChannelInbox: 3 })
  const restored = openDatabase(target)
  try {
    expect(restored.prepare('SELECT id,admissionSeq FROM turns').get()).toEqual(t)
    expect(restored.prepare(facts).all()).toEqual(f.db.prepare(facts).all())
    expect(restored.prepare("SELECT DISTINCT state FROM event_inbox").pluck().all()).toEqual(['pending'])
    expect(restored.prepare('SELECT state FROM runs').pluck().get()).toBe('failed')
    restored.exec("UPDATE runs SET state='running'")
    expect(() => verifyHome(target)).toThrow(/未结算运行/)
    restored.exec("UPDATE runs SET state='failed'; UPDATE event_inbox SET batch_owner=0")
    expect(() => verifyHome(target)).toThrow(/批次/)
  } finally { restored.close() }
  release()
  await f.channels.waitForIdle()
})

test('媒体保存返回空值保持原始队位，重启只在附件指针持久化后放行文字', async () => {
  const f = fixture()
  f.download.mockImplementation(async () => new Response(''))
  f.im('文件', 'media', 'owner', true)
  f.im('紧随')
  await f.channels.waitForIdle()
  expect(f.fetchModel).not.toHaveBeenCalled()
  expect(f.rows()).toMatchObject([
    { state: 'pending', payload_json: expect.not.stringContaining('resolvedCount') },
    { state: 'pending', turn_id: null },
  ])
  f.download.mockImplementation(async () => new Response('内容', { headers: { 'content-type': 'text/plain' } }))
  f.clock.now += 1000
  const { chat, channels } = await f.restart()
  await channels.startup()
  expect(chat.timeline().map(t => t.question)).toEqual(['文件','紧随'])
  expect(chat.timeline()[0]?.files).toHaveLength(1)
})

test('关停取消防抖且等待结束，重启缺凭据不越序，补回凭据后按原序恢复', async () => {
  const f = fixture(700)
  f.im('一')
  f.im('二')
  const idle = f.channels.waitForIdle()
  await f.channels.shutdown(100)
  await idle
  expect(f.fetchModel).not.toHaveBeenCalled()
  rmSync(f.credentials)
  const missing = await f.restart()
  await missing.channels.startup()
  expect(f.rows()).toMatchObject([{ state: 'pending', attempts: 0 },{ state: 'pending', attempts: 0 }])
  expect(f.fetchModel).not.toHaveBeenCalled()
  f.configure()
  f.clock.now += 1000
  const { channels, chat } = await f.restart()
  await channels.startup()
  expect(chat.timeline().map(t => t.question)).toEqual(['一\n二'])
  expect(f.send).toHaveBeenCalledOnce()
})

test('沙盒完成指针与私有结果同步回滚，重启单次发布，无脚本和汇报模型重跑', async () => {
  const f = fixture()
  const job = f.completion()
  f.db.exec(`CREATE TEMP TRIGGER veto BEFORE INSERT ON event_inbox
    WHEN NEW.source='sandbox' BEGIN SELECT RAISE(IGNORE); END`)
  expect(() => saveSandboxCompletion(f.runtime, job)).toThrow()
  expect(f.db.prepare('SELECT * FROM sandbox_completions').all()).toEqual([])
  f.db.exec('DROP TRIGGER veto')
  saveSandboxCompletion(f.runtime, job)
  saveSandboxCompletion(f.runtime, job)
  expect(f.db.prepare('SELECT source_class,dedupe_key,state FROM event_inbox').all()).toEqual([
    { source_class: 'system', dedupe_key: 'sandbox:' + job.turnId, state: 'pending' },
  ])
  f.db.exec(`CREATE TEMP TRIGGER block_settle BEFORE UPDATE OF state ON event_inbox
    WHEN NEW.source='sandbox' BEGIN SELECT RAISE(IGNORE); END`)
  await expect(f.chat.recoverSandboxCompletions()).rejects.toThrow()
  expect(f.chat.timeline()).toHaveLength(0)
  expect(f.db.prepare('SELECT turnId FROM sandbox_completions').pluck().get()).toBe(job.turnId)
  const { chat, db, channels } = await f.restart()
  await Promise.all([chat.recoverSandboxCompletions(), chat.recoverSandboxCompletions()])
  await chat.recoverSandboxCompletions()
  await channels.waitForIdle()
  expect(db.prepare("SELECT state,turn_id FROM event_inbox WHERE source='sandbox'").all())
    .toEqual([{ state: 'done', turn_id: job.turnId }])
  expect(db.prepare('SELECT * FROM sandbox_completions').all()).toHaveLength(0)
  expect(chat.timeline()).toHaveLength(1)
  expect(f.fetchModel).not.toHaveBeenCalled()
  expect(f.events()).toMatchObject([{ kind: 'assistant_final', dbTainted: 1, tainted: true, origin: 'external_untrusted' }])
})

test('Web、系统、普通回执不触发 IM 待恢复投影，只有渠道入站进入诊断', async () => {
  const f = fixture(700)
  await f.chat.askAndWait(web('网页'))
  const before = readProgressSnapshot(f.db)
  saveSandboxCompletion(f.runtime, f.completion())
  expect(readProgressSnapshot(f.db)).toEqual(before)
  f.im('手机')
  expect(readProgressSnapshot(f.db)).toMatchObject({ channels: before.channels + 1, chat: before.chat })
  expect(openDiagnostics(f.db).overview().channels.inboundByState).toEqual({ queued: 1 })
  f.db.exec("UPDATE event_inbox SET last_error='本机测试' WHERE source='web'")
  expect(readProgressSnapshot(f.db)).toMatchObject({ channels: before.channels + 1, chat: before.chat })
})

test('停止后立即编辑，旧代回调不能结算新运行或覆盖原 IM 快照', async () => {
  const f = fixture(0)
  const release = f.hold()
  f.im('请暂停')
  await expect.poll(() => f.fetchModel.mock.calls.length).toBe(1)
  const { id } = f.chat.timeline()[0]!
  expect(f.chat.stop(id)).toBe(202)
  expect(f.chat.edit(id, '新的问题')).toBe(202)
  release()
  await f.chat.waitForTurn(id)
  await f.channels.waitForIdle()
  expect(f.send.mock.calls.flat()).toEqual(['本轮回答已在工作台手动停止。'])
  expect(f.db.prepare('SELECT generation,state FROM runs ORDER BY rowid').all())
    .toEqual([{ generation: 0, state: 'cancelled' }, { generation: 1, state: 'delivered' }])
  expect(JSON.stringify(f.events())).not.toContain('迟到')
})

test('后台执行按 attempt 区分静默、失败、交付和取消，只有真实交付关联 turn', async () => {
  const f = fixture()
  const task = f.delegations.createScheduled(randomUUID(), {
    goal: '检查库存', deliverable: '报告变化', acceptance: '仅变化时提醒', source: '已有资料', budget: 0, stop: '取消时停止',
  }, { kind: 'fixed_interval', everyMs: 600_000, firstBehavior: 'notify' })!
  const now = Date.now()
  f.fetchModel.mockResolvedValueOnce(response('NO_REPLY'))
  await f.chat.runDelegation(task.id, now)
  f.fetchModel.mockResolvedValueOnce(Response.json({ error: { message: 'bad request' } }, { status: 400 }))
  await f.chat.runDelegation(task.id, now + 1)
  f.db.exec("UPDATE task_runs SET retryAt=0 WHERE state='retry'")
  await f.chat.recoverDelegations()
  const release = f.hold()
  const last = f.chat.runDelegation(task.id, now + 2)
  await expect.poll(() => f.fetchModel.mock.calls.length).toBe(4)
  expect(f.chat.controlTask(task.id, 'cancel')).toBe(202)
  release()
  await last
  expect(f.db.prepare('SELECT attempt,state,turn_id FROM runs ORDER BY rowid').all()).toEqual([
    { attempt: 1, state: 'silent', turn_id: null },
    { attempt: 1, state: 'failed', turn_id: null },
    { attempt: 2, state: 'delivered', turn_id: expect.any(String) },
    { attempt: 1, state: 'cancelled', turn_id: null },
  ])
  f.db.prepare('DELETE FROM delegations WHERE id=?').run(task.id)
  expect(f.events()).toEqual([])
  expect(f.db.pragma('foreign_key_check')).toEqual([])
})

test('Telegram 仅在收件箱提交后写游标，游标写入失败不会推进内存 offset', async () => {
  const f = fixture()
  const offsets: number[] = []
  const commits: number[] = []
  const handle = startTelegramLongPolling({
    apiBase: 'https://tg.invalid', botToken: 'synthetic-bot', getOffset: () => 7, retryDelayMs: 1,
    setOffset: offset => {
      commits.push(offset)
      if (commits.length === 1) throw Error('游标拒写')
    },
    authorizeChat: (_chatId, _type, payload) => ({ status: 'allow', payload }),
    onInbound: entry => { f.channels.enqueueInbound('telegram', entry) },
    onVerified: () => {}, onState: () => {},
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/getMe')) return Response.json({ ok: true, result: { id: 1, username: 'bot' } })
      offsets.push(JSON.parse(String(init?.body)).offset)
      if (offsets.length > 2) return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
      })
      return Response.json({ ok: true, result: [{ update_id: 7, message: {
        chat: { id: 'owner', type: 'private' }, message_id: 1, text: '收到',
      } }] })
    },
  })
  try {
    await expect.poll(() => offsets.length).toBe(3)
    expect(offsets).toEqual([7,7,8])
    expect(commits).toEqual([8,8])
    await f.channels.waitForIdle()
    expect(f.rows()).toHaveLength(1)
    expect(f.send).toHaveBeenCalledOnce()
  } finally { await handle.stop() }
})

test.each([
  ['绑定', 'turn_id', 'NEW.turn_id IS NOT NULL'],
  ['完成', 'state', "NEW.state='done'"],
  ['失败', 'state', "NEW.state='failed'"],
])('整批%s时中间行被 IGNORE，原地重试不重复推理或投递', async (stage, column, when) => {
  const f = fixture()
  let refused = 0
  f.db.function('ignore_once', () => Number(++refused === 1))
  f.db.exec(`CREATE TEMP TRIGGER skip_middle BEFORE UPDATE OF ${column} ON event_inbox
    WHEN OLD.external_id='b' AND ${when} AND ignore_once() BEGIN SELECT RAISE(IGNORE); END`)
  if (stage === '失败') {
    const staleTurn = randomUUID()
    f.db.prepare("INSERT INTO turns(id,question,state,answer,sourceChannel) VALUES(?,'旧题','done','旧答','telegram')").run(staleTurn)
    f.db.prepare('INSERT INTO turn_output(turn_id,generation) VALUES(?,1)').run(staleTurn)
    for (const id of ['a', 'b', 'c']) {
      f.db.prepare(`INSERT INTO event_inbox(id,source,source_class,external_id,dedupe_key,sender_id,chat_id,payload_json,
        state,available_at,created_at,batch_id,batch_owner,turn_id,turn_generation)
        VALUES(?,'telegram','human',?,?,?,?,?,'pending',0,0,'fail-batch',?,?,0)`)
        .run(id === 'a' ? 'fail-batch' : randomUUID(), id, 'telegram:' + id, 'owner', 'owner',
          JSON.stringify({ text: id, media: [] }), Number(id === 'a'), staleTurn)
    }
    await f.channels.drainInbox()
  }
  if (stage !== '失败') for (const id of ['a', 'b', 'c']) f.im(id, id)
  await f.channels.waitForIdle()
  expect(refused).toBe(2)
  if (stage !== '失败') {
    expect(f.fetchModel).toHaveBeenCalledOnce()
    expect(f.send).toHaveBeenCalledOnce()
    const [one] = f.chat.timeline()
    expect(one).toMatchObject({ question: 'a\nb\nc', state: 'done', answer: '完成' })
    expect(f.rows()).toMatchObject([1, 0, 0].map(batch_owner => ({
      batch_owner, turn_id: one!.id, state: 'done',
    })))
    expect(f.events().map(e => e.kind)).toEqual(['user_message','assistant_final'])
  } else {
    expect(f.rows()).toMatchObject([1, 0, 0].map(batch_owner => ({ batch_owner, state: 'failed' })))
  }
})

test('澄清提交经过 Web 准入，先消费已经到达的手机简码，重复提交只记一笔', async () => {
  const f = fixture(700)
  const create = () => {
    const parent = randomUUID()
    f.db.prepare("INSERT INTO turns(id,state,question,memoryDisabled) VALUES(?,'done','选路线',1)").run(parent)
    stageCard(f.db, parent)
    const cardId = f.db.prepare("SELECT id FROM turn_clarifications WHERE parent_turn_id=?").pluck().get(parent) as string
    return { parent, payload: { id: randomUUID(), cardId, action: 'skip' as const, answers: [] } }
  }
  const first = create()
  f.im('1B')
  expect(f.chat.submitClarification(first.parent, first.payload)).toBe(409)
  expect(f.chat.get(first.parent)?.clarification?.status).toBe('answered')
  await f.channels.waitForIdle()
  const second = create()
  expect(f.chat.submitClarification(second.parent, second.payload)).toBe(202)
  expect(f.chat.submitClarification(second.parent, second.payload)).toBe(204)
  await f.chat.waitForTurn(second.payload.id)
  expect(f.chat.get(second.payload.id)?.memoryDisabled).toBe(true)
  expect(f.db.prepare("SELECT turn_id FROM event_inbox WHERE source='web'").pluck().all()).toEqual([second.payload.id])
})

test('主话题推理期间入站的 IM 前缀在 Web 之前封口，模型按 A、B、C 读取历史', async () => {
  const f = fixture(700)
  const release = f.hold()
  const first = f.chat.askAndWait(web('A'))
  await expect.poll(() => f.fetchModel.mock.calls.length).toBe(1)
  f.im('B1')
  f.im('B2')
  const last = f.chat.askAndWait(web('C'))
  expect(f.chat.timeline().map(t => t.question)).toEqual(['A', 'B1\nB2', 'C'])
  release()
  await Promise.all([first, last, f.channels.waitForIdle()])
  expect(f.fetchModel).toHaveBeenCalledTimes(3)
  expect(String(f.fetchModel.mock.calls[2]![1]?.body)).toContain('B2')
  expect(f.send).toHaveBeenCalledOnce()
})

test('后台关停在中断事务内回队，迟到的旧执行不得交付，重启仅启动下一次尝试', async () => {
  const f = fixture()
  const task = f.delegations.createScheduled(randomUUID(), {
    goal: '合成检查', deliverable: '变更', acceptance: '有变化才提醒', source: '已有资料', budget: 0, stop: '取消',
  }, { kind: 'fixed_interval', everyMs: 600_000, firstBehavior: 'notify' })!
  const release = f.hold()
  const pending = f.chat.runDelegation(task.id, Date.now())
  await expect.poll(() => f.fetchModel.mock.calls.length).toBe(1)
  await f.chat.shutdown(0)
  expect(f.db.prepare('SELECT state FROM task_runs').pluck().get()).toBe('retry')
  expect(f.db.prepare('SELECT state FROM runs').pluck().get()).toBe('failed')
  expect(f.events()).toMatchObject([{ kind: 'run_error', reason: 'retry' }])
  release()
  await pending
  expect(f.chat.timeline()).toHaveLength(0)
  const { chat, db } = await f.restart()
  await chat.recoverDelegations()
  expect(db.prepare('SELECT attempt,state FROM runs ORDER BY rowid').all()).toEqual([
    { attempt: 1, state: 'failed' }, { attempt: 2, state: 'delivered' },
  ])
  expect(chat.timeline()).toHaveLength(1)
  expect(JSON.stringify(f.events())).not.toContain('迟到')
})

test('快照拒绝丢失私有结果的沙盒指针以及缺失指针的私有结果', () => {
  const f = fixture()
  const job = f.completion()
  saveSandboxCompletion(f.runtime, job)
  const copy = join(f.home, 'backup')
  createBackup(f.db, f.home, copy)
  expect(verifyHome(copy).eventInbox).toBe(1)
  const db = openDatabase(copy)
  try {
    db.exec('DELETE FROM event_inbox')
    expect(() => verifyHome(copy)).toThrow(/沙盒/)
    f.db.exec('DELETE FROM sandbox_completions')
    expect(() => verifyHome(f.home)).toThrow(/沙盒/)
  } finally { db.close() }
})

test('可用时间未到的 IM 队首保持顺序，普通重开不回收在线运行', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const f = fixture(700)
  f.im('先到')
  f.db.exec('UPDATE event_inbox SET available_at=created_at+1200')
  f.im('后到')
  await vi.advanceTimersByTimeAsync(0)
  f.clock.now += 1199
  await vi.advanceTimersByTimeAsync(1199)
  expect(f.chat.timeline()).toHaveLength(0)
  const release = f.hold()
  f.clock.now++
  await vi.advanceTimersByTimeAsync(1)
  const other = openDatabase(f.home, { verifyExisting: true })
  try {
    expect(other.prepare('SELECT state FROM runs').pluck().get()).toBe('running')
    expect(other.prepare('SELECT DISTINCT state FROM event_inbox').pluck().all()).toEqual(['claimed'])
  } finally { other.close() }
  release()
  await f.channels.waitForIdle()
  expect(f.chat.timeline().map(t => t.question)).toEqual(['先到\n后到'])
})

test('工具结果保留外部来源，后续调用和最终消息继续携带污点并使用独立轮次', async () => {
  const f = fixture()
  f.fetchModel.mockResolvedValueOnce(response([{ name: 'list_library', args: {} }]))
    .mockResolvedValueOnce(response([{ name: 'example', args: { query: '只读' } }]))
    .mockResolvedValueOnce(response('完成检查'))
  await f.chat.askAndWait(web('列出资料，检查内容'))
  const events = f.events()
  expect(events.slice(2)).toMatchObject([
    { kind: 'tool_result', round: 0, ordinal: 0, toolName: 'list_library', origin: 'external_untrusted' },
    { kind: 'assistant_tool_call', round: 1, ordinal: 0, origin: 'external_untrusted' },
    { kind: 'tool_result', round: 1, ordinal: 0, origin: 'external_untrusted' },
    { kind: 'assistant_final', round: 2, origin: 'external_untrusted' },
  ])
  expect(f.db.prepare('SELECT tainted FROM session_events ORDER BY seq').pluck().all()).toEqual([0,0,1,1,1,1])
  expect(f.db.prepare('SELECT frozen_prefix_hash FROM runs').pluck().get()).toMatch(/^[a-f0-9]{64}$/)
})

test('澄清回复缺少代次时回滚整轮，保留父卡与无痕状态', () => {
  const f = fixture()
  const parent = randomUUID()
  f.db.prepare("INSERT INTO turns(id,state,question,memoryDisabled) VALUES(?,'done','选路线',1)").run(parent)
  stageCard(f.db, parent)
  f.db.exec('CREATE TEMP TRIGGER veto BEFORE INSERT ON turn_output BEGIN SELECT RAISE(IGNORE); END')
  expect(() => f.chat.ask(web('1B'))).toThrow(/代次/)
  expect(f.chat.get(parent)?.clarification?.status).toBe('pending')
  expect(f.chat.timeline()).toHaveLength(1)
  expect(f.db.prepare('SELECT id FROM event_inbox').all()).toEqual([])
})

test('Telegram 在同轮两个跟进落库后崩溃，重启换代重放相对时间时不再次安排', async () => {
  const f = fixture()
  const calls = ['甲', '乙'].map(title => ({
    name: 'set_followup_timer', args: { mode: 'remind', title, prompt: '查看' + title, delay_minutes: 5 },
  }))
  f.fetchModel.mockResolvedValueOnce(response(calls))
  f.hold()
  f.im('五分钟后分别提醒我查看甲和乙')
  await expect.poll(() => f.fetchModel.mock.calls.length).toBe(2)
  const first = f.chat.listTimers()
  expect(first).toHaveLength(2)
  const { db, channels, chat } = await f.restart()
  f.fetchModel.mockResolvedValueOnce(response(calls))
  await channels.startup()
  expect(f.rows()).toMatchObject([{ turn_generation: 1, state: 'done' }])
  expect(chat.listTimers()).toEqual(first)
  expect(db.prepare('SELECT effect_index FROM timers ORDER BY effect_index').pluck().all()).toEqual([0, 1])
  expect(f.send).toHaveBeenCalledOnce()
})
