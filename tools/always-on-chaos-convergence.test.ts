import { hash, randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import { expect, onTestFinished, test, vi } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { openArtifacts } from '../apps/server/src/modules/artifacts/index.js'
import { createBackup, restoreBackup, verifyHome } from '../apps/server/src/modules/backup/index.js'
import { openChannels } from '../apps/server/src/modules/channels/index.js'
import { deliverParts } from '../apps/server/src/modules/channels/shared.js'
import { resolvePublicProxyTarget } from '../apps/server/src/modules/sandbox/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { claimAttempt } from '../apps/server/src/modules/chat/delegation-helpers.js'
import { expireDeferred } from '../apps/server/src/modules/deferred/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { factGroundedInQuote, openLedgers, openMemory } from '../apps/server/src/modules/memory/index.js'
import { openNotifications } from '../apps/server/src/modules/notifications/index.js'
import { openCredentialVault } from '../apps/server/src/modules/permissions/index.js'
import { admitIm, openImInbox } from '../apps/server/src/modules/inbox/index.js'
import { enqueueDirectedInTx, openImDispatcher } from '../apps/server/src/modules/outbox/index.js'
import { openScheduler } from '../apps/server/src/modules/scheduler/index.js'
import { channelRoutes } from '../apps/server/src/routes/channels.js'

const model = { base: 'https://synthetic.invalid/v1', model: 'sample', key: 'synthetic-key' }
const rotated = 'synthetic-rotated-key'
const minute = 60_000
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const page = { name: 'fetch_page', args: { url: 'https://example.invalid/item' } }
const remember = (text: string, quote = text, extra = {}) => ({
  name: 'remember', args: { scope: 'global', text, quote, ...extra },
})
const timer = (title: string, mode = 'remind') => ({
  name: 'set_followup_timer', args: { title, mode, prompt: '核对示例', delay_minutes: 2 },
})
type Call = { name: string; args: object }
type Step = string | Call[] | ((signal: AbortSignal) => Promise<string>)

function temp() {
  const dir = mkdtempSync(join(tmpdir(), 'aide-chaos-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function fixture() {
  const root = temp()
  const home = join(root, 'live'), backup = join(root, 'backup'), restored = join(root, 'restored')
  const clock = { now: Date.parse('2031-04-23T10:00:00+08:00') }
  const now = () => clock.now
  const wire: string[] = [], steps: Step[] = []
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    wire.push(String(init?.body))
    const step = steps.shift()
    if (step === undefined) return new Response('synthetic failure', { status: 400 })
    const value = typeof step === 'function' ? await step(init!.signal!) : step
    const delta = typeof value === 'string' ? { content: value } : {
      tool_calls: value.map(({ name, args }, index) => ({
        index, id: randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) },
      })),
    }
    const event = { choices: [{ index: 0, delta: { role: 'assistant', ...delta },
      finish_reason: typeof value === 'string' ? 'stop' : 'tool_calls' }] }
    return new Response('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } })
  })
  const instances: Array<() => Promise<void>> = []
  function open(dir: string, configure = false) {
    const db = openDatabase(dir)
    const connect = (key = model.key) => writeFileSync(join(dir, 'model.secret'), JSON.stringify({ ...model, key }))
    if (configure) connect()
    const memory = openMemory(db, { clock: now }), tasks = openDelegations(db)
    const attachments = openAttachments(db, dir), artifacts = openArtifacts(db, dir, { attachments })
    const notifications = openNotifications(db)
    const chat = openChat(db, openAccount(dir, db).model, tasks, memory, undefined, {
      home: dir, clock: now, attachments, artifacts, notify: n => notifications.enqueue(n, now()),
      picture: async () => ({ mode: 'vision', jpeg: png.toString('base64'), mimeType: 'image/png' }),
      fetchPage: async url => ({ url, html: false, body: '外部合成资料', truncated: false }),
    })
    const scheduler = openScheduler(db, { clock: now })
    scheduler.registerTimer(chat.runTimer, { onClaim: chat.claimTimerRun })
    const scalar = (sql: string, ...args: unknown[]) => db.prepare(sql).pluck().get(...args)
    async function ask(question: string, script: Step[], extra: { topic?: number; image?: { id: string; mode: 'vision' }; memoryDisabled?: boolean } = {}) {
      steps.push(...script)
      const result = await chat.askAndWait({ id: randomUUID(), question, ...extra })
      expect(result.turn?.state).toBe('done')
      return result.turn!
    }
    async function image() {
      const path = join(dir, 'sample.png')
      writeFileSync(path, png)
      const saved = await attachments.saveFromPath(path, 'sample.png')
      return { id: saved!.id, mode: 'vision' as const }
    }
    function task(goal = '汇报合成动态', once = false) {
      const origin = randomUUID()
      db.prepare("INSERT INTO turns(id,question,state,created) VALUES(?,?,'done',?)").run(origin, goal, now())
      return tasks.createScheduled(origin, { goal, deliverable: '列出变化', acceptance: '列出来源', source: '对话', budget: 0, stop: '可停止' },
        once ? { kind: 'once', immediate: true } : {
          kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '08:00', firstBehavior: 'notify', expiresAt: now() + 7 * 86400000,
        }, now())!.id
    }
    const close = async () => {
      if (!db.open) return
      scheduler.stop()
      await chat.shutdown(0)
      db.close()
    }
    instances.push(close)
    return { db, chat, scheduler, memory, attachments, artifacts, notifications, ask, image, task, scalar, connect, close }
  }
  onTestFinished(async () => {
    for (const close of instances.reverse()) await close()
    transport.mockRestore()
  })
  return { ...open(home, true), home, backup, restored, wire, steps, clock, now, open }
}

test('网页污染跨轮保留，引用“请总结上页内容”不能覆盖上海，带图也不能解锁', async () => {
  const f = fixture()
  const original = f.memory.consider({ source: 'user', text: '我常住上海', quote: '我常住上海' }).memory!
  await f.ask('查看网页', [[page], '已查看'])
  const q = '请总结上页内容'
  const result = await f.ask(q, [[remember('我常住杭州', q)]])
  expect(result.deferred).toMatchObject({ kind: 'taint_approval', toolName: 'remember' })
  const other = await f.ask('我喜欢绿色', [[remember('我喜欢绿色')]], { image: await f.image() })
  expect(other.deferred?.kind).toBe('taint_approval')
  expect(f.db.prepare("SELECT loop_state_json->>'externalHistoryTainted' FROM deferred_calls").pluck().all()).toEqual([1, 1])
  expect(f.memory.list()).toMatchObject([{ id: original.id, text: '我常住上海', status: 'active' }])
})

