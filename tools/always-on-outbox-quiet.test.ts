import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { openDatabase, readProgressSnapshot } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openArtifacts } from '../apps/server/src/modules/artifacts/index.js'
import { createBackup, verifyHome } from '../apps/server/src/modules/backup/index.js'
import { deliverParts } from '../apps/server/src/modules/channels/shared.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { createChatRuntime } from '../apps/server/src/modules/chat/runtime.js'
import { openSandboxRecovery, saveSandboxCompletion, submitSandboxCompletion } from '../apps/server/src/modules/chat/sandbox-settlement.js'
import { turnUsage } from '../apps/server/src/modules/chat/turn-output.js'
import { cancelInTx, expireDeferred, resolveInTx } from '../apps/server/src/modules/deferred/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openDiagnostics } from '../apps/server/src/modules/diagnostics/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'
import { openNotifications } from '../apps/server/src/modules/notifications/index.js'
import {
  computeDeliverAt, computeEffectiveThreshold, enqueueDirectedInTx, evaluateQuietGate, nextAllowedDeliveryAt,
  notificationDecision, openImDispatcher, verifyOutboxInBackup,
} from '../apps/server/src/modules/outbox/index.js'
import { notificationRoutes } from '../apps/server/src/routes/notifications.js'

type Deliver = Parameters<typeof openImDispatcher>[1]['deliver']
const noon = Date.parse('2031-03-04T12:00:00+08:00')
const terms = { goal: '私有主题', source: '模拟', deliverable: '合成摘要', budget: 0, acceptance: '完整', stop: '取消' }
const notice = { kind: 'sandbox', title: '后台结果', body: '合成内容', dedupeKey: 'one' }
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'aide5-'))
  const db = openDatabase(home)
  const web = openNotifications(db)
  const tasks = openDelegations(db)
  const clock = { now: noon }
  const recipients = { telegram: ['owner'], feishu: [] as string[] }
  const delivered: string[] = []
  function dispatcher(deliver: Deliver = async (_, recipient, reply) => {
    delivered.push(recipient + ':' + reply.text)
    reply.progress.confirm('["text:0"]')
  }) {
    return openImDispatcher(db, {
      clock: () => clock.now, closed: () => false, recipients: c => recipients[c],
      failure: () => ({ message: '中断', retryable: true }), deliver, onError: () => {},
    })
  }
  const rows = () => db.prepare('SELECT * FROM outbox ORDER BY rowid').all()
  function task(topic = 1, hidden = false, once = false) {
    const id = randomUUID()
    db.prepare("INSERT INTO turns(id,topic,question,state,memoryDisabled) VALUES(?,?,'合成','done',?)").run(id, topic, Number(hidden))
    return tasks.createScheduled(id, terms, once ? { kind: 'at', at: noon + 1000 } :
      { kind: 'fixed_interval', everyMs: 600_000, firstBehavior: 'notify' }, noon)!.id
  }
  onTestFinished(() => {
    if (db.open) db.close()
    rmSync(home, { recursive: true, force: true })
  })
  return { db, web, tasks, home, clock, recipients, delivered, dispatcher, rows, task }
}

test.each(['IGNORE', "ABORT,'磁盘忙'"])('分段确认 %s 后重放，正文不重发，后续段和同车道后续消息有序', async fault => {
  const f = fixture()
  const sent: string[] = []
  const im = f.dispatcher(async (_, __, reply) => deliverParts(reply, 1, text => text.split('|'),
    async text => { sent.push(text) }, async () => { throw Error('无附件') }))
  f.db.exec(`CREATE TRIGGER busy BEFORE UPDATE OF receipts_json ON outbox BEGIN SELECT RAISE(${fault}); END`)
  await im.broadcast('a', '甲|乙', [], false)
  await im.broadcast('b', '丙', [], false)
  expect(sent).toEqual(['甲'])
  expect(f.rows()).toMatchObject([{ state: 'sending', attempts: 0, claim_token: expect.any(String) }, { state: 'pending' }])
  f.db.exec('DROP TRIGGER busy')
  await im.flushIm()
  expect(sent).toEqual(['甲','乙','丙'])
  expect(f.rows()).toMatchObject([{ state: 'sent', attempts: 0, claim_token: null, receipts_json: '["text:0","text:1"]' },
    { state: 'sent', attempts: 0 }])
})

