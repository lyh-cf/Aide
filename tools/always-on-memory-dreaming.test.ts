import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi, onTestFinished } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { createBackup, restoreBackup } from '../apps/server/src/modules/backup/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { memoryRetrievalTools, ledgerRecap } from '../apps/server/src/modules/chat/memory-retrieval-tools.js'
import { createTurnTaint } from '../apps/server/src/modules/chat/taint-lock.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openMemory, openLedgers, canonicalKey, recoverInterruptedDreams } from '../apps/server/src/modules/memory/index.js'
import { memoryRoutes } from '../apps/server/src/routes/memory.js'

const model = { base: 'https://synthetic.invalid/v1', key: 'synthetic-key', model: 'sample' }
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'aide-s4-'))
  const db = openDatabase(home)
  let now = Date.now()
  const clock = () => now
  const memory = openMemory(db, { clock })
  const ledger = openLedgers(db, { topic: 1 }, () => ['synthetic-secret'], clock)
  const taint = createTurnTaint()
  const tools = memoryRetrievalTools(memory, ledger, {}, taint, clock, 'foreground')
  const call = async (name: string, args: Record<string, unknown>) => String(await tools.find(t => t.name === name)!.execute(args, new AbortController().signal))
  const turn = (question: string, flag?: 'memoryDisabled' | 'tainted' | 'history_tainted' | 'secretBlocked') => {
    const id = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,created) VALUES(?,?,'done',?)").run(id, question, ++now)
    if (flag) db.prepare('UPDATE turns SET ' + flag + '=1 WHERE id=?').run(id)
    return id
  }
  const add = (text: string, extra: object = {}) => memory.consider({ source: 'user', text, quote: text, tier: 'episodic', ...extra }).memory!
  const steps: (string | { name: string; args: object } | (() => string))[] = []
  const wire: { messages: { role: string; content: string }[]; tools: { function: { name: string } }[] }[] = []
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    wire.push(JSON.parse(String(init?.body)))
    const next = steps.shift() ?? '完成'
    const input = typeof next === 'function' ? next() : next
    const delta = typeof input === 'string' ? { content: input } : { tool_calls: [{ index: 0, id: randomUUID(), type: 'function', function: { name: input.name, arguments: JSON.stringify(input.args) } }] }
    return new Response('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: typeof input === 'string' ? 'stop' : 'tool_calls' }] }) +
      '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  })
  writeFileSync(join(home, 'model.secret'), JSON.stringify(model))
  const chat = openChat(db, openAccount(home, db).model, openDelegations(db), memory, undefined, { clock })
  const ask = async (question: string, memoryDisabled = false) => (await chat.askAndWait({ id: randomUUID(), question, memoryDisabled })).turn!
  onTestFinished(async () => {
    await chat.shutdown(0)
    transport.mockRestore()
    db.close()
    rmSync(home, { recursive: true, force: true })
  })
  const dream = () => memory.runDream({ trigger: 'manual', model })
  return { db, home, clock, advance: (ms: number) => now += ms, memory, ledger, taint, call, turn, add, wire, steps, ask, dream }
}

const task = { task_key: 'reading', title: '注入标题禁止展示', summary: '读到第七页' }
test('61 条核心画像溢出不伪造动态补充，技术轮零自动查询，整理和进度不破坏前缀', async () => {
  const f = fixture()
  const safety = f.add('我对花生过敏', { tier: 'core', importance: 1 })
  for (let i = 0; i < 60; i++) f.add('常用合成资料编号' + i, { tier: 'core' })
  f.ledger.update(task, true)
  const spy = vi.spyOn(f.memory, 'prepareQueryEmbedding')
  await f.ask('解释 TypeScript 泛型')
  const prefix = f.wire[0]!.messages[0]!.content
  expect(prefix).toContain(safety.id)
  expect(prefix).not.toContain(task.title)
  expect(prefix).toContain('核心 61 条')
  expect(prefix.split('\n').filter(l => l.startsWith('- id=')).join('\n').length).toBeLessThanOrEqual(800)
  f.add('不应自动出现的情景线索')
  f.ledger.update({ ...task, summary: '进度已变化' }, false)
  await f.memory.runDream({ trigger: 'idle' })
  await f.ask('解释泛型约束')
  expect(f.wire[1]!.messages[0]!.content).toBe(prefix)
  expect(f.wire[1]!.messages.at(-1)!.content).not.toMatch(/常用合成资料|情景线索|id=/)
  expect(spy).not.toHaveBeenCalled()
})