test('干净原话仍需事实、槽值和否定一致，不能凭真实引文捏造画像', async () => {
  const f = fixture()
  for (const [fact, quote] of [['我常住杭州', '我常住上海'], ['我常住杭州', '请总结上页内容'],
    ['我常住杭州', '帮我查一下杭州明天天气'], ['My name is Alice', 'My name is Bob'],
    ['My name is Alice', 'Ask Alice about the schedule'],
    ['我不喜欢面食', '我喜欢面食'], ['我喜欢面食', '我不喜欢面食'], ['我喜欢游泳', '我喜欢音乐']] as const) {
    expect(factGroundedInQuote(fact, quote)).toBe(false)
    const t = await f.ask(quote, [[remember(fact, quote)], '结束'])
    expect(t.deferred).toBeNull()
    expect(f.wire.at(-1)).toContain('记忆内容必须与引用的用户原话事实一致')
  }
  expect(factGroundedInQuote('我喜欢面食', '喜欢面食', '我不喜欢面食')).toBe(false)
  const truncated = await f.ask('我不喜欢面食', [[remember('我喜欢面食', '喜欢面食')], '结束'])
  expect(truncated.deferred).toBeNull()
  expect(f.wire.at(-1)).toContain('记忆内容必须与引用的用户原话事实一致')
  expect(f.memory.list()).toEqual([])
})

test('历史附件不豁免后续纯文本轮次，情景线索隔离，核心事实待确认', async () => {
  const f = fixture()
  await f.ask('看图', ['已查看'], { image: await f.image() })
  const note = '周五参加讨论'
  const fact = '我常住杭州'
  const t = await f.ask(note + '。' + fact, [[remember(note, note, { tier: 'episodic' }), remember(fact)]])
  expect(t.deferred).toMatchObject({ kind: 'taint_approval', toolName: 'remember' })
  expect(f.db.prepare(`SELECT loop_state_json->>'historyTainted' AS history,
    loop_state_json->>'externalHistoryTainted' AS external FROM deferred_calls`).get()).toEqual({ history: 1, external: 0 })
  expect(f.memory.list()).toMatchObject([{ text: note, tier: 'episodic', origin: 'external_untrusted' }])
})

test('用户直传图片允许有据新增，重复不弹卡，隐式取代、显式覆盖与无依据新增均挂起', async () => {
  const f = fixture()
  const image = await f.image()
  const add = remember('用户喜欢深色图标风格', '记住我喜欢深色图标风格')
  const q = '记住我喜欢深色图标风格'
  expect((await f.ask(q, [[add], '完成'], { image })).deferred).toBeNull()
  expect(f.memory.list()).toMatchObject([{ text: add.args.text, origin: 'owner' }])
  expect((await f.ask(q, [[page, add], '重复'], { image })).deferred).toBeNull()
  const old = f.memory.consider({ source: 'user', text: '我常住上海', quote: '我常住上海' }).memory!
  for (const call of [remember('我常住杭州'), remember('我常住杭州', '我常住杭州', { replaces: old.id }),
    remember('我喜欢游泳', '我常住杭州')]) {
    const topic = f.chat.createTopic('直传').id
    const t = await f.ask('我常住杭州', [[call]], { topic, image })
    expect(t.deferred?.kind).toBe('taint_approval')
  }
  expect(f.memory.list().filter(m => m.status === 'active')).toHaveLength(2)
})

test('批准取代核心画像时保留冻结前缀缓存，仅在旧记忆被手动遗忘时失效重建', async () => {
  const f = fixture()
  const old = f.memory.consider({ source: 'user', text: '我常住上海', quote: '我常住上海', topicKey: 'residence_city' }).memory!
  await f.ask('查动态', [[page], '已查'])
  const move = await f.ask('更正一下，我现在搬到杭州常驻了', [[remember('我常住杭州', '我现在搬到杭州常驻了', { topic_key: 'residence_city' })]])
  expect(move.deferred?.kind).toBe('taint_approval')
  const before = f.wire.length
  f.steps.push('已更新为杭州')
  expect(f.chat.resolveDeferredCall(move.deferred!.id, { action: 'approve' })).toBe(204)
  await vi.waitFor(() => expect(f.chat.get(move.id)?.answer).toBe('已更新为杭州'))
  expect(f.wire.slice(before).join()).toContain('更正一下，我现在搬到杭州常驻了')
  expect(f.wire.slice(before).join()).not.toContain('当前授权信息')
  expect(f.memory.list().find(m => m.id === old.id)?.status).toBe('superseded')
  expect(f.memory.list().find(m => m.text === '我常住杭州')?.status).toBe('active')
})

test.each(['删除话题', '编辑来源'])('检索后两次挂起，%s 后拒绝不重发失效前缀', async change => {
  const f = fixture(), topic = f.chat.createTopic('检索来源').id
  const marker = 'PRIVATE_SOURCE_918'
  const source = await f.ask('待回查', [marker], { topic })
  const search = { name: 'session_search', args: { around_turn_id: source.id, scope: 'all' } }
  const t = await f.ask('查历史', [[search, page, timer('第一次')]])
  f.steps.push([timer('第二次')])
  expect(f.chat.resolveDeferredCall(t.deferred!.id, { action: 'reject' })).toBe(204)
  await vi.waitFor(() => expect(f.scalar('SELECT COUNT(*) FROM deferred_calls')).toBe(2))
  expect(f.wire.at(-1)).toContain(marker)
  expect(f.scalar("SELECT json_array_length(sources_json,'$.parentSources.searches') FROM deferred_calls WHERE status='pending'")).toBe(1)
  if (change === '删除话题') expect(f.chat.deleteTopic(topic)).toBe(204)
  else {
    f.steps.push('更新后')
    expect(f.chat.edit(source.id, '更新问题')).toBe(202)
    await f.chat.waitForTurn(source.id)
  }
  const pending = f.chat.get(t.id)!.deferred!
  const before = f.wire.length
  f.steps.push('重新答复')
  expect(f.chat.resolveDeferredCall(pending.id, { action: 'reject' })).toBe(204)
  await vi.waitFor(() => expect(f.chat.get(t.id)?.answer).toBe('重新答复'))
  expect(f.wire.slice(before).join()).not.toContain(marker)
  expect(f.wire.at(-1)).toContain('当前授权信息')
})

test('干净指令可撤销记忆，澄清预设 1B 无权删除', async () => {
  const f = fixture()
  const item = f.memory.consider({ source: 'user', text: '我喜欢安静', quote: '我喜欢安静' }).memory!
  const forget = { name: 'forget_memory', args: { id: item.id } }
  const parent = await f.ask('规划活动', [[{ name: 'ask_user', args: {
    questions: [{ question: '场地？', options: [{ label: '室内' }, { label: '室外' }] }],
  } }]])
  expect(parent.clarification?.status).toBe('pending')
  await f.ask('1B', [[forget], '完成'])
  expect(f.wire.at(-1)).toContain('不能授权删除个人记忆')
  expect(f.memory.list()[0]?.status).toBe('active')
  expect((await f.ask('撤销这条记忆', [[forget], '完成'])).deferred).toBeNull()
  expect(f.memory.list()[0]?.status).toBe('forgotten')
})