test.each(['IGNORE', "ABORT,'磁盘忙'"])('最终结算 %s 仅重放原写入，撤销清理未结算记录', async fault => {
  const f = fixture()
  const im = f.dispatcher()
  f.db.exec(`CREATE TRIGGER busy BEFORE UPDATE OF state ON outbox WHEN NEW.state='sent' BEGIN SELECT RAISE(${fault}); END`)
  await im.broadcast('a', '甲', [], false)
  expect(f.rows()).toMatchObject([{ state: 'sending', receipts_json: '["text:0"]' }])
  f.clock.now++
  f.db.exec('DROP TRIGGER busy')
  expect(await im.flushIm()).toBe(1)
  expect(f.rows()).toMatchObject([{ state: 'sent', sent_at: noon, claim_token: null }])
  f.db.exec('CREATE TRIGGER busy BEFORE UPDATE OF receipts_json ON outbox BEGIN SELECT RAISE(IGNORE); END')
  await im.broadcast('b', '乙', [], false)
  im.revoke('telegram')
  f.db.exec('DROP TRIGGER busy')
  await im.flushIm()
  expect(f.rows()[1]).toMatchObject({ state: 'failed', claim_token: null, last_error: '已解除配对' })
  expect(f.delivered).toEqual(['owner:甲', 'owner:乙'])
})

test.each(['revoke','takeover','interrupt','delete','unpair'])('双实例恢复和在途 %s 阻断旧令牌', async mode => {
  const f = fixture()
  const owner = f.task()
  let signalStart!: () => void, resume!: () => void
  const started = new Promise<void>(resolve => { signalStart = resolve })
  const release = new Promise<void>(resolve => { resume = resolve })
  const sent: string[] = []
  const im = f.dispatcher(async (_, __, reply) => deliverParts(reply, 1, text => text.split('|'), async part => {
    sent.push(part)
    signalStart()
    await release
    if (mode === 'revoke') throw Error('模拟网络故障')
  }, async () => {}))
  f.db.transaction(() => im.enqueueInTx('a', '甲|乙', [], false, { kind: 'task', delegation: owner }))()
  const pending = im.flushIm()
  await started
  const peer = f.dispatcher()
  peer.recover()
  expect(await peer.flushIm()).toBe(0)
  expect(f.rows()).toMatchObject([{ state: 'sending', attempts: 0 }])
  if (mode === 'takeover') peer.takeover()
  if (mode === 'interrupt') im.interrupt()
  if (mode === 'revoke') im.revoke('telegram')
  if (mode === 'unpair') f.recipients.telegram = []
  if (mode === 'delete') {
    expect(f.tasks.impact(owner)?.notices).toBe(0)
    expect(f.tasks.remove(owner, true)).toBe(204)
  }
  resume()
  await pending
  expect(sent).toEqual(['甲'])
  if (mode === 'delete') expect(f.rows()).toEqual([])
  if (mode === 'revoke' || mode === 'unpair') {
    f.recipients.telegram = ['owner']
    f.clock.now += 300_000
    await im.flushIm()
    expect(f.rows()).toMatchObject([{ state: 'failed', attempts: 0, claim_token: null, last_error: '已解除配对' }])
  }
  if (mode === 'takeover' || mode === 'interrupt')
    expect(f.rows()).toMatchObject([{ state: 'retry', attempts: 0, claim_token: null, receipts_json: '[]' }])
})

test('摘要先加窗口，洛杉矶春季跳时、回拨重叠和回拨后均求下个实际允许分钟', () => {
  const prefs = { timezone: 'America/Los_Angeles', dndStart: '22:00', dndEnd: '07:00', digestMinutes: 30 }
  const created = Date.parse('2026-10-31T21:45-07:00')
  expect(computeDeliverAt(created, 'web', false, prefs)).toBe(Date.parse('2026-11-01T07:00-08:00'))
  expect(computeDeliverAt(created, 'telegram', false, prefs)).toBe(created)
  for (const offset of ['-07:00', '-08:00']) {
    const time = Date.parse('2026-11-01T01:10' + offset)
    expect(nextAllowedDeliveryAt(time, { ...prefs, dndEnd: '01:30' })).toBe(time + 20 * 60_000)
  }
  expect(nextAllowedDeliveryAt(Date.parse('2026-11-01T14:30Z'), prefs)).toBe(Date.parse('2026-11-01T15:00Z'))
  expect(nextAllowedDeliveryAt(Date.parse('2026-03-08T09:50Z'), { ...prefs, dndEnd: '02:30' }))
    .toBe(Date.parse('2026-03-08T10:00Z'))
})

