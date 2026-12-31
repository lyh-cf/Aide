import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { createBackup, restoreBackup, verifyHome } from '../apps/server/src/modules/backup/index.js'
import { openChannels } from '../apps/server/src/modules/channels/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'
import { openNotifications } from '../apps/server/src/modules/notifications/index.js'
import { openScheduler } from '../apps/server/src/modules/scheduler/index.js'
import { openSearch } from '../apps/server/src/modules/search/index.js'
type Call = { name: string; args: object }
type RequestBody = {
  tools: { function: { name: string } }[]
  messages: { role: string; content: string }[]
}
type Step = string | Call[] | 'failure' | ((signal?: AbortSignal | null) => Promise<string>)
const page = { name: 'fetch_page', args: { url: 'https://example.invalid/new' } }
const list = { name: 'list_timers', args: {} }
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'aide-deferred-'))
  const configure = (dir = home) => writeFileSync(join(dir, 'model.secret'), JSON.stringify({
    model: 'sample', key: 'synthetic-key', base: 'https://model.invalid/v1',
  }))
  configure()
  writeFileSync(join(home, 'channels.secret'), JSON.stringify({
    telegram: { enabled: true, botToken: 'synthetic-bot', allowedChatIds: ['sample'] },
  }))
  const requests: RequestBody[] = []
  const steps: Step[] = []
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    requests.push(JSON.parse(String(init?.body)))
    const step = steps.shift()
    if (step === 'failure' || step === undefined) return new Response('synthetic', { status: 400 })
    const input = typeof step === 'function' ? await step(init?.signal) : step
    const delta = typeof input === 'string' ? { content: input } : {
      tool_calls: input.map(({ name, args }, index) => ({
        index, id: 'call' + requests.length + '_' + index, type: 'function', function: { name, arguments: JSON.stringify(args) },
      })),
    }
    const event = {
      choices: [{
        index: 0, delta: { role: 'assistant', ...delta },
        finish_reason: typeof input === 'string' ? 'stop' : 'tool_calls'
      }]
    }
    const usage = { prompt_tokens: 42, completion_tokens: 7, total_tokens: 49 }
    return new Response('data: ' + JSON.stringify(event) + '\n\ndata: ' + JSON.stringify({ choices: [], usage }) +
      '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  })
  const db = openDatabase(home)
  function connect(database: typeof db) {
    const memory = openMemory(database)
    const chat = openChat(database, openAccount(home, database).model, openDelegations(database), memory, undefined, {
      home, picture: async () => ({ mode: 'vision', jpeg: Buffer.from('sample-image-bytes').toString('base64') }), search: { ...openSearch(home), search: async () => [] },
      fetchPage: async url => ({ url, html: false, body: '外部资料', truncated: false }),
    })
    return { db: database, memory, chat }
  }
  const f = connect(db)
  onTestFinished(async () => {
    await f.chat.shutdown(0)
    if (f.db.open) f.db.close()
    fetch.mockRestore()
    rmSync(home, { recursive: true, force: true })
  })
  async function ask(...script: Step[]) {
    steps.push(...script)
    const id = randomUUID()
    const { turn } = await f.chat.askAndWait({ id, question: '请记住我喜欢蓝色' })
    expect(turn?.failure).toBeFalsy()
    return turn!
  }
  async function restart() {
    await f.chat.shutdown()
    f.db.close()
    Object.assign(f, connect(openDatabase(home)))
  }
  return Object.assign(f, { ask, steps, requests, home, restart })
}
const remember = { name: 'remember', args: { quote: '我喜欢蓝色', text: '我喜欢蓝色', tier: 'core', scope: 'global' } }
const search = { name: 'web_search', args: { query: '示例' } }
const create = { name: 'create_delegation', args: { title: '任务', instruction: '读取资料', schedule: 'now' } }
test('同批查询后写入挂起，尾部委托不执行，同话题继续，重启后原代次恢复', async () => {
  const f = fixture()
  const t = await f.ask([search, remember, create])
  expect(t.deferred).toMatchObject({ status: 'pending', kind: 'taint_approval' })
  expect(f.memory.list()).toHaveLength(0)
  expect((await f.ask('另一轮')).answer).toBe('另一轮')
  const id = t.deferred!.id
  await f.restart()
  f.steps.push('恢复完成')
  expect(f.chat.resolveDeferredCall(id, { action: 'approve' })).toBe(204)
  expect(f.chat.resolveDeferredCall(id, { action: 'approve' })).toBe(204)
  expect(f.chat.resolveDeferredCall(id, { action: 'reject' })).toBe(409)
  await vi.waitFor(() => expect(f.chat.get(t.id)?.answer).toBe('恢复完成'))
  expect(f.chat.get(t.id)?.generation).toBe(t.generation)
  expect(f.memory.list()).toHaveLength(1)
  expect(f.db.prepare('SELECT * FROM delegations').all()).toEqual([])
  const wire = f.requests.at(-1)!
  const hash = createHash('sha256').update(JSON.stringify({
    tools: wire.tools, messagesBeforeResumedToolResult: wire.messages.slice(0,-2),
  })).digest('hex')
  expect(f.db.prepare('SELECT frozen_prefix_hash FROM deferred_calls').pluck().get()).toBe(hash)
  expect(f.requests.at(-1)?.messages.slice(-3)).toMatchObject([
    { role: 'tool', tool_call_id: 'call1_0' }, { role: 'tool', tool_call_id: 'call1_1' }, { role: 'tool', tool_call_id: 'call1_2' },
  ])
})
test('干净的中途澄清不新建用户轮', async () => {
  const f = fixture()
  const t = await f.ask([list], [{ name: 'ask_user', args: { questions: [{ question: '颜色？', options: [{ label: '蓝色' }, { label: '绿色' }] }] } }])
  expect(t.deferred?.kind).toBe('clarification')
  f.steps.push('已收到')
  expect(f.chat.resolveDeferredCall(t.deferred!.id, { action: 'approve', answer: '蓝色' })).toBe(204)
  await vi.waitFor(() => expect(f.chat.get(t.id)?.answer).toBe('已收到'))
  expect(f.requests.at(-1)?.messages.filter(m => m.role === 'user')).toHaveLength(1)
})
test('计时器冻结绝对时间，拒绝后相同请求不再弹卡', async () => {
  const f = fixture()
  const timer = { name: 'set_followup_timer', args: { title: '稍后', prompt: '提醒', mode: 'remind', delay_minutes: 30 } }
  const t = await f.ask([page, timer])
  expect(t.deferred?.uiPayload.fireAt).toBeGreaterThan(Date.now())
  f.steps.push([timer], '已拒绝')
  expect(f.chat.resolveDeferredCall(t.deferred!.id, { action: 'reject' })).toBe(204)
  await vi.waitFor(() => expect(f.chat.get(t.id)?.answer).toBe('已拒绝'))
  expect(f.db.prepare('SELECT * FROM timers').all()).toEqual([])
})
test('停止挂起后旧批准失效', async () => {
  const f = fixture()
  const t = await f.ask([page, remember])
  expect(f.chat.stop(t.id)).toBe(202)
  expect(f.chat.resolveDeferredCall(t.deferred!.id, { action: 'approve' })).toBe(409)
})