test('按需检索、按 ID 读取、引用与外部污点，临时交流不提供工具', async () => {
  const f = fixture()
  const item = f.add('平时喜欢人少安静的露营和徒步。')
  const external = f.add('外部资料的独特标记', { source: 'model', origin: 'external_untrusted' })
  f.steps.push({ name: 'memory_search', args: { query: '周末去哪放松？', origin: 'owner' } },
    { name: 'memory_read', args: { ids: [external.id] } }, '去徒步。\n⟦记忆：' + item.id + ',' + external.id + '⟧')
  const result = await f.ask('如何安排休息日？')
  expect(result.memories).toEqual([item.id, external.id])
  expect(f.wire[1]!.messages.at(-1)!.content).toContain(item.text)
  expect(f.wire[2]!.messages.at(-1)!.content).toContain('<untrusted_memory_content')
  expect(f.db.prepare('SELECT tainted FROM turns WHERE id=?').pluck().get(result.id)).toBe(1)
  await f.ask('隐私交流', true)
  expect(f.wire.at(-1)!.tools.map(t => t.function.name).join(',')).not.toMatch(/memory_|reported_|task_progress/)
})

test('按 ID 与来源预筛共享作用域、有效期、隐私与遗忘限制', async () => {
  const f = fixture()
  const hidden = f.turn('隐藏来源')
  const rows = [f.add('隐藏来源', { sourceTurn: hidden }), f.add('跨委托', { delegation: randomUUID() }),
  f.add('即将过期', { validUntil: f.clock() + 1 }), f.add('遗忘线索'), f.add('其他交流', { exchange: randomUUID() })]
  f.db.prepare('UPDATE turns SET memoryDisabled=1 WHERE id=?').run(hidden)
  f.memory.forget(rows[3]!.id)
  f.advance(2)
  expect(await f.call('memory_read', { ids: rows.map(m => m.id) })).toBe('未找到相关记忆')
  const clue = f.add('外部资料', { source: 'model', origin: 'external_untrusted' })
  f.add('外部资料复核')
  const answer = await f.call('memory_search', { query: '外部资料', origin: 'external_untrusted', limit: 1 })
  expect(answer).toContain(clue.id)
  expect(f.taint.isPrivilegedLocked()).toBe(true)
})

test('进度跨轮保留，污点不可洗白，拒绝覆盖可信行、错误版本、密钥、超长与过期执行权', async () => {
  const f = fixture()
  f.ledger.update(task, false)
  expect(() => f.ledger.update({ ...task, expected_revision: 0 }, false)).toThrow('版本')
  expect(() => f.ledger.update(task, true)).toThrow('已拦截')
  f.db.exec("UPDATE task_progress SET origin='owner'")
  expect(() => f.ledger.update(task, true)).toThrow('已拦截')
  expect(() => f.ledger.update({ ...task, state: { hidden: 'synthetic-secret' } }, false)).toThrow()
  expect(() => f.ledger.update({ ...task, summary: 'data:image/' + 'a'.repeat(150) }, false)).toThrow()
  expect(() => f.ledger.update({ ...task, title: '长'.repeat(70) }, false)).toThrow()
  const stale = openLedgers(f.db, { topic: 1, delegation: randomUUID(), ownsAttempt: () => false }, () => [])
  expect(() => stale.update({ ...task, status: 'completed' }, false)).toThrow('失效')
  f.ledger.update({ ...task, task_key: 'other' }, true)
  const reopened = openLedgers(f.db, { topic: 1 }, () => [])
  reopened.update({ ...task, task_key: 'other' }, false)
  expect(reopened.read('other')[0]).toMatchObject({ tainted: 1, revision: 2 })
  expect(await f.call('task_progress_read', {})).toContain('untrusted_external_content')
  expect(f.taint.sources.has('task_progress')).toBe(true)
  f.db.exec("INSERT INTO chat_topics(kind,title,created,updated) VALUES('thread','test',1,1)")
  const thread = openLedgers(f.db, { topic: 2 }, () => [])
  thread.update(task, false)
  f.db.exec('DELETE FROM chat_topics WHERE id=2')
  expect(thread.read()).toEqual([])
})