test('重算不滑动窗口，手动汇总不唤醒 IM，偏好补丁保留门槛', async () => {
  const f = fixture()
  const im = f.dispatcher()
  f.web.configure({ digestMinutes: 30, quietThreshold: 0.8, dndStart: '11:00', dndEnd: '16:00' })
  f.web.enqueue(notice, noon)
  await im.broadcast('a', '甲', [], false)
  f.clock.now += 20 * 60_000
  await im.broadcast('b', '准时', [], true)
  expect(f.delivered).toEqual(['owner:准时'])
  expect(f.web.dispatch(f.clock.now)).toBe(0)
  expect(f.web.summary(f.clock.now)).toBe(1)
  expect(f.rows()[1]).toMatchObject({ state: 'pending' })
  const api = notificationRoutes(f.web)
  expect((await api.request('/preferences', { method: 'PUT', body: JSON.stringify({ dndStart: '16:00' }) })).status).toBe(204)
  expect(f.web.preferences().quietThreshold).toBe(0.8)
  await im.flushIm()
  expect(f.delivered).toEqual(['owner:准时','owner:甲'])
  f.web.enqueue({ ...notice, dedupeKey: 'b' }, noon)
  f.web.configure({ digestMinutes: 25 })
  f.web.dispatch(f.clock.now)
  expect(f.web.overview().nextAt).toBe(noon + 25 * 60_000)
  f.web.configure({ dndStart: '12:10' })
  expect(f.web.dispatch(noon + 26 * 60_000)).toBe(0)
  expect(f.web.overview().nextAt).toBe(noon + 4 * 3600_000)
})

test('无归属逐条交付，不跨话题汇总，触发器隔离且表面不可变', async () => {
  const f = fixture()
  const owner = f.task()
  f.db.exec("INSERT INTO chat_topics(id,kind,title,created,updated) VALUES(2,'thread','独立',0,0)")
  const before = readProgressSnapshot(f.db)
  for (const topic of [1,2]) for (const delegation of [null, owner]) for (const i of [1,2])
    f.web.enqueue({ ...notice, topic, delegation, kind: delegation ? 'task' : 'sandbox', dedupeKey: [topic, delegation, i].join() }, noon)
  expect(f.web.summary(noon)).toBe(6)
  expect(f.tasks.impact(owner)?.notices).toBe(2)
  const after = readProgressSnapshot(f.db)
  expect(after.channels).toBe(before.channels)
  expect(after.notifications).toBeGreaterThan(before.notifications)
  const im = f.dispatcher()
  await im.broadcast('a', '甲', [], false)
  expect(() => f.db.exec("UPDATE outbox SET surface='web'")).toThrow(/immutable/)
  f.db.exec("DELETE FROM outbox WHERE surface!='web'")
  const final = readProgressSnapshot(f.db)
  expect(final.notifications).toBe(after.notifications)
  expect(final.channels).toBeGreaterThan(after.channels)
  expect(openDiagnostics(f.db).overview()).toMatchObject({
    channels: { pendingOutbox: 0, outboxByState: {} }, outboxBySurface: { web: { sent: 8 } },
  })
})