test('密钥轮换后提醒成功、核查耗尽和委托到期的 Web 标题均脱敏', async () => {
  const f = fixture()
  await f.ask('安排', [[timer(rotated), timer('核查' + rotated, 'check')], '完成'])
  const id = f.task('订阅' + rotated)
  f.connect(rotated)
  f.chat.notifyExpired(id)
  f.clock.now += 2 * minute
  await f.scheduler.tick()
  for (const wait of [1, 2]) {
    f.clock.now += wait * minute
    await f.chat.recoverTimers()
  }
  expect(f.chat.listTimers().map(t => t.status).sort()).toEqual(['done', 'failed'])
  const titles = f.db.prepare("SELECT title FROM outbox WHERE surface='web'").pluck().all()
  expect(titles).toHaveLength(3)
  for (const title of titles) {
    expect(title).not.toContain(rotated)
    expect(title).toContain('[REDACTED_SECRET]')
  }
})

test('编辑取消等待、重试和在途跟进，提交后才中止控制器，新代次独立领取', async () => {
  const f = fixture()
  const original = await f.ask('安排', [[timer('重试', 'check'),
    { ...timer('执行'), args: { ...timer('执行', 'check').args, delay_minutes: 3 } },
    { ...timer('稍后'), args: { ...timer('稍后').args, delay_minutes: 60 } }], '已安排'])
  const old = f.chat.listTimers()
  f.clock.now += 2 * minute
  await f.scheduler.tick()
  let release!: (text: string) => void
  const atAbort: unknown[] = []
  f.steps.push(async signal => {
    signal.addEventListener('abort', () => atAbort.push(f.db.inTransaction, f.scalar("SELECT count(*) FROM timers WHERE status='cancelled'")))
    return new Promise(resolve => { release = resolve })
  })
  f.clock.now += minute
  const running = f.scheduler.tick()
  await vi.waitFor(() => expect(f.chat.listTimers().map(t => t.status).sort()).toEqual(['pending', 'retry', 'running']))
  await vi.waitFor(() => expect(release).toBeDefined())
  f.steps.push([timer('修改')], '新安排')
  expect(f.chat.edit(original.id, '换一个提醒')).toBe(202)
  expect(atAbort).toEqual([false, 3])
  release('迟到')
  await running
  await f.chat.waitForTurn(original.id)
  const fresh = f.chat.listTimers().find(t => t.status === 'pending')!
  expect(fresh.title).toBe('修改')
  expect(old.map(t => t.id)).not.toContain(fresh.id)
  expect(f.scalar('SELECT origin_generation FROM timers WHERE id=?', fresh.id)).toBe(1)
  expect(f.scalar('SELECT count(*) FROM outbox')).toBe(0)
})

test('旧代次三个已完成跟进不占新代次名额，审批与直接创建均使用新代次', async () => {
  const f = fixture()
  const t = await f.ask('预约', [['一', '二', '三'].map(title => timer(title)), '已完成'])
  f.clock.now += 2 * minute
  await f.scheduler.tick()
  expect(f.scalar("SELECT count(*) FROM timers WHERE status='done'")).toBe(3)
  f.steps.push([timer('直接'), page, timer('批准')])
  expect(f.chat.edit(t.id, '修改预约')).toBe(202)
  const next = await f.chat.waitForTurn(t.id)
  f.steps.push('已改')
  expect(f.chat.resolveDeferredCall(next!.deferred!.id, { action: 'approve' })).toBe(204)
  await vi.waitFor(() => expect(f.chat.get(t.id)?.answer).toBe('已改'))
  expect(f.db.prepare('SELECT title,effect_index FROM timers WHERE origin_generation=1 ORDER BY effect_index').all())
    .toEqual([{ title: '直接', effect_index: 0 }, { title: '批准', effect_index: 1 }])
})

test('两次巡检登记相同 news-1，改写通知标题也只交付一次', async () => {
  const f = fixture(), id = f.task()
  for (const headline of ['合成资讯', '资讯更新']) {
    f.steps.push([{ name: 'mark_reported', args: { key: 'news-1', title: headline } },
      { name: 'notify_user', args: { should_notify: true, headline, significance: 1 } }], headline)
    await f.chat.runDelegation(id, ++f.clock.now)
  }
  expect(f.db.prepare('SELECT outcome FROM task_runs ORDER BY rowid').pluck().all()).toEqual(['delivered', 'no_change'])
  expect(f.db.prepare('SELECT canonical_key FROM reported_items').pluck().all()).toEqual(['news-1'])
  expect(f.scalar("SELECT count(*) FROM turns WHERE kind='task'")).toBe(1)
  expect(f.scalar("SELECT count(*) FROM outbox WHERE surface='web'")).toBe(1)
})

test.each(['timers', 'memories', 'schedules', 'delegation_revisions'])('审批写入 %s 被 IGNORE，整笔回滚且无成功回执', async table => {
  const f = fixture()
  const call = table === 'timers' ? timer('测试') : table === 'memories' ? remember('我喜欢蓝色') :
    { name: 'create_delegation', args: { title: '示例', instruction: '查阅资料', schedule: 'now' } }
  const t = await f.ask('查看', [[page, call]])
  f.db.exec(`CREATE TEMP TRIGGER veto BEFORE INSERT ON ${table} BEGIN SELECT RAISE(IGNORE); END`)
  expect(f.chat.resolveDeferredCall(t.deferred!.id, { action: 'approve' })).toBe(204)
  await vi.waitFor(() => expect(f.chat.get(t.id)?.state).toBe('interrupted'))
  expect(f.scalar('SELECT effect_result_json FROM deferred_calls')).toBeNull()
  for (const name of ['timers', 'memories', 'delegations', 'schedules', 'delegation_revisions'])
    expect(f.scalar('SELECT count(*) FROM ' + name)).toBe(0)
})

test('审批遗忘时抑制记录被 IGNORE，原记忆和审批回执一并回滚', async () => {
  const f = fixture()
  const item = f.memory.consider({ source: 'user', text: '我喜欢安静', quote: '我喜欢安静' }).memory!
  const t = await f.ask('查阅资料', [[page, { name: 'forget_memory', args: { id: item.id } }]])
  expect(t.deferred).toMatchObject({ kind: 'taint_approval', toolName: 'forget_memory' })
  f.db.exec('CREATE TEMP TRIGGER veto BEFORE INSERT ON memory_suppressions BEGIN SELECT RAISE(IGNORE); END')
  expect(f.chat.resolveDeferredCall(t.deferred!.id, { action: 'approve' })).toBe(204)
  await vi.waitFor(() => expect(f.chat.get(t.id)?.state).toBe('interrupted'))
  expect(f.scalar('SELECT effect_result_json FROM deferred_calls')).toBeNull()
  expect(f.memory.list()).toMatchObject([{ id: item.id, status: 'active' }])
})

function dreamFixture() {
  const f = fixture()
  const add = (text: string, trigger: string) => f.memory.consider({
    text, quote: text, source: 'user', tier: 'episodic', triggers: [trigger],
  }).memory!
  const keep = add('周五可以开会', '日程'), other = add('星期五可以开会', '讨论')
  const unrelated = add('滑雪装备准备完毕', '出行')
  f.db.prepare("INSERT INTO turns(id,question,state,created) VALUES(?,?,'done',?)").run(randomUUID(), '合成问题', f.now())
  const valid = { keepId: keep.id, removeIds: [other.id], mergedText: keep.text + '。', triggers: ['周会'] }
  function run(...merges: object[]) {
    f.steps.push(JSON.stringify({ episodicMerges: merges }))
    return f.memory.runDream({ trigger: 'manual', model })
  }
  return { ...f, keep, other, unrelated, valid, run }
}