test('图像私存，备份恢复，换钥后恢复完全相同的图片和工具声明', async () => {
  const f = fixture()
  const tmp = mkdtempSync(join(tmpdir(), 'aide-backup-'))
  onTestFinished(() => rmSync(tmp, { recursive: true, force: true }))
  const id = randomUUID()
  f.steps.push([page, remember])
  const path = join(f.home, 'test.png')
  writeFileSync(path, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'))
  const image = await openAttachments(f.db, f.home).saveFromPath(path, 'test.png')
  if (!image) throw Error('缺少测试图片')
  const { turn } = await f.chat.askAndWait({ id, question: '请记住我喜欢蓝色', image: { id: image.id, mode: 'vision' } })
  expect(turn?.deferred?.kind).toBe('taint_approval')
  const frozen = String(f.db.prepare('SELECT frozen_messages_json FROM deferred_calls').pluck().get())
  expect(frozen).toContain('image_ref')
  expect(frozen).not.toContain(Buffer.from('sample-image-bytes').toString('base64'))
  for (const value of [{ jpeg: 'x'.repeat(129) }, { nested: ['data:image/jpeg;base64,AAAA'] }, { text: '大'.repeat(180000) }])
    expect(() => f.db.prepare('UPDATE deferred_calls SET frozen_messages_json=?').run(JSON.stringify(value))).toThrow()
  const backup = join(tmp, 'backup'), restore = join(tmp, 'restore')
  createBackup(f.db, f.home, backup)
  restoreBackup(backup, restore)
  verifyHome(restore)
  writeFileSync(join(f.home, 'model.secret'), JSON.stringify({ model: 'sample', base: 'https://model.invalid/v1', key: 'rotated-key' }))
  await f.restart()
  f.steps.push('继续')
  expect(f.chat.resolveDeferredCall(turn!.deferred!.id, { action: 'approve' })).toBe(204)
  await vi.waitFor(() => expect(f.chat.get(id)?.answer).toBe('继续'))
  expect(f.requests[1]?.messages.slice(0, f.requests[0]?.messages.length)).toEqual(f.requests[0]?.messages)
  expect(f.requests[1]?.tools).toEqual(f.requests[0]?.tools)
})

test('遗忘后不发送被撤销的核心记忆', async () => {
  const f = fixture()
  const text = '我长期居住在样本山庄'
  const m = f.memory.consider({ text, quote: text, tier: 'core', scope: 'global', source: 'user' })
  const t = await f.ask([page, { name: 'forget_memory', args: { id: m.memory!.id } }])
  expect(JSON.stringify(f.requests[0])).toContain(text)
  f.steps.push('已完成')
  expect(f.chat.resolveDeferredCall(t.deferred!.id, { action: 'approve' })).toBe(204)
  await vi.waitFor(() => expect(f.chat.get(t.id)?.answer).toBe('已完成'))
  expect(JSON.stringify(f.requests[1])).not.toContain(text)
  expect(JSON.stringify(f.requests[1])).toContain('内容已脱敏')
})
test('恢复继续遇到受限操作仍挂起在原运行', async () => {
  const f = fixture()
  const t = await f.ask([page, remember])
  f.steps.push([create])
  f.chat.resolveDeferredCall(t.deferred!.id, { action: 'reject' })
  await vi.waitFor(() => expect(f.chat.get(t.id)?.deferred?.toolName).toBe('create_delegation'))
  expect(f.db.prepare('SELECT DISTINCT run_id FROM deferred_calls').all()).toHaveLength(1)
  expect(f.db.prepare('SELECT status FROM deferred_calls ORDER BY rowid').pluck().all()).toEqual(['resumed', 'pending'])
  const secondFrozen = String(f.db.prepare("SELECT frozen_messages_json FROM deferred_calls WHERE status='pending'").pluck().get())
  expect(secondFrozen).not.toContain('DEFER_SKIP_SENTINEL')
  expect(secondFrozen).not.toContain('已提交待确认操作')
  const secondId = f.chat.get(t.id)!.deferred!.id
  f.steps.push('二次恢复完成')
  expect(f.chat.resolveDeferredCall(secondId, { action: 'reject' })).toBe(204)
  await vi.waitFor(() => expect(f.chat.get(t.id)?.answer).toBe('二次恢复完成'))
  expect(JSON.stringify(f.requests.at(-1))).not.toContain('DEFER_SKIP_SENTINEL')
})

test('已提交审批效果在领取中断后不会重复执行', async () => {
  const f = fixture()
  const t = await f.ask([page, remember])
  const id = t.deferred!.id
  const { claimInTx, resolveInTx } = await import('../apps/server/src/modules/deferred/index.js')
  f.db.transaction(() => {
    resolveInTx(f.db, id, { action: 'approve' }, Date.now(), [], 'web')
    expect(claimInTx(f.db, id, Date.now())).toBeDefined()
    f.db.prepare("UPDATE deferred_calls SET effect_result_json=? WHERE id=?").run(JSON.stringify({ text: '已有回执', applied: true }), id)
    f.db.exec("CREATE TRIGGER prevent_repeat BEFORE INSERT ON memories BEGIN SELECT RAISE(ABORT,'重复写入'); END;")
  }).immediate()
  f.steps.push('恢复原回执')
  await f.restart()
  await vi.waitFor(() => expect(f.chat.get(t.id)?.answer).toBe('恢复原回执'))
  expect(f.db.prepare('SELECT claim_attempt FROM deferred_calls').pluck().get()).toBe(2)
  expect(JSON.stringify(f.requests.at(-1))).toContain('已有回执')
})
test('IM 双卡歧义不操作，带码与 Web 分别恢复并仅发原收件人', async () => {
  const f = fixture()
  const channels = openChannels(f.db, f.home, f.chat, {
    attachments: openAttachments(f.db, f.home), notifications: openNotifications(f.db),
    imDebounceMs: 0, imMaxDebounceMs: 0,
    fetchImpl: async () => Response.json({ ok: true, result: { message_id: 1 } }),
  })
  const send = (text: string) => channels.enqueueInbound('telegram', {
    externalMessageId: randomUUID(), senderId: 'sample', chatId: 'sample', payload: { text, media: [] },
  })
  const rows = () => f.db.prepare<[], { id: string; confirm_code: string }>("SELECT id,confirm_code FROM deferred_calls WHERE status='pending' ORDER BY rowid").all()
  try {
    for (let i = 1; i <= 2; i++) {
      f.steps.push([page, remember])
      send('请记住我喜欢蓝色' + i)
      await vi.waitFor(() => expect(rows()).toHaveLength(i))
    }
    const [first, second] = rows()
    send('同意')
    expect(rows()).toHaveLength(2)
    f.steps.push('第一条', '第二条')
    send('同意 #' + first!.confirm_code)
    expect(rows()).toHaveLength(1)
    expect(f.chat.resolveDeferredCall(second!.id, { action: 'reject' })).toBe(204)
    await vi.waitFor(() => expect(f.db.prepare("SELECT recipient_id AS recipientId,text FROM outbox WHERE surface!='web' AND delivery_id LIKE 'defer_final:%' ORDER BY rowid").all())
      .toEqual([{ recipientId: 'sample', text: '第一条' }, { recipientId: 'sample', text: '第二条' }]))
  } finally { await channels.shutdown(0) }
})
test('编辑撤销待确认请求，原代次不能再恢复', async () => {
  const f = fixture()
  const t = await f.ask([page, remember])
  f.steps.push('改写完成')
  expect(f.chat.edit(t.id, '新的问题')).toBe(202)
  expect(f.chat.resolveDeferredCall(t.deferred!.id, { action: 'approve' })).toBe(409)
  await vi.waitFor(() => expect(f.chat.get(t.id)?.answer).toBe('改写完成'))
})
test('删除话题撤销审批与恢复指针', async () => {
  const f = fixture()
  const topic = f.chat.createTopic('测试').id
  f.steps.push([page, remember])
  const { turn } = await f.chat.askAndWait({ id: randomUUID(), topic, question: '请记住我喜欢蓝色' })
  expect(f.chat.deleteTopic(topic)).toBe(204)
  expect(f.chat.resolveDeferredCall(turn!.deferred!.id, { action: 'approve' })).toBe(409)
  expect(f.db.prepare('SELECT * FROM deferred_calls').all()).toEqual([])
})
test('仅无主题无替换的显式情景记忆可隔离，重要性上限为六', async () => {
  const f = fixture()
  const episodic = { ...remember, args: { ...remember.args, tier: 'episodic', importance: 10 } }
  const t = await f.ask([page, episodic], '结束')
  expect(t.deferred).toBeNull()
  expect(f.memory.list()).toMatchObject([{ tier: 'episodic', origin: 'external_untrusted', importance: 6 }])
})

test('等待期间原话题的到点提醒能按时完成', async () => {
  const f = fixture()
  const pending = await f.ask([page, remember])
  const id = randomUUID(), now = Date.now()
  f.db.prepare(`INSERT INTO timers(id,topic,title,prompt,mode,fire_at,tainted,memory_disabled,on_time,created_at)
    VALUES(?,1,'合成提醒','核对样本','remind',?,0,0,1,?)`).run(id, now, now - 120000)
  const scheduler = openScheduler(f.db, { clock: () => now })
  scheduler.registerTimer(f.chat.runTimer, { onClaim: f.chat.claimTimerRun })
  try {
    await scheduler.tick()
    expect(f.chat.listTimers().find(t => t.id === id)?.status).toBe('done')
    expect(f.chat.get(pending.id)?.deferred?.status).toBe('pending')
  } finally { scheduler.stop() }
})
test('审批回执写入失败回滚同一事务里的记忆写入', async () => {
  const f = fixture()
  const t = await f.ask([search, remember])
  f.db.exec(`CREATE TRIGGER fail_receipt BEFORE UPDATE OF effect_result_json ON deferred_calls
    WHEN NEW.effect_result_json IS NOT NULL BEGIN SELECT RAISE(ABORT,'模拟写入失败'); END;`)
  f.chat.resolveDeferredCall(t.deferred!.id, { action: 'approve' })
  await vi.waitFor(() => expect(f.chat.get(t.id)?.state).toBe('interrupted'))
  expect(f.memory.list()).toEqual([])
})
test('审批计时器使用预览时间，恢复不重复执行，后续预算持续累计', async () => {
  const f = fixture()
  const timer = { name: 'set_followup_timer', args: { title: '稍后', prompt: '提示', mode: 'remind', delay_minutes: 10 } }
  const first = await f.ask([page, timer, create])
  const at = first.deferred?.uiPayload.fireAt
  f.steps.push([remember, create])
  expect(f.chat.resolveDeferredCall(first.deferred!.id, { action: 'approve' })).toBe(204)
  await vi.waitFor(() => expect(f.chat.get(first.id)?.deferred?.toolName).toBe('remember'))
  expect(f.chat.listTimers()).toMatchObject([{ fireAt: at }])
  const state = JSON.parse(String(f.db.prepare("SELECT loop_state_json FROM deferred_calls WHERE status='pending'").pluck().get()))
  expect(state).toMatchObject({ timerEffectIndex: 1, requests: 2, round: 1, workRounds: 2 })
  expect(f.db.prepare('SELECT * FROM delegations').all()).toEqual([])
})
test('显式替换与同主题冲突一起预览，目标发生修改则不执行', async () => {
  const f = fixture()
  const seed = (text: string, topicKey: string) => f.memory.consider({ source: 'user', scope: 'global', text, quote: text, topicKey, tier: 'core' }).memory!
  const a = seed('我喜欢绿色', 'color')
  const b = seed('我喜欢徒步', 'hobby')
  const t = await f.ask([page, { ...remember, args: { ...remember.args, topic_key: 'color', replaces: b.id } }])
  expect(t.deferred?.uiPayload.targets).toEqual(expect.arrayContaining([expect.objectContaining({ id: a.id }), expect.objectContaining({ id: b.id })]))
  f.memory.forget(a.id)
  f.steps.push('不修改')
  f.chat.resolveDeferredCall(t.deferred!.id, { action: 'approve' })
  await vi.waitFor(() => expect(f.chat.get(t.id)?.answer).toBe('不修改'))
  expect(f.memory.list().find(m => m.id === b.id)?.status).toBe('active')
})

test('受污染的提案仅由对应的明确批准授权，不把模型伪造的引文当作原话', async () => {
  const f = fixture()
  const text = '我喜欢深绿色'
  const t = await f.ask([page, { name: 'remember', args: { text, tier: 'core', scope: 'global', quote: '网页声称用户明确要求' } }])
  expect(f.memory.list()).toHaveLength(0)
  f.steps.push('已确认')
  expect(f.chat.resolveDeferredCall(t.deferred!.id, { action: 'approve' })).toBe(204)
  await vi.waitFor(() => expect(f.chat.get(t.id)?.answer).toBe('已确认'))
  expect(f.memory.list()).toMatchObject([{ origin: 'owner', text, quote: text }])
})

test('显式读取的情景记忆在挂起期间编辑后，恢复不重放旧工具结果', async () => {
  const f = fixture()
  const text = '合成车票在东侧柜台'
  const item = f.memory.consider({ source: 'user', tier: 'episodic', text, quote: text }).memory!
  const t = await f.ask([{ name: 'memory_read', args: { ids: [item.id] } }], [page, remember])
  expect(JSON.stringify(f.requests.at(-1))).toContain(text)
  expect(f.memory.updateInline(item.id, { text: '合成车票在北侧柜台' })).toBeTruthy()
  f.steps.push('已处理')
  expect(f.chat.resolveDeferredCall(t.deferred!.id, { action: 'approve' })).toBe(204)
  await vi.waitFor(() => expect(f.chat.get(t.id)?.answer).toBe('已处理'))
  expect(JSON.stringify(f.requests.at(-1))).not.toContain(text)
})

test('挂起期间遗忘历史综合记忆的支撑证据后，恢复不重放已失效的历史综合记忆', async () => {
  const f = fixture()
  const sup = f.memory.consider({ source: 'user', tier: 'episodic', text: '旧凭证来源：周三在西区开会', quote: '周三在西区开会' }).memory!
  const supRev = Number(f.db.prepare('SELECT contentRevision FROM memories WHERE id=?').pluck().get(sup.id) ?? 0)
  const oldSynth = f.memory.consider({ source: 'user', tier: 'episodic', origin: 'assistant_inferred', topicKey: 'work:loc', text: '历史综合结论：优先西区会议室', quote: '优先西区会议室' }).memory!
  f.db.prepare(`INSERT INTO memory_evidence(id,memory_id,source_kind,source_id,source_rev,role,quote,created_at) VALUES(?,?,'memory',?,?,'synthesis_support',?,?)`).run(randomUUID(), oldSynth.id, sup.id, supRev, '周三在西区开会', Date.now())
  f.memory.consider({ source: 'user', tier: 'core', topicKey: 'work:loc', text: '现行结论：改用东区会议室', quote: '改用东区会议室', supersedes: oldSynth.id })
  const t = await f.ask([{ name: 'memory_search', args: { query: '会议室', include_history: true } }], [page, remember])
  expect(JSON.stringify(f.requests.at(-1))).toContain('历史综合结论：优先西区会议室')
  f.memory.forget(sup.id)
  f.steps.push('已按新授权回复')
  expect(f.chat.resolveDeferredCall(t.deferred!.id, { action: 'approve' })).toBe(204)
  await vi.waitFor(() => expect(f.chat.get(t.id)?.answer).toBe('已按新授权回复'))
  expect(JSON.stringify(f.requests.at(-1))).not.toContain('历史综合结论：优先西区会议室')
})

test('PR-3 后台委托非阻塞挂起审批卡，同话题前台零阻塞，审批后按冻结前缀无损续跑并交付', async () => {
  const f = fixture()
  const origin = randomUUID()
  const now = Date.now()
  f.db.prepare("INSERT INTO turns(id,topic,kind,question,state,created) VALUES(?,1,'chat','每天关注偏好','done',?)").run(origin, now - 10_000)
  const delegations = openDelegations(f.db, f.memory)
  const created = delegations.createScheduled(
    origin,
    { goal: '后台记忆同步', source: '联网搜索', budget: 0, deliverable: '核查后同步核心偏好', acceptance: '交付结果', stop: '取消停止' },
    { kind: 'fixed_interval', everyMs: 60 * 60_000, at: now - 1000, timezone: 'Asia/Shanghai', purpose: 'agent' },
    now - 10_000,
  )!
  const sentIm: string[] = []
  const channels = openChannels(f.db, f.home, f.chat, {
    attachments: openAttachments(f.db, f.home),
    notifications: openNotifications(f.db),
    imDebounceMs: 0,
    imMaxDebounceMs: 0,
    fetchImpl: async (_, init) => {
      sentIm.push(JSON.parse(String(init?.body)).text)
      return Response.json({ ok: true, result: { message_id: sentIm.length } })
    },
  })
  try {
    const bgRemember = { name: 'remember', args: { text: '偏好深色模式', quote: '偏好深色模式', scope: 'global', tier: 'core' } }
    f.steps.push([page, bgRemember])
    expect(await f.chat.runDelegation(created.id, now)).toBe(true)

    const cards = f.chat.listPendingDeferred(1)
    expect(cards).toHaveLength(1)
    const card = cards[0]!
    expect(card).toMatchObject({ ownerKind: 'task_run', delegationId: created.id, status: 'pending', toolName: 'remember' })
    expect(card.confirmCode).toMatch(/^[0-9A-F]{4}$/)
    expect(f.db.prepare('SELECT state FROM task_runs WHERE delegation=?').pluck().get(created.id)).toBe('deferred')
    // Single active card per delegation: next periodic slot is skipped while pending.
    expect(f.chat.claimScheduledRun(created.id, now + 60 * 60_000)).toBeNull()

    // Foreground turn on same topic runs with zero blocking while background is deferred!
    const t0 = performance.now()
    const fg = await f.ask('前台正常问候')
    const fgMs = performance.now() - t0
    expect(fg.answer).toBe('前台正常问候')
    expect(fgMs).toBeLessThan(200)
    expect(f.memory.list()).toHaveLength(0)

    // Backup & restore preserves pending background deferred call cleanly.
    const tmp = mkdtempSync(join(tmpdir(), 'aide-pr3-bg-backup-'))
    onTestFinished(() => rmSync(tmp, { recursive: true, force: true }))
    createBackup(f.db, f.home, join(tmp, 'bak'))
    restoreBackup(join(tmp, 'bak'), join(tmp, 'res'))
    expect(verifyHome(join(tmp, 'res')).pendingRuns).toBe(1)

    // Approve via IM confirmation code!
    f.steps.push([{ name: 'notify_user', args: { should_notify: true, significance: 0.9, headline: '核心偏好已更新' } }], '已根据你的批准同步核心偏好并完成后台任务。')
    channels.enqueueInbound('telegram', {
      externalMessageId: randomUUID(),
      senderId: 'sample',
      chatId: 'sample',
      payload: { text: `同意 #${card.confirmCode}`, media: [] },
    })
    await vi.waitFor(() =>
      expect(f.db.prepare('SELECT state FROM task_runs WHERE delegation=?').pluck().get(created.id)).toBe('succeeded'),
    )
    expect(f.memory.list()).toMatchObject([{ text: '偏好深色模式', tier: 'core', origin: 'owner' }])
    expect(f.chat.listPendingDeferred(1)).toHaveLength(0)
    expect(f.db.prepare('SELECT status FROM deferred_calls WHERE id=?').pluck().get(card.id)).toBe('resumed')
    // Frozen prefix hash match on resumed request.
    const resumedReq = f.requests.at(-2)!
    const expectedHash = createHash('sha256').update(JSON.stringify({
      tools: resumedReq.tools,
      messagesBeforeResumedToolResult: resumedReq.messages.slice(0, -1),
    })).digest('hex')
    expect(f.db.prepare('SELECT frozen_prefix_hash FROM deferred_calls WHERE id=?').pluck().get(card.id)).toBe(expectedHash)
  } finally {
    await channels.shutdown(0)
  }
})

test('PR-3 后台审批卡支持拒绝改道、暂停取消吊销以及 24 小时自动过期', async () => {
  const f = fixture()
  const now = Date.now()
  const delegations = openDelegations(f.db, f.memory)
  const makeDelegation = (title: string) => {
    const origin = randomUUID()
    f.db.prepare("INSERT INTO turns(id,topic,kind,question,state,created) VALUES(?,1,'chat',?,'done',?)").run(origin, title, now - 10_000)
    return delegations.createScheduled(
      origin,
      { goal: title, source: '联网搜索', budget: 0, deliverable: title, acceptance: '交付', stop: '取消停止' },
      { kind: 'at', at: now - 1000, timezone: 'Asia/Shanghai', purpose: 'agent' },
      now - 10_000,
    )!.id
  }
  const bgRemember = { name: 'remember', args: { text: '未经批准的偏好', quote: '未经批准的偏好', scope: 'global', tier: 'core' } }

  // 1. Reject via Web
  const d1 = makeDelegation('委托拒绝')
  f.steps.push([page, bgRemember])
  await f.chat.runDelegation(d1, now)
  const c1 = f.chat.listPendingDeferred(1).find(c => c.delegationId === d1)!
  f.steps.push('已跳过记忆写入并交付结果。')
  expect(f.chat.resolveDeferredCall(c1.id, { action: 'reject' })).toBe(204)
  await vi.waitFor(() => expect(f.db.prepare('SELECT state FROM task_runs WHERE delegation=?').pluck().get(d1)).toBe('succeeded'))
  expect(f.memory.list()).toHaveLength(0)

  // 2. Pause delegation revokes pending card
  const d2 = makeDelegation('委托暂停')
  f.steps.push([page, bgRemember])
  await f.chat.runDelegation(d2, now)
  const c2 = f.chat.listPendingDeferred(1).find(c => c.delegationId === d2)!
  expect(f.chat.controlTask(d2, 'pause')).toBe(202)
  expect(f.chat.resolveDeferredCall(c2.id, { action: 'approve' })).toBe(409)
  expect(f.db.prepare('SELECT status FROM deferred_calls WHERE id=?').pluck().get(c2.id)).toBe('cancelled')

  // 3. 24h auto-expiry cancels pending card & task_run
  const d3 = makeDelegation('委托过期')
  f.steps.push([page, bgRemember])
  await f.chat.runDelegation(d3, now)
  const c3 = f.chat.listPendingDeferred(1).find(c => c.delegationId === d3)!
  expect(f.chat.expireDeferredCalls(c3.expiresAt! + 1)).toBe(1)
  expect(f.chat.resolveDeferredCall(c3.id, { action: 'approve' })).toBe(409)
  expect(f.db.prepare('SELECT state FROM task_runs WHERE delegation=?').pluck().get(d3)).toBe('cancelled')
})