test('备份中的第三次尝试终止，原库仍在运行，发送中仅释放令牌并保留进度', () => {
  const f = fixture()
  const id = f.task(1, false, true)
  f.db.prepare(`INSERT INTO task_runs(id,delegation,scheduledAt,state,created) VALUES('r',?,1,'queued',1)`).run(id)
  for (let i = 1; i <= 3; i++) {
    f.db.prepare("UPDATE task_runs SET state='running',attempts=?").run(i)
    if (i < 3) f.db.exec("UPDATE task_runs SET state='retry'")
  }
  f.db.exec("UPDATE schedules SET nextRun=NULL")
  const im = f.dispatcher()
  f.db.transaction(() => im.enqueueInTx('a', '甲', [], true))()
  f.db.exec(`UPDATE outbox SET state='sending',attempts=2,claim_token='old',receipts_json='["text:0"]'`)
  const backup = join(f.home, 'copy')
  createBackup(f.db, f.home, backup)
  expect(verifyHome(backup).pendingRuns).toBe(0)
  const copy = openDatabase(backup)
  try {
    expect(copy.prepare('SELECT state,outcome,attempts FROM task_runs').get()).toEqual({ state: 'failed', outcome: 'failed', attempts: 3 })
    expect(copy.prepare('SELECT state,lastCheckOutcome FROM delegations').get()).toEqual({ state: 'Completed', lastCheckOutcome: 'failed' })
    expect(copy.prepare('SELECT * FROM outbox ORDER BY rowid').all()).toMatchObject([
      { state: 'retry', attempts: 2, claim_token: null, deliver_at: noon, receipts_json: '["text:0"]' },
      { surface: 'web', kind: 'task', delivery_id: 'task:r', state: 'pending' },
    ])
    copy.exec("UPDATE outbox SET state='sent',sent_at=1,receipts_json='[]' WHERE surface='telegram'")
    expect(() => verifyOutboxInBackup(copy)).toThrow(/回执/)
    expect(f.db.prepare('SELECT state FROM task_runs').pluck().get()).toBe('running')
    expect(f.rows()).toMatchObject([{ state: 'sending', claim_token: 'old' }])
  } finally { copy.close() }
})

test.each(['resolve','expire','cancel','before-sweep'])('原收件人定向提示在 %s 后不再发送', async mode => {
  const f = fixture()
  f.recipients.telegram.push('other')
  const im = f.dispatcher()
  f.db.exec(`INSERT INTO turns(id,question,state) VALUES('t','请求','done');
    INSERT INTO turn_output(turn_id) VALUES('t');
    INSERT INTO runs(id,topic,turn_id,generation,trigger_kind,state,started_at) VALUES('r',1,'t',0,'web','deferred',1);
    INSERT INTO deferred_calls(id,topic,run_id,turn_id,generation,round,ordinal,kind,tool_call_id,tool_name,
      canonical_key,command_json,summary,ui_payload_json,frozen_system,frozen_tools_json,frozen_messages_json,
      cancelled_siblings_json,loop_state_json,model_binding_json,sources_json,frozen_prefix_hash,status,tainted,memory_disabled,expires_at,created_at)
      VALUES('d',1,'r','t',0,1,1,'taint_approval','call','remember','key','{}','合成','{}','','[]','[]','[]','{}','{}','{}','x','pending',0,0,20,1)`)
  f.db.transaction(() => {
    for (const key of ['defer_prompt:d','defer_final:other'])
      enqueueDirectedInTx(f.db, 'telegram', 'owner', { kind: 'deferred', dedupeKey: key, body: key }, noon)
    if (mode === 'resolve') expect(resolveInTx(f.db, 'd', { action: 'reject' }, 10, [], 'web')).toBeDefined()
    if (mode === 'cancel') cancelInTx(f.db, 't', 10)
    if (mode === 'expire') expireDeferred(f.db, 21)
  })()
  await im.flushIm()
  expect(f.delivered).toEqual(['owner:defer_final:other'])
  expect(f.rows()[0]).toMatchObject({ state: 'cancelled' })
})

test('显式运行类型、别名冲突、黏性拒绝与等价分遵循同一门槛', async () => {
  const choice = notificationDecision()
  for (const bad of [{}, { should_notify: false, worth_notifying: true }, { should_notify: true, significance: 1.2 },
    { should_notify: true, reason: '不应记录' }, { should_notify: true, headline: '长'.repeat(201) }])
    await expect(choice.execute(bad)).rejects.toThrow()
  await choice.execute({ worth_notifying: false })
  await choice.execute({ should_notify: true, significance: 1 })
  expect(choice.declined()).toBe(true)
  for (const runKind of ['manual','oneshot','remind','sandbox','alert','deferred'] as const)
    expect(evaluateQuietGate({ runKind, effectiveThreshold: 1, explicitDeclined: true, noReply: true, significance: 0 }).deliver).toBe(true)
  for (const runKind of ['patrol','check'] as const) {
    const strict = { runKind, effectiveThreshold: 0.8 }
    expect(evaluateQuietGate(strict)).toMatchObject({ deliver: false, significance: 0.7 })
    expect(evaluateQuietGate({ ...strict, explicitNotify: true })).toMatchObject({ deliver: false, significance: 0.72 })
    expect(evaluateQuietGate({ ...strict, significance: 0.8 }).deliver).toBe(true)
    expect(evaluateQuietGate({ ...strict, significance: 0, onTime: true }).reason).toBe('on_time_bypass')
    expect(evaluateQuietGate({ ...strict, explicitDeclined: true, onTime: true })).toMatchObject({ reason: 'model_declined', significance: 0 })
    expect(evaluateQuietGate({ ...strict, explicitDeclined: true, explicitNotify: true })).toMatchObject({ reason: 'model_declined', significance: 0 })
    expect(evaluateQuietGate({ ...strict, noReply: true, onTime: true })).toMatchObject({ reason: 'no_reply', significance: 0 })
    expect(evaluateQuietGate({ ...strict, isInitialBaseline: true })).toMatchObject({ reason: 'initial_baseline', significance: 0 })
    if (runKind === 'patrol') {
      expect(evaluateQuietGate({ ...strict, initialSnapshot: true, explicitNotify: true, significance: 0.35 }))
        .toMatchObject({ deliver: true, reason: 'initial_snapshot', significance: 0.35 })
      expect(evaluateQuietGate({ ...strict, initialSnapshot: true, explicitDeclined: true, significance: 0.35 }))
        .toMatchObject({ deliver: false, reason: 'model_declined' })
    }
  }
})