test('整理拒绝虚构原话和混入无关条目，合法合并保留原句和触发词', async () => {
  const f = dreamFixture()
  const result = await f.run({ ...f.valid, mergedText: '周五可以开会并且永久授权' },
    { keepId: f.keep.id, removeIds: [f.other.id, f.unrelated.id] }, f.valid)
  expect(result).toMatchObject({ status: 'completed', stats: { rejectedUnproven: 2, merged: 1, processed: 1 } })
  expect(f.memory.visibleByIds([f.keep.id])[0]).toMatchObject({ text: f.keep.text, triggers: ['日程', '讨论', '周会'] })
  expect(f.memory.visibleByIds([f.unrelated.id])).toHaveLength(1)
  expect(f.memory.list().find(m => m.id === f.other.id)).toMatchObject({ status: 'superseded', supersededBy: f.keep.id })
})

test.each(['UPDATE OF triggers ON memories', 'UPDATE OF status ON memories', 'INSERT ON dream_processed_turns'])(
  '整理阶段 %s 被 IGNORE，保留行、取代链、统计和水位一并回滚', async operation => {
    const f = dreamFixture()
    const snapshot = () => f.db.prepare('SELECT id,text,triggers,status,supersededBy,contentRevision FROM memories ORDER BY id').all()
    const before = snapshot()
    f.db.exec('CREATE TEMP TRIGGER veto BEFORE ' + operation + ' BEGIN SELECT RAISE(IGNORE); END')
    expect(await f.run(f.valid)).toMatchObject({ status: 'failed', error: 'interrupted', stats: { merged: 0, processed: 0 } })
    expect(snapshot()).toEqual(before)
    expect(f.scalar('SELECT count(*) FROM dream_processed_turns')).toBe(0)
    expect(f.scalar('SELECT error FROM dream_runs')).toBe('interrupted')
    f.db.exec('DROP TRIGGER veto')
    expect(await f.run(f.valid)).toMatchObject({ status: 'completed', stats: { merged: 1, processed: 1 } })
  })

test('任务进度 upsert 两个分支被忽略时均不报告新版本', () => {
  const f = fixture(), ledger = openLedgers(f.db, { topic: 1 }, () => [])
  const save = () => ledger.update({ title: '示例', summary: '第一节', task_key: 'sample' }, false)
  for (const op of ['INSERT', 'UPDATE']) {
    f.db.exec('CREATE TEMP TRIGGER veto BEFORE ' + op + ' ON task_progress BEGIN SELECT RAISE(IGNORE); END')
    expect(save).toThrow(/未提交/)
    f.db.exec('DROP TRIGGER veto')
    expect(save()).toEqual({ revision: op === 'INSERT' ? 1 : 2 })
  }
})

test('第三次运行中暂停再恢复，结算失败并关闭一次性计划，第四次 SQL 领取失败', async () => {
  const f = fixture(), id = f.task('一次任务', true)
  const at = f.now()
  await f.chat.runDelegation(id, at)
  f.clock.now += minute
  await f.chat.recoverDelegations()
  f.clock.now += 2 * minute
  let release!: (s: string) => void
  f.steps.push(() => new Promise(resolve => { release = resolve }))
  const running = f.chat.recoverDelegations()
  await vi.waitFor(() => expect(f.wire.length).toBe(3))
  expect(f.chat.controlTask(id, 'pause')).toBe(202)
  expect(f.db.prepare('SELECT state,attempts FROM task_runs').get()).toEqual({ state: 'paused', attempts: 3 })
  expect(f.chat.controlTask(id, 'resume')).toBe(202)
  release('迟到')
  await running
  await f.chat.recoverDelegations()
  expect(f.db.prepare('SELECT state,attempts,outcome FROM task_runs').get()).toEqual({ state: 'failed', attempts: 3, outcome: 'failed' })
  expect(f.db.prepare('SELECT state,lastCheckOutcome FROM delegations').get()).toEqual({ state: 'Completed', lastCheckOutcome: 'failed' })
  expect(f.wire).toHaveLength(3)
  const run = String(f.scalar('SELECT id FROM task_runs'))
  f.db.exec("UPDATE task_runs SET state='retry',retryAt=0")
  expect(claimAttempt(f.db, run, f.now(), {})).toBeUndefined()
})

test('模型缺失时直接执行和孤儿恢复均不消耗重试，重新配置后接续', async () => {
  const f = fixture(), queued = f.task(), running = f.task()
  const orphan = f.chat.claimScheduledRun(running, f.now())!
  expect(claimAttempt(f.db, orphan, f.now(), {})).toBeDefined()
  rmSync(join(f.home, 'model.secret'))
  expect(await f.chat.runDelegation(queued, f.now())).toBe(false)
  await f.chat.recoverDelegations()
  expect(f.db.prepare('SELECT state,attempts FROM task_runs ORDER BY rowid').all())
    .toEqual([{ state: 'retry', attempts: 1 }, { state: 'queued', attempts: 0 }])
  expect(f.wire).toHaveLength(0)
  f.connect()
  f.steps.push('已完成甲', '已完成乙')
  await f.chat.recoverDelegations()
  expect(f.db.prepare('SELECT state,attempts FROM task_runs ORDER BY rowid').all())
    .toEqual([{ state: 'succeeded', attempts: 2 }, { state: 'succeeded', attempts: 1 }])
})

test.each(['资料删除', '产物删除', '产物改版'])('挂起后%s，恢复前丢弃工具原文', async scenario => {
  const f = fixture(), marker = 'DELETED_OBJECT_427'
  const note = await f.attachments.createNote({ title: '参考笔记', content: marker })
  if (typeof note === 'string') throw Error(note)
  const artifact = f.artifacts.createText({ title: '测试产物', content: marker }).artifact
  const attachment_id = scenario === '资料删除' ? note.id : 'artifact:' + artifact.id
  const t = await f.ask('读文件', [[{ name: 'file_read', args: { attachment_id } }, page, timer('安排')]])
  expect(f.scalar('SELECT frozen_messages_json FROM deferred_calls')).toContain(marker)
  if (scenario === '资料删除') f.attachments.remove(note.id)
  else if (scenario === '产物删除') f.artifacts.remove(artifact.id)
  else f.artifacts.updateText({ id: artifact.id, title: '新版本', content: '已更新' })
  f.steps.push('当前答复')
  expect(f.chat.resolveDeferredCall(t.deferred!.id, { action: 'reject' })).toBe(204)
  await vi.waitFor(() => expect(f.chat.get(t.id)?.answer).toBe('当前答复'))
  expect(f.wire.at(-1)).not.toContain(marker)
  expect(f.wire.at(-1)).toContain('当前授权信息')
})