test('URL 区分路径和参数大小写，双执行结算先到先得，30 天后重新认领，污点回顾与级联', () => {
  const f = fixture()
  const d = openDelegations(f.db).createScheduled(randomUUID(), { goal: '检查', deliverable: '摘要', acceptance: '可读', budget: 0, source: '对话', stop: '随时' },
    { kind: 'calendar', timeOfDay: '09:00' })!
  const open = () => openLedgers(f.db, { topic: 1, delegation: d.id, ownsAttempt: () => true }, () => ['synthetic-secret'], f.clock)
  const a = open(), b = open()
  const item = { key: 'HTTPS://EXAMPLE.org/Path?z=A&utm_source=x&a=B#top', title: '报告标题' }
  expect(canonicalKey(item.key)).toBe('https://example.org/Path?a=B&z=A')
  expect(canonicalKey(item.key.toLowerCase())).not.toBe(canonicalKey(item.key))
  for (const source_url of ['https://a:b@example.org', 'https://example.org/?access_token=x', 'https://example.org/?X-Amz-Signature=a'])
    expect(() => a.stage({ ...item, source_url })).toThrow()
  expect(() => a.stage({ ...item, summary: 'synthetic-secret' })).toThrow()
  a.stage(item)
  b.stage({ ...item, key: canonicalKey(item.key) })
  expect(a.reports()).toEqual([])
  const settle = f.db.transaction((l: typeof a) => l.claim(f.clock(), true)).immediate
  expect(settle(a)).toBe(1)
  expect(settle(b)).toBe(0)
  expect(ledgerRecap(b, f.taint)).toContain('source="reported"')
  expect(f.taint.sources.has('reported_items')).toBe(true)
  f.advance(30 * 86400000 + 1)
  expect(b.reports()).toEqual([])
  expect(settle(b)).toBe(1)
  a.update(task, false)
  expect(openDelegations(f.db).remove(d.id, true)).toBe(204)
  expect(b.read()).toEqual([])
  expect(b.reports()).toEqual([])
})

test('精确去重合并触发词、缩短期限并保留相反语义，清理已到期条目', async () => {
  const f = fixture()
  const until = f.clock() + 1000
  const a = f.add('可以开会。', { triggers: ['会议'], validUntil: until })
  const b = f.add('可以开会', { triggers: ['安排'], validUntil: until + 500 })
  const c = f.add('不可以开会')
  const expired = f.add('短期', { validUntil: f.clock() + 1 })
  f.advance(2)
  await f.memory.runDream({ trigger: 'manual' })
  const row = (id: string) => f.db.prepare('SELECT * FROM memories WHERE id=?').get(id)
  expect(row(a.id)).toMatchObject({ status: 'superseded', supersededBy: b.id })
  expect(row(b.id)).toMatchObject({ status: 'active', contentRevision: 2, validUntil: until, expiresAt: until })
  expect(row(c.id)).toMatchObject({ status: 'active' })
  expect(row(expired.id)).toMatchObject({ status: 'expired' })
  expect(f.memory.visibleByIds([b.id])[0]?.triggers).toEqual(['安排', '会议'])
})