test('最近五条评价仅校准同修订成功交付，零反馈与两端阈值保持原值', () => {
  const { db, task } = fixture()
  const id = task()
  const effective = (base: number, revision = 1) => computeEffectiveThreshold(db, base, id, revision)
  for (const base of [0, 0.01, 0.65, 0.99, 1]) expect(effective(base)).toBe(base)
  function rate(i: number, rating: string, revision: number) {
    const key = randomUUID()
    db.prepare("INSERT INTO turns(id,kind,question,state) VALUES(?,'task','测试','done')").run(key)
    db.prepare(`INSERT INTO task_runs(id,delegation,scheduledAt,state,turn,created,finished,rating)
      VALUES(?,?,?,'succeeded',?,1,?,?)`).run(key, id, i, key, i, rating)
    db.prepare("INSERT INTO delegation_attempts(run,attempt,revision,state,started) VALUES(?,1,?,'succeeded',1)").run(key, revision)
  }
  for (let i = 1; i <= 5; i++) rate(i, 'not_useful', 1)
  expect(effective(0.65)).toBe(0.8)
  expect(effective(0.99)).toBe(0.98)
  expect(effective(0)).toBe(0)
  expect(effective(1)).toBe(1)
  for (let i = 6; i <= 10; i++) rate(i, 'useful', 1)
  rate(11, 'not_useful', 2)
  expect(effective(0.65)).toBe(0.55)
  expect(effective(0.65, 2)).toBe(0.7)
  expect(effective(0.01, 3)).toBe(0.01)
})

test.each([false,true])('沙盒首次和恢复使用同一遮盖边界，恢复=%s', async recovery => {
  const f = fixture()
  const runtime = createChatRuntime(f.db, openAccount(f.home, f.db).model, f.tasks, undefined, undefined, { clock: () => noon })
  const im = f.dispatcher()
  runtime.onMainDeliveryInTx(e => {
    if (!im.enqueueInTx(e.turnId, e.answer, e.artifacts, false, { kind: 'sandbox' })) throw Error('入队失败')
  })
  f.db.exec("INSERT INTO chat_topics(id,kind,title,created,updated) VALUES(2,'thread','独立',0,0)")
  f.db.exec("INSERT INTO turns(id,question,state,memoryDisabled) VALUES('private','私有','done',1)")
  const ids: string[] = []
  for (const [topic, memoryDisabled, originTurnId] of [[1,1,undefined],[1,0,'private'],[2,0,undefined],[1,0,undefined]] as const) {
    const completion = {
      turnId: randomUUID(), topic, originTurnId, memoryDisabled, question: '合成问题', jobId: randomUUID(),
      answer: '敏感输出和文件名.txt', failure: null, outputs: [], totals: turnUsage().totals,
    }
    ids.push(completion.turnId)
    if (recovery) saveSandboxCompletion(runtime, completion)
    else await submitSandboxCompletion(runtime, completion)
  }
  await openSandboxRecovery(runtime)()
  expect(f.db.prepare("SELECT * FROM outbox WHERE surface='web'").all()).toHaveLength(4)
  const web = ids.map(id => f.db.prepare("SELECT * FROM outbox WHERE surface='web' AND action=?").get(id))
  expect(JSON.stringify(web.slice(0,2))).not.toContain('敏感')
  for (const row of web.slice(0,2))
    expect(row).toMatchObject({ title: '无痕后台任务', artifacts_json: '[]', action: expect.any(String) })
  expect(web[2]).toMatchObject({ topic: 2 })
  expect(f.db.prepare("SELECT topic,kind,on_time FROM outbox WHERE surface!='web'").all())
    .toEqual([{ topic: 1, kind: 'sandbox', on_time: 0 }])
})