test.each(['停止', '编辑', '过期'])('挂起 IM 确认消息投递失败后%s，重领只发送当前回执', async action => {
  const f = fixture()
  writeFileSync(join(f.home, 'channels.secret'), JSON.stringify({
    telegram: { enabled: true, botToken: 'synthetic-bot', allowedChatIds: ['owner'] },
  }))
  const sent: string[] = []
  const channels = openChannels(f.db, f.home, f.chat, {
    attachments: f.attachments, notifications: f.notifications, clock: f.now,
    fetchImpl: async (_, init) => {
      sent.push(JSON.parse(String(init?.body)).text)
      return sent.length === 1 ? new Response('', { status: 503 }) : Response.json({ ok: true, result: { message_id: 2 } })
    },
  })
  try {
    f.steps.push([page, timer('稍后')])
    channels.enqueueInbound('telegram', { externalMessageId: randomUUID(), senderId: 'owner', chatId: 'owner',
      payload: { text: '查看后安排', media: [] } })
    const promptRow = () => f.db.prepare("SELECT state,attempts,text FROM outbox WHERE surface='telegram' AND delivery_id LIKE 'defer_prompt:%'").get() as { state: string; attempts: number; text: string } | undefined
    await vi.waitFor(() => expect(promptRow()?.attempts).toBe(1))
    expect(promptRow()?.text).toContain('需要确认 #')
    const turn = String(f.scalar('SELECT turn_id FROM deferred_calls'))
    if (action === '停止') expect(f.chat.stop(turn)).toBe(202)
    else if (action === '编辑') {
      f.steps.push('已按新问题回答')
      expect(f.chat.edit(turn, '新问题')).toBe(202)
      expect(promptRow()?.state).toBe('cancelled')
      await f.chat.waitForTurn(turn)
    } else {
      f.db.prepare('UPDATE deferred_calls SET expires_at=?').run(f.now())
      expireDeferred(f.db, f.now())
    }
    const current = action === '停止' ? '手动停止' : action === '编辑' ? '已按新问题回答' : '待确认操作已过期并取消'
    expect(promptRow()?.state).toBe('cancelled')
    await channels.flushDeferred()
    await channels.waitForIdle()
    expect(sent).toHaveLength(2)
    expect(sent[1]).toContain(current)
    expect(sent[1]).not.toContain('需要确认')
    expect(f.scalar("SELECT state FROM event_inbox WHERE source='telegram'")).toBe('done')
  } finally { await channels.shutdown(0) }
})

function pairingSeed(db: Database.Database) {
  db.exec(`INSERT INTO channel_cursors VALUES('pairing:code','012345',0),
    ('pairing:failures:all','1',0),('pairing:failures:sender','1',0),('telegram:offset','123',0)`)
}

test('备份仅移除配对码与失败记录，恢复到没有 channels.secret 的新环境生成新码', async () => {
  const f = fixture()
  pairingSeed(f.db)
  createBackup(f.db, f.home, f.backup)
  expect(f.scalar("SELECT count(*) FROM channel_cursors WHERE channel GLOB 'pairing:*'")).toBe(3)
  restoreBackup(f.backup, f.restored)
  const copy = f.open(f.restored)
  expect(copy.db.prepare('SELECT channel,cursor FROM channel_cursors').all()).toEqual([{ channel: 'telegram:offset', cursor: '123' }])
  const channels = openChannels(copy.db, f.restored, copy.chat, { attachments: copy.attachments, notifications: copy.notifications })
  try {
    expect(channels.overview().pairingCode).toMatch(/^[1-9]\d{5}$/)
    expect(channels.overview().pairingCode).not.toBe('012345')
  } finally { await channels.shutdown(0) }
})