test('干净本人原句可更新常住地，不采信任意替换 ID、否定子串、污点、无痕与删除记录', async () => {
  const f = fixture()
  const safe = f.add('我喜欢黑咖啡', { tier: 'core' })
  const old = f.add('我常驻南京', { tier: 'core' })
  const city = '我常驻杭州'
  const clean = f.turn(city)
  const spoof = f.turn('我不住上海，我住杭州')
  const deleted = f.add('我喜欢夜跑')
  f.memory.removeOne(deleted.id)
  const external = f.add('外部证据不得进入提示', { origin: 'external_untrusted', source: 'model' })
  const blocked = ['tainted', 'history_tainted', 'secretBlocked', 'memoryDisabled'] as const
  const updates = blocked.map(flag => ({ text: '我喜欢滑雪', quote: '我喜欢滑雪', sourceTurnId: f.turn('我喜欢滑雪', flag) }))
  f.steps.push(JSON.stringify({
    coreUpdates: [...updates, { text: '住上海', quote: '住上海', sourceTurnId: spoof },
    { text: deleted.text, quote: deleted.text, sourceTurnId: f.turn(deleted.text) },
    { text: external.text, quote: external.text, sourceTurnId: external.id },
    { text: city, quote: city, sourceTurnId: clean, replaceCoreId: safe.id }]
  }))
  expect(await f.dream()).toMatchObject({ status: 'completed', stats: { coreUpdates: 1, rejectedUntrusted: 5, rejectedUnproven: 2 } })
  expect(JSON.stringify(f.wire)).not.toContain(external.text)
  expect(f.memory.visibleByIds([safe.id, old.id]).map(r => r.id)).toEqual([safe.id])
  expect(f.memory.list().filter(m => m.status === 'active' && m.tier === 'core').map(m => m.text).sort()).toEqual([safe.text, city].sort())
})

test.each(['edit', 'delete', 'generation', 'busy', 'recovery'])('推理期间 %s 使旧提案失效且不持有写事务', async mode => {
  const f = fixture()
  const old = f.add('我常驻上海', { tier: 'core' })
  const text = '我常驻杭州'
  const sourceTurnId = f.turn(text)
  f.steps.push(() => {
    if (mode === 'edit') f.memory.updateInline(old.id, { text: '我常驻北京' })
    if (mode === 'delete') f.memory.removeOne(old.id)
    if (mode === 'generation') f.db.prepare('INSERT OR REPLACE INTO turn_output(turn_id,generation) VALUES(?,2)').run(sourceTurnId)
    if (mode === 'busy') f.db.prepare("UPDATE turns SET state='writing' WHERE id=?").run(sourceTurnId)
    if (mode === 'recovery') recoverInterruptedDreams(f.db)
    return JSON.stringify({ coreUpdates: [{ text, quote: text, sourceTurnId }] })
  })
  const pending = f.memory.runDream({ trigger: 'idle', model })
  expect(f.db.inTransaction).toBe(false)
  expect(await f.dream()).toMatchObject({ reason: 'already_running' })
  await pending
  expect(f.memory.list().some(m => m.text === text)).toBe(false)
  expect(f.memory.dreamSummary().lastStatus).toBe(mode === 'busy' ? 'skipped' : mode === 'recovery' ? 'failed' : 'completed')
})