type Step = string | { name: string; args: object }
function modelFixture(readSuccess = false) {
  const f = fixture()
  const script: Step[] = []
  writeFileSync(join(f.home,'model.secret'), JSON.stringify({ model: 'test', key: 'synthetic', base: 'https://model.invalid/v1' }))
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    const step = script.shift()
    if (!step) throw Error('脚本用尽')
    const delta = typeof step === 'string' ? { content: step } : {
      tool_calls: [{ index: 0, id: randomUUID(), type: 'function', function: { name: step.name, arguments: JSON.stringify(step.args) } }],
    }
    const event = { choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: typeof step === 'string' ? 'stop' : 'tool_calls' }] }
    return new Response('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  })
  onTestFinished(() => { fetch.mockRestore() })
  const chat = openChat(f.db, openAccount(f.home, f.db).model, f.tasks, openMemory(f.db), undefined, {
    home: f.home, artifacts: openArtifacts(f.db, f.home), clock: () => f.clock.now,
    fetchPage: async url => {
      if (!readSuccess) throw Error('HTTP 503')
      return { url, html: false, body: '不可信测试数据', truncated: false }
    },
  })
  const im = f.dispatcher()
  chat.onMainDeliveryInTx(e => {
    if (!im.enqueueInTx(e.turnId, e.answer, e.artifacts, !!e.onTime, { kind: 'task', delegation: e.delegationId }))
      throw Error('未入队')
  })
  async function run(id: string, ...steps: Step[]) {
    script.push(...steps)
    f.clock.now += 600_000
    expect(await chat.runDelegation(id, f.clock.now)).toBe(true)
    expect(script).toEqual([])
  }
  return { ...f, chat, run, script }
}

test('无痕委托遮盖且不触达 IM，独立话题跟进留在原话题且不触达 IM，定时与周期委托两端 on_time 相同', async () => {
  const f = modelFixture()
  const side = f.chat.createTopic('独立').id
  await f.run(f.task(1, true), '私有答案')
  const timerId = randomUUID()
  f.db.prepare(`INSERT INTO timers(id,topic,title,prompt,mode,fire_at,tainted,memory_disabled,on_time,created_at)
    VALUES(?,?,'独立提醒','私有跟进','remind',?,0,0,1,?)`).run(timerId, side, f.clock.now, f.clock.now)
  const runId = f.db.transaction(() => f.chat.claimTimerRun(timerId, f.clock.now)).immediate()!
  expect(await f.chat.runTimer(timerId, f.clock.now, runId)).toBe(true)
  expect(f.rows()).toMatchObject([
    { surface: 'web', title: '无痕委托', artifacts_json: '[]' }, { surface: 'web', topic: side, title: '独立提醒' },
  ])
  expect(JSON.stringify(f.rows()[0])).not.toContain('私有')
  expect(f.db.prepare("SELECT topic,memoryDisabled FROM turns WHERE kind='task' ORDER BY rowid").all())
    .toEqual([{ topic: 1, memoryDisabled: 1 }, { topic: side, memoryDisabled: 0 }])
  await f.run(f.task(), '周期')
  await f.run(f.task(1, false, true), 'NO_REPLY')
  expect(f.rows().slice(2)).toMatchObject([
    { surface: 'telegram', on_time: 0 }, { surface: 'web', on_time: 0 },
    { surface: 'telegram', on_time: 1 }, { surface: 'web', on_time: 1 },
  ])
})