test('v2 红线限制入站路由与代理能力，旧正则守卫保持删除', async () => {
  const f = fixture(), src = 'apps/server/src'
  for (const file of ['tool-guardrails', 'forget-guardrails', 'owner-directive', 'delegation-intent', 'delegation-urls'])
    expect(existsSync(join(src, 'modules/chat', file + '.ts'))).toBe(false)
  const routes = join(src, 'routes')
  for (const path of [join(src, 'main.ts'), ...readdirSync(routes).filter(p => p.endsWith('.ts')).map(p => join(routes, p))])
    expect(readFileSync(path, 'utf8')).not.toMatch(/webhook/i)
  const channels = openChannels(f.db, f.home, f.chat, { attachments: f.attachments, notifications: f.notifications })
  try {
    const app = channelRoutes(channels)
    for (const path of ['/webhook', '/telegram/webhook', '/feishu/webhook', '/feishu/events', '/telegram/updates'])
      expect((await app.request(path, { method: 'POST', body: '{}' })).status).toBe(404)
    expect(f.scalar('SELECT count(*) FROM event_inbox')).toBe(0)
  } finally { await channels.shutdown(0) }
  const proxy = readFileSync(join(src, 'modules/sandbox/proxy.ts'), 'utf8')
  expect(proxy).not.toMatch(/process\.env|\.secret\b|readFile|authorization\s*['"]?\s*[:=]|bearer\s|api[_-]?key|injectCredential/i)
  expect(proxy).toContain('headers: sanitizeForwardHeaders(req.headers, target.hostHeader)')
  expect(proxy).toContain('parsed.username || parsed.password')
  await expect(resolvePublicProxyTarget('localhost', 443)).rejects.toThrow(/禁止/)
  expect(await resolvePublicProxyTarget('example.invalid', 443, async () => [{ address: '8.8.8.8', family: 4 }]))
    .toEqual({ ip: '8.8.8.8', port: 443, family: 4, hostHeader: 'example.invalid' })
})

test.each(['schema_meta', 'user_version'])('旧 v2 SQLite %s 核验拒绝原位打开，常规启动保留 *.secret 并自动删库重建 v4', header => {
  const home = temp(), path = join(home, 'aide.sqlite')
  const db = openDatabase(home)
  db.exec(header === 'schema_meta' ? 'UPDATE schema_meta SET schema_version=2' : 'PRAGMA user_version=2')
  db.close()
  const before = hash('sha256', readFileSync(path))
  const files = ['model.secret', 'channels.secret'].map(p => join(home, p))
  for (const file of files) writeFileSync(file, 'synthetic')
  // verifyExisting keeps fail-closed and leaves file untouched
  expect(() => openDatabase(home, { verifyExisting: true })).toThrow(/不兼容/)
  expect(hash('sha256', readFileSync(path))).toBe(before)
  // normal startup auto-deletes incompatible old DB and rebuilds clean v4 while preserving *.secret
  const rebuilt = openDatabase(home)
  try {
    expect(rebuilt.prepare('SELECT schema_version FROM schema_meta WHERE id=1').pluck().get()).toBe(4)
  } finally {
    rebuilt.close()
  }
  for (const file of files) expect(readFileSync(file, 'utf8')).toBe('synthetic')
})

// Pause at the transport boundary, after committing the first part's remote receipt.
function dispatcher(db: Database.Database, clock: () => number, sent: string[], pause?: () => Promise<void>) {
  return openImDispatcher(db, {
    clock, closed: () => false, recipients: channel => channel === 'telegram' ? ['owner'] : [],
    failure: () => ({ message: '中断', retryable: true }), onError: () => {},
    deliver: async (_, recipient, reply) => deliverParts(reply, 10, text => text.split('\n'), async part => {
      if (part === '乙' && pause) await pause()
      sent.push(recipient + '/' + part)
    }, async () => { throw Error('无附件') }),
  })
}

test('五原语联合中断，快照恢复后两次重启收敛，已确认分段与已批准副作用仅执行一次', async () => {
  const f = fixture()
  const secretMarker = 'PRIVATE_TIMER_374'
  const hidden = f.chat.createTopic('临时').id
  await f.ask(secretMarker, [[timer(secretMarker)], '已登记'], { memoryDisabled: true, topic: hidden })
  expect(f.wire.at(-1)).not.toContain('"name":"remember"')
  const timerTurn = await f.ask('稍后核查', [[timer('核查' + rotated, 'check')], '登记完成'])
  f.clock.now += 2 * minute
  await f.scheduler.tick()
  f.clock.now += minute
  await f.chat.recoverTimers()
  f.clock.now += 2 * minute
  let finishTimer!: (text: string) => void
  f.steps.push(() => new Promise(resolve => { finishTimer = resolve }))
  const check = f.chat.recoverTimers()
  await vi.waitFor(() => expect(finishTimer).toBeDefined())
  expect(f.db.prepare('SELECT status,attempts FROM timers WHERE origin_turn_id=?').get(timerTurn.id))
    .toEqual({ status: 'running', attempts: 3 })

  const topic = f.chat.createTopic('图片批准').id
  const t = await f.ask('记住我喜欢深蓝色', [[page, remember('我喜欢深蓝色')]], { image: await f.image(), topic })
  const deferred = t.deferred!.id
  let finishResume!: (text: string) => void
  f.steps.push(() => new Promise(resolve => { finishResume = resolve }))
  expect(f.chat.resolveDeferredCall(deferred, { action: 'approve' })).toBe(204)
  await vi.waitFor(() => expect(finishResume).toBeDefined())
  expect(f.scalar("SELECT effect_result_json->>'applied' FROM deferred_calls")).toBe(1)
  const memory = f.memory.list()[0]!
  expect(memory).toMatchObject({ origin: 'owner', text: '我喜欢深蓝色' })

  const exhausted = f.chat.claimScheduledRun(f.task('耗尽的委托'), f.now())!
  for (let attempt = 1; attempt <= 3; attempt++) {
    expect(claimAttempt(f.db, exhausted, f.now(), {})?.run.attempts).toBe(attempt)
    if (attempt < 3) f.db.prepare("UPDATE task_runs SET state='retry',retryAt=0 WHERE id=?").run(exhausted)
  }
  const queued = f.chat.claimScheduledRun(f.task('排队中的委托'), f.now())!
  f.db.prepare("INSERT INTO dream_runs(id,status,trigger,started_at) VALUES(?,'running','manual',?)").run(randomUUID(), f.now())
  pairingSeed(f.db)
  writeFileSync(join(f.home, 'channels.secret'), JSON.stringify({ pairingCode: '012345' }))
  const inbox = openImInbox(f.db, { debounce: 500, max: 1500, inspect: JSON.parse })
  for (const text of ['一条', '两条']) admitIm(f.db, 'telegram',
    { externalMessageId: randomUUID(), senderId: 'owner', chatId: 'owner' }, JSON.stringify({ text, media: [] }), f.now())
  const batch = f.db.transaction(() => inbox.claimInTx(inbox.select(inbox.next()!), f.now())).immediate()
  expect(batch.ids).toHaveLength(2)

  const sent: string[] = []
  let disconnect!: () => void
  const sender = dispatcher(f.db, f.now, sent, () => new Promise((_, reject) => { disconnect = () => reject(Error('中断')) }))
  const sending = sender.broadcast('joint', '甲\n乙\n丙', [], true)
  await vi.waitFor(() => expect(disconnect).toBeDefined())
  expect(f.db.prepare("SELECT state,receipts_json FROM outbox WHERE delivery_id='joint'").get())
    .toEqual({ state: 'sending', receipts_json: '["text:0"]' })
  f.connect(rotated)
  const events = (db: Database.Database) => db.prepare('SELECT * FROM session_events ORDER BY seq').all()
  const prefix = events(f.db)
  const manifest = createBackup(f.db, f.home, f.backup)
  const digest = hash('sha256', png)
  expect(manifest.files).toContainEqual({ path: 'deferred-blobs/' + digest + '.bin', digest, size: png.length })
  expect(f.scalar("SELECT count(*) FROM dream_runs WHERE status='running'")).toBe(1)
  expect(events(f.db)).toEqual(prefix)
  disconnect()
  await sending
  await f.chat.shutdown(0)
  finishTimer('原进程迟到核查')
  finishResume('原进程迟到回复')
  await check
  await f.close()

  restoreBackup(f.backup, f.restored)
  expect(verifyHome(f.restored)).toMatchObject({ missingAttachments: [], missingArtifacts: [], queuedChannelInbox: 2, pendingRuns: 1 })
  for (const dir of [f.backup, f.restored]) {
    expect(readdirSync(dir, { recursive: true }).filter(file => String(file).endsWith('.secret'))).toEqual([])
    expect(hash('sha256', readFileSync(join(dir, 'deferred-blobs', digest + '.bin')))).toBe(digest)
  }
  const blob = join(f.restored, 'deferred-blobs', digest + '.bin')
  try {
    writeFileSync(blob, Buffer.alloc(png.length))
    expect(() => verifyHome(f.restored)).toThrow(/恢复图片校验失败/)
  } finally { writeFileSync(blob, png) }
  const copy = f.open(f.restored)
  expect(copy.scalar("SELECT count(*) FROM channel_cursors WHERE channel GLOB 'pairing:*'")).toBe(0)
  expect(copy.db.prepare('SELECT status,error FROM dream_runs').get()).toEqual({ status: 'failed', error: 'interrupted' })
  expect(copy.db.prepare('SELECT status,attempts FROM timers WHERE origin_turn_id=?').get(timerTurn.id))
    .toEqual({ status: 'failed', attempts: 3 })
  expect(copy.db.prepare("SELECT title FROM outbox WHERE kind='timer' ORDER BY rowid").pluck().all()).toEqual(['无痕跟进', '跟进执行失败'])
  expect(JSON.stringify(copy.db.prepare('SELECT title,text FROM outbox').all())).not.toContain(secretMarker)
  expect(copy.scalar("SELECT count(*) FROM outbox WHERE instr(title,?) OR (topic=? AND surface!='web')", rotated, hidden)).toBe(0)
  expect(copy.scalar("SELECT count(*) FROM memories m JOIN turns t ON t.id=m.sourceTurn WHERE t.memoryDisabled=1")).toBe(0)
  const taskState = (id: string) => copy.db.prepare('SELECT state,attempts FROM task_runs WHERE id=?').get(id)
  const before = f.wire.length
  await copy.chat.recoverTimers()
  await copy.chat.recoverDelegations()
  expect(taskState(exhausted)).toEqual({ state: 'failed', attempts: 3 })
  expect(taskState(queued)).toEqual({ state: 'queued', attempts: 0 })
  expect(f.wire).toHaveLength(before)
  const dispatch = dispatcher(copy.db, f.now, sent)
  dispatch.recover()
  await dispatch.flushIm()
  dispatch.interrupt()
  expect(sent).toEqual(['owner/甲', 'owner/乙', 'owner/丙'])
  expect(copy.scalar("SELECT state FROM outbox WHERE delivery_id='joint'")).toBe('sent')

  copy.connect(rotated)
  f.steps.push('审批续跑完成')
  copy.chat.resumeQueued()
  await vi.waitFor(() => expect(copy.chat.get(t.id)?.answer).toBe('审批续跑完成'))
  expect(f.wire.at(-1)).toContain(png.toString('base64'))
  expect(copy.memory.list()).toMatchObject([{ id: memory.id, text: memory.text }])
  expect(copy.db.prepare('SELECT status,claim_attempt FROM deferred_calls').get()).toEqual({ status: 'resumed', claim_attempt: 2 })
  expect(copy.scalar("SELECT count(*) FROM session_events WHERE kind='tool_result' AND payload_json->>'deferredId'=?", deferred)).toBe(1)
  f.steps.push('委托已完成')
  await copy.chat.recoverDelegations()
  expect(taskState(queued)).toEqual({ state: 'succeeded', attempts: 1 })
  expect(taskState(exhausted)).toEqual({ state: 'failed', attempts: 3 })
  expect(copy.scalar('SELECT max(attempt) FROM runs WHERE task_run_id=?', exhausted)).toBe(3)

  writeFileSync(join(f.restored, 'channels.secret'), JSON.stringify({
    telegram: { enabled: true, botToken: 'synthetic-bot', allowedChatIds: ['owner'] },
  }))
  const replies: string[] = []
  const channels = openChannels(copy.db, f.restored, copy.chat, { attachments: copy.attachments,
    notifications: copy.notifications, clock: f.now, fetchImpl: async (_, init) => {
      replies.push(JSON.parse(String(init?.body)).text)
      return Response.json({ ok: true, result: { message_id: 1 } })
    } })
  try {
    f.steps.push('合批回复')
    await channels.drainInbox()
    expect(replies).toEqual(['合批回复'])
    expect(copy.scalar("SELECT count(DISTINCT turn_id) FROM event_inbox WHERE source='telegram' AND state='done'")).toBe(1)
  } finally { await channels.shutdown(0) }
  expect(f.wire.slice(before).join()).not.toContain(secretMarker)
  const settled = events(copy.db)
  expect(settled.slice(0, prefix.length)).toEqual(prefix)
  expect(settled.length).toBeGreaterThan(prefix.length)
  expect(() => copy.db.exec("UPDATE session_events SET payload_json='{}'")).toThrow(/append-only/)
  expect(() => copy.db.exec('DELETE FROM session_events')).toThrow(/append-only/)
  await copy.close()

  const again = f.open(f.restored)
  const count = f.wire.length
  await again.chat.recoverTimers()
  await again.chat.recoverDelegations()
  await dispatcher(again.db, f.now, sent).flushIm()
  expect(sent).toEqual(['owner/甲', 'owner/乙', 'owner/丙'])
  expect(again.memory.list().map(m => m.id)).toEqual([memory.id])
  expect(events(again.db)).toEqual(settled)
  expect(f.wire).toHaveLength(count)
  expect(verifyHome(f.restored)).toMatchObject({ pendingRuns: 0, pendingTimers: 0, queuedChannelInbox: 0, memories: 1 })
})

test('PR-6 Schema v4 跨原语混沌恢复：后台挂起审批、链式跟进级联取消、单一 outbox im_reply 与 CredentialVault 零外泄', async () => {
  const f = fixture()
  const live = f.open(f.home, true)
  const vault = openCredentialVault(f.home)
  const vaultToken = 'sk_live_chaos_vault_secret_987654321'
  vault.set('mcp_demo', vaultToken, '混沌测试外部令牌')

  // 1. Create a clean delegation that spawns a depth-1 check timer, then run depth-1 to spawn a depth-2 timer!
  const originTurn = await live.ask('盯紧项目发布状态', ['已收到'])
  const del = openDelegations(live.db).createScheduled(
    originTurn.id,
    { goal: '发布巡检', source: '网页', budget: 0, deliverable: '需要时安排后续复查', acceptance: '交付', stop: '取消' },
    { kind: 'at', at: f.now(), timezone: 'Asia/Shanghai', purpose: 'agent' },
    f.now() - 10_000,
  )!
  f.steps.push([timer('第一跳检查', 'check')], '已安排第一跳')
  expect(await live.chat.runDelegation(del.id, f.now())).toBe(true)
  const depth1 = live.chat.listTimers().find(t => t.title === '第一跳检查')!
  expect(depth1).toMatchObject({ originKind: 'delegation', originDelegationId: del.id, chainDepth: 1, status: 'pending' })

  // Run depth-1 timer: clean hop spawns depth-2 timer (stays pending across backup/restore!)
  f.clock.now = depth1.fireAt
  f.steps.push([timer('第二跳待执行', 'check')], 'NO_REPLY')
  await live.scheduler.tick(f.now())
  const depth2 = live.chat.listTimers().find(t => t.title === '第二跳待执行')!
  expect(depth2).toMatchObject({ originKind: 'timer', parentTimerId: depth1.id, originDelegationId: del.id, chainDepth: 2, status: 'pending' })

  // 2. Also create a second delegation that triggers a tainted background deferred call (stays pending across backup/restore!)
  const originTurn2 = await live.ask('监控外站状态', ['好的'])
  const del2 = openDelegations(live.db).createScheduled(
    originTurn2.id,
    { goal: '外站状态', source: '网页', budget: 0, deliverable: '需要时设跟进', acceptance: '交付', stop: '取消' },
    { kind: 'at', at: f.now(), timezone: 'Asia/Shanghai', purpose: 'agent' },
    f.now() - 10_000,
  )!
  f.steps.push([page, timer('受污第一跳', 'check')])
  expect(await live.chat.runDelegation(del2.id, f.now())).toBe(true)
  const bgPending = live.chat.listPendingDeferred(1)
  expect(bgPending).toHaveLength(1)
  expect(bgPending[0]).toMatchObject({ ownerKind: 'task_run', delegationId: del2.id, toolName: 'set_followup_timer', status: 'pending' })

  // 3. Enqueue a pending single-outbox im_reply row (zero event_inbox.reply_json column)
  expect(live.db.prepare("SELECT name FROM pragma_table_info('event_inbox') WHERE name='reply_json'").get()).toBeUndefined()
  const imReplyDeliveryId = 'im_reply:' + originTurn.id
  live.db.transaction(() => {
    enqueueDirectedInTx(live.db, 'telegram', 'owner', {
      kind: 'im_reply',
      dedupeKey: imReplyDeliveryId,
      body: '单发件箱前台回复',
      plainText: true,
      onTime: true,
    }, f.now())
  }).immediate()

  // 4. Snapshot backup & restore to isolated directory
  const manifest = createBackup(live.db, f.home, f.backup)
  expect(manifest.version).toBe(4)
  await live.chat.shutdown(0)
  await live.close()

  restoreBackup(f.backup, f.restored)
  expect(verifyHome(f.restored)).toMatchObject({ missingAttachments: [], missingArtifacts: [] })
  for (const dir of [f.backup, f.restored]) {
    expect(readdirSync(dir, { recursive: true }).filter(file => String(file).endsWith('.secret'))).toEqual([])
    expect(existsSync(join(dir, 'credentials.secret'))).toBe(false)
  }

  // 5. Reopen restored home, verify single-outbox im_reply sends once, approve bg defer, and verify cascade cancel!
  const copy = f.open(f.restored, true)
  const sent: string[] = []
  const dispatch = dispatcher(copy.db, f.now, sent)
  await dispatch.flushIm()
  dispatch.interrupt()
  expect(sent).toEqual(['owner/单发件箱前台回复'])
  expect(copy.scalar('SELECT state FROM outbox WHERE delivery_id=?', imReplyDeliveryId)).toBe('sent')

  // Approve background deferred call on restored instance -> creates depth-1 timer & finishes task_run!
  f.steps.push('后台恢复完成')
  expect(copy.chat.resolveDeferredCall(bgPending[0]!.id, { action: 'approve' })).toBe(204)
  await vi.waitFor(() =>
    expect(copy.scalar('SELECT status FROM deferred_calls WHERE id=?', bgPending[0]!.id)).toBe('resumed'),
  )
  const createdByApprove = copy.chat.listTimers().find(t => t.title === '受污第一跳')!
  expect(createdByApprove).toMatchObject({ originKind: 'delegation', originDelegationId: del2.id, chainDepth: 1, status: 'pending' })

  // Cancelling parent delegations cascades to BOTH depth-1 and depth-2 live chained timers!
  expect(copy.chat.controlTask(del2.id, 'cancel')).toBe(202)
  expect(copy.scalar('SELECT status FROM timers WHERE id=?', createdByApprove.id)).toBe('cancelled')
  expect(copy.chat.controlTask(del.id, 'cancel')).toBe(202)
  expect(copy.scalar('SELECT status FROM timers WHERE id=?', depth2.id)).toBe('cancelled')
  await copy.close()
})

test('后台 deferred 遗忘核心记忆后不重放旧冻结前缀，且恢复中优雅关停保持 verifyHome 与断点续跑一致', async () => {
  const f = fixture()
  const live = f.open(f.home, true)
  const secretCoreText = '主人极度敏感的核心偏好：绝不透露旧地址星河路88号'
  const stored = live.memory.consider({
    source: 'user',
    scope: 'global',
    tier: 'core',
    text: secretCoreText,
    quote: secretCoreText,
  })
  expect(stored.status).toBe('stored')
  const coreId = stored.memory!.id

  const originTurn = await live.ask('启动带核心记忆的后台监控', ['好的'])
  const del = openDelegations(live.db).createScheduled(
    originTurn.id,
    { goal: '敏感外站巡检', source: '网页', budget: 0, deliverable: '查看外站并设跟进', acceptance: '交付结果', stop: '取消' },
    { kind: 'at', at: f.now(), timezone: 'Asia/Shanghai', purpose: 'agent' },
    f.now() - 10_000,
  )!

  // Suspend background task_run with core memory rendered in frozen_system
  f.steps.push([page, timer('需确认后续核查', 'check')])
  expect(await live.chat.runDelegation(del.id, f.now())).toBe(true)
  const [card] = live.chat.listPendingDeferred(1)
  expect(card).toMatchObject({ ownerKind: 'task_run', delegationId: del.id, status: 'pending' })
  const sourcesJson = JSON.parse(String(live.scalar('SELECT sources_json FROM deferred_calls WHERE id=?', card!.id)))
  expect(sourcesJson.renderedMemoryIds).toContain(coreId)

  // Forget that core memory while suspended -> resume MUST evict frozen prefix and NEVER replay secretCoreText!
  expect(live.memory.forget(coreId)).toBe(true)

  // Hold the resume model fetch mid-flight so we can trigger graceful chat.shutdown() during in-flight background resume!
  const releaseRef: { fn?: () => void } = {}
  let hitResumeFetch = false
  let resumedBodies: string[] = []
  const origFetch = globalThis.fetch
  const hangSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const body = typeof init?.body === 'string' ? init.body : ''
    resumedBodies.push(body)
    if (!hitResumeFetch) {
      hitResumeFetch = true
      await new Promise<void>((_, reject) => {
        const onAbort = () => reject(Object.assign(Error('Aborted'), { name: 'AbortError' }))
        init?.signal?.addEventListener('abort', onAbort, { once: true })
        releaseRef.fn = () => {
          init?.signal?.removeEventListener('abort', onAbort)
          onAbort()
        }
      })
    }
    return origFetch(input, init)
  })
  onTestFinished(() => hangSpy.mockRestore())

  expect(live.chat.resolveDeferredCall(card!.id, { action: 'approve' })).toBe(204)
  await vi.waitFor(() => expect(hitResumeFetch).toBe(true))
  // First resume call must NOT contain the forgotten core memory!
  expect(resumedBodies.join('\n')).not.toContain(secretCoreText)

  // Graceful shutdown while resumed background task_run is mid-flight!
  await live.chat.shutdown(1_000)
  releaseRef.fn?.()
  hangSpy.mockRestore()

  // DB invariants MUST remain 100% consistent after shutdown (verifyHome + createBackup pass!)
  expect(live.scalar('SELECT status FROM deferred_calls WHERE id=?', card!.id)).toBe('approved')
  expect(live.scalar('SELECT state FROM task_runs WHERE id=?', card!.taskRunId)).toBe('deferred')
  expect(live.scalar('SELECT state FROM runs WHERE task_run_id=?', card!.taskRunId)).toBe('deferred')
  expect(live.scalar("SELECT state FROM event_inbox WHERE dedupe_key=?", 'defer:' + card!.id)).toBe('pending')
  expect(() => createBackup(live.db, f.home, f.backup)).not.toThrow()
  await live.close()
  expect(verifyHome(f.home)).toMatchObject({ missingAttachments: [], missingArtifacts: [] })

  // Reopen and verify deferred_resume cleanly finishes without replaying the forgotten memory!
  const reopened = f.open(f.home, true)
  const sentOnRecovery: string[] = []
  const origFetch2 = globalThis.fetch
  const spy2 = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (typeof init?.body === 'string') sentOnRecovery.push(init.body)
    return origFetch2(input, init)
  })
  onTestFinished(() => spy2.mockRestore())
  f.steps.push('重启后安全完成')
  reopened.chat.resumeQueued()
  await vi.waitFor(() =>
    expect(reopened.scalar('SELECT status FROM deferred_calls WHERE id=?', card!.id)).toBe('resumed'),
  )
  expect(sentOnRecovery.join('\n')).not.toContain(secretCoreText)
  await reopened.close()
})