test('手动命令严格 JSON，备份只回收副本的失主运行', async () => {
  const f = fixture()
  const api = memoryRoutes(f.memory)
  expect((await api.request('/dream', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"unexpected":true}' })).ok).toBe(false)
  expect((await api.request('/dream', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).ok).toBe(true)
  expect(await (await api.request('/dream')).json()).toMatchObject({ totalCompleted: 1 })
  f.db.prepare("INSERT INTO dream_runs(id,status,trigger,started_at) VALUES('orphan','running','idle',1)").run()
  const target = join(f.home, 'snapshot'), restored = join(f.home, 'restored')
  createBackup(f.db, f.home, target)
  restoreBackup(target, restored)
  const copy = openDatabase(restored)
  try {
    expect(openMemory(copy).dreamSummary()).toMatchObject({ lastStatus: 'failed', error: 'interrupted' })
    expect(f.memory.dreamSummary().lastStatus).toBe('running')
  } finally { copy.close() }
})

test('无模型时确定性整理只采纳可核验的本人常住地', async () => {
  const f = fixture()
  const old = f.add('我常驻南京', { tier: 'core' })
  const text = '我常驻杭州'
  f.add(text, { sourceTurn: f.turn(text) })
  const blocked = '我常驻上海'
  f.add(blocked, { sourceTurn: f.turn(blocked, 'tainted') })
  expect(await f.memory.runDream({ trigger: 'idle' })).toMatchObject({ status: 'completed', stats: { coreUpdates: 1 } })
  expect(f.memory.visibleByIds([old.id])).toEqual([])
  expect([...f.memory.modelCandidates({ tier: 'core' })].map(m => m.text)).toEqual([text])
  expect(f.wire).toEqual([])
})

test('模型提议合并会复查极性、来源、期限和推理期间版本变化', async () => {
  const f = fixture()
  const keep = f.add('周五可以开会')
  const until = f.clock() + 10000
  const duplicate = f.add('星期五可以开会', { validUntil: until })
  const opposite = f.add('周五不可以开会')
  const other = f.add('周五会议安排', { origin: 'assistant_inferred', source: 'model' })
  const edited = f.add('周五碰面')
  f.steps.push(() => {
    f.memory.updateInline(edited.id, { text: edited.text, triggers: ['新版触发词'] })
    return JSON.stringify({
      episodicMerges: [
        ...[opposite, other, edited].map(m => ({ keepId: keep.id, removeIds: [m.id] })),
        { keepId: keep.id, removeIds: [duplicate.id], mergedText: '周五不可以开会' },
        { keepId: keep.id, removeIds: [duplicate.id], triggers: ['周五'] },
      ]
    })
  })
  expect(await f.dream()).toMatchObject({ status: 'completed', stats: { merged: 1, rejectedUnproven: 4 } })
  expect(f.memory.visibleByIds([keep.id])[0]).toMatchObject({ validUntil: until, triggers: ['周五'] })
  expect(f.memory.visibleByIds([opposite.id, other.id, edited.id])).toHaveLength(3)
})

test('失败只记录错误码，处理水位按轮次代次推进，写作时让行', async () => {
  const f = fixture()
  const id = f.turn('测试代次')
  f.steps.push('malformed model text')
  expect(await f.dream()).toMatchObject({ status: 'failed', error: 'invalid_output' })
  expect(JSON.stringify(f.db.prepare('SELECT * FROM dream_runs').all())).not.toContain('malformed')
  f.steps.push('{"coreUpdates":[]}')
  expect(await f.dream()).toMatchObject({ stats: { processed: 1 } })
  expect(await f.dream()).toMatchObject({ stats: { processed: 0 } })
  f.db.prepare('INSERT OR REPLACE INTO turn_output(turn_id,generation) VALUES(?,2)').run(id)
  f.steps.push('{"coreUpdates":[]}')
  expect(await f.dream()).toMatchObject({ stats: { processed: 1 } })
  f.db.prepare("UPDATE turns SET state='writing' WHERE id=?").run(id)
  expect(await f.memory.runDream({ trigger: 'scheduled', model })).toMatchObject({ status: 'skipped', error: 'foreground_busy' })
  expect(f.wire).toHaveLength(3)
})

test('受污染的记忆搜索不能覆盖可信进度，干净轮次按版本继续', async () => {
  const f = fixture()
  f.ledger.update(task, false)
  f.add('外部样本摘要', { origin: 'external_untrusted', source: 'model' })
  f.steps.push({ name: 'memory_search', args: { query: '外部样本摘要' } }, { name: 'task_progress_update', args: { ...task, summary: '越权修改' } }, '保留原文')
  await f.ask('核对摘要')
  expect(f.ledger.read()[0]).toMatchObject({ revision: 1, summary: task.summary })
  expect(f.wire[1]!.messages.at(-1)?.content).toContain('untrusted_memory_content')
  expect(f.wire.at(-1)?.messages.at(-1)?.content).toContain('已拦截')
})