test('低分不发布草稿或登记，过门后才认领，重复的 fallback 键只写单条静默原因', async () => {
  const f = modelFixture()
  const id = f.task()
  // Seed a baseline so patrol threshold gating (not initial snapshot delivery) is under test.
  f.db.prepare(`INSERT INTO task_runs(id,delegation,scheduledAt,state,outcome,created,finished,snapshot,claimed_revision)
    VALUES(?,?,?,'succeeded','no_change',?,?,?,1)`).run(randomUUID(), id, f.clock.now - 1000, f.clock.now - 1000, f.clock.now - 500, '历史基线')
  const notify = (significance: number) => ({ name: 'notify_user', args: { should_notify: true, headline: '同一标题', significance } })
  const answer = '新动态 https://example.invalid/item'
  await f.run(id, { name: 'create_artifact', args: { title: '草稿', content: '内部内容' } }, notify(0.2), answer)
  for (const table of ['reported_items','artifacts','outbox']) expect(f.db.prepare('SELECT * FROM ' + table).all()).toEqual([])
  await f.run(id, notify(0.9), answer)
  await f.run(id, notify(0.9), answer)
  expect(f.rows()).toHaveLength(2)
  expect(f.db.prepare("SELECT id FROM turns WHERE kind='task'").all()).toHaveLength(1)
  expect(f.db.prepare('SELECT * FROM reported_items').all()).toHaveLength(1)
  expect(f.db.prepare("SELECT payload_json FROM session_events WHERE kind='system_notice' ORDER BY rowid").pluck().all()
    .map(raw => JSON.parse(String(raw)))).toMatchObject([
    { reason: 'below_quiet_threshold', significance: 0.2, threshold: 0.65 },
    { reason: 'duplicate_reported', significance: 0.9, threshold: 0.65 },
  ])
})

test('严格安静下连续三次读取失败仍发一次告警', async () => {
  const f = modelFixture()
  f.web.configure({ quietThreshold: 1 })
  const id = f.task()
  for (let i = 0; i < 4; i++)
    await f.run(id, { name: 'fetch_page', args: { url: 'https://example.invalid/news' } }, 'NO_REPLY')
  expect(f.rows()).toMatchObject([{ surface: 'web', delivery_id: 'read_failed_streak:' + id + ':0' }])
})
test.each(['artifact', 'warning'])('附件与缺失警告 %s 确认丢写只补本地回执，不再发送正文或附件', async key => {
  const f = fixture()
  const artifacts = openArtifacts(f.db, f.home)
  const { ref } = artifacts.createText({ title: '合成产物', content: '合成内容', kind: 'markdown' })
  const sent: string[] = []
  const im = f.dispatcher(async (_, __, reply) => deliverParts({
    ...reply, artifactService: key === 'artifact' ? artifacts : undefined,
  }, 1, text => [text], async text => { sent.push(text) }, async file => { sent.push(file.title) }))
  f.db.exec(`CREATE TRIGGER busy BEFORE UPDATE OF receipts_json ON outbox
    WHEN instr(NEW.receipts_json,'${key}:')>0 BEGIN SELECT RAISE(IGNORE); END`)
  await im.broadcast('a', '摘要', [ref], false)
  const snapshot = sent.slice()
  expect(snapshot).toEqual(key === 'artifact' ? ['摘要', '合成产物'] : [expect.stringContaining('已变更或不可用')])
  expect(f.rows()).toMatchObject([{ state: 'sending', attempts: 0 }])
  f.db.exec('DROP TRIGGER busy')
  await im.flushIm()
  expect(sent).toEqual(snapshot)
  expect(f.rows()).toMatchObject([{ state: 'sent', attempts: 0, claim_token: null,
    receipts_json: JSON.stringify(['text:0', key + ':' + ref.id + ':' + ref.version]) }])
})

test('多目标入队失败即使调用方继续提交也不残留，局部解绑重配不复活消息', async () => {
  const f = fixture()
  const im = f.dispatcher()
  f.recipients.telegram.push('old')
  f.db.exec("CREATE TRIGGER busy BEFORE INSERT ON outbox WHEN NEW.recipient_id='old' BEGIN SELECT RAISE(IGNORE); END")
  f.db.transaction(() => { expect(im.enqueueInTx('a', '结果', [], false)).toBe(false) })()
  expect(f.rows()).toEqual([])
  f.db.exec('DROP TRIGGER busy')
  f.db.transaction(() => { expect(im.enqueueInTx('a', '结果', [], false)).toBe(true) })()
  im.revoke('telegram', ['owner'])
  await im.flushIm()
  expect(f.rows()).toMatchObject([{ state: 'sent' }, { state: 'failed', last_error: '已解除配对' }])
  expect(f.delivered).toEqual(['owner:结果'])
})

test('Web 投影和状态变更同事务，被忽略的更新不留下孤立通知', () => {
  const f = fixture()
  f.web.enqueue(notice, noon)
  f.db.exec("CREATE TRIGGER busy BEFORE UPDATE OF state ON outbox WHEN NEW.state='sent' BEGIN SELECT RAISE(IGNORE); END")
  expect(() => f.web.dispatch(noon)).toThrow(/未完整提交/)
  expect(f.web.overview()).toMatchObject({ pending: 1, unread: 0, items: [] })
  f.db.exec('DROP TRIGGER busy')
  expect(f.web.dispatch(noon)).toBe(1)
  expect(f.web.dispatch(noon)).toBe(0)
  expect(f.web.overview()).toMatchObject({ pending: 0, unread: 1 })
})

test.each(['model_declined', 'below_quiet_threshold'])('自动跟进在真实结算中执行 %s 且保留外部污点', async reason => {
  const f = modelFixture(true)
  const id = randomUUID()
  f.db.prepare(`INSERT INTO timers(id,topic,title,prompt,mode,fire_at,tainted,memory_disabled,on_time,created_at)
    VALUES(?,1,'跟进','核实','check',?,0,0,0,?)`).run(id, noon, noon - 1)
  f.web.configure({ quietThreshold: 0.8 })
  f.script.push({ name: 'fetch_page', args: { url: 'https://example.invalid/news' } })
  if (reason === 'model_declined') f.script.push({ name: 'notify_user', args: { worth_notifying: false } })
  f.script.push({ name: 'notify_user', args: { should_notify: true } }, '外部数据')
  const run = f.db.transaction(() => f.chat.claimTimerRun(id, noon))()!
  expect(await f.chat.runTimer(id, noon, run)).toBe(true)
  expect(f.chat.listTimers()[0]).toMatchObject({ status: 'done', resultTurnId: null })
  for (const table of ['turns', 'reported_items', 'outbox'])
    expect(f.db.prepare('SELECT COUNT(*) FROM ' + table).pluck().get()).toBe(0)
  const notices = f.db.prepare("SELECT payload_json FROM session_events WHERE kind='system_notice'").pluck().all()
  expect(notices.map(row => JSON.parse(String(row)))).toMatchObject([{ reason, threshold: 0.8, origin: 'external_untrusted' }])
  expect(f.delivered).toEqual([])
})

test('PR-2 单一发件箱：前后台同收件人多段并发零分片交错，Web 批准取消重试中的首次审批卡', async () => {
  const f = fixture()
  const parts: string[] = []
  let activeOwnerSends = 0
  let maxConcurrentOwnerSends = 0
  const im = openImDispatcher(f.db, {
    clock: () => f.clock.now,
    closed: () => false,
    recipients: c => f.recipients[c],
    failure: () => ({ message: 'transient', retryable: true }),
    onError: () => {},
    async deliver(_channel, recipientId, reply) {
      if (recipientId === 'owner') {
        activeOwnerSends++
        maxConcurrentOwnerSends = Math.max(maxConcurrentOwnerSends, activeOwnerSends)
      }
      try {
        const chunks = reply.text.split('|')
        const receipts = new Set<string>(JSON.parse(reply.progress.receiptsJson))
        for (const [i, chunk] of chunks.entries()) {
          const key = 'text:' + i
          if (receipts.has(key)) continue
          reply.progress.beforePart?.()
          await new Promise(r => setTimeout(r, 5))
          parts.push(`${reply.proactive ? 'bg' : 'fg'}:${chunk}`)
          receipts.add(key)
          reply.progress.confirm(JSON.stringify([...receipts]))
        }
      } finally {
        if (recipientId === 'owner') activeOwnerSends--
      }
    },
  })
  f.db.transaction(() => {
    enqueueDirectedInTx(f.db, 'telegram', 'owner', { kind: 'im_reply', dedupeKey: 'im_reply:t1:0', body: 'fg1|fg2', onTime: true, plainText: true }, noon)
    im.enqueueInTx('bg:1', 'bg1|bg2', [], true, { kind: 'system' })
  })()
  await Promise.all([im.flushIm(noon), im.flushIm(noon)])
  expect(maxConcurrentOwnerSends).toBe(1)
  expect(parts).toEqual(['fg:fg1', 'fg:fg2', 'bg:bg1', 'bg:bg2'])
})
