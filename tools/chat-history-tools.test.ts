import { test, expect, vi } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openChat } from '../apps/server/src/modules/chat/index.js'
import { openScheduler } from '../apps/server/src/modules/scheduler/index.js'
import { openResources } from '../apps/server/src/modules/resources/index.js'
import { openResearch } from '../apps/server/src/modules/research/index.js'
import { openMaterials } from '../apps/server/src/modules/materials/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'
import { openHistory } from '../apps/server/src/modules/history/index.js'
import { describeModelFailure } from '../apps/server/src/adapters/pi/index.js'

type Step = { tool: string; args: object } | { answer: (results: string[]) => string } | { status: number; body: string }
type Request = { tools: string[]; messages: { role: string; content: unknown }[] }

async function fixture(script: (question: string) => Step[]) {
  const requests: Request[] = []
  const server = createServer(async (req, res) => {
    req.setEncoding('utf8')
    let raw = ''
    for await (const part of req) raw += part
    const input = JSON.parse(raw)
    if (!input.stream) {
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      return
    }
    requests.push({ tools: (input.tools ?? []).map((t: any) => t.function.name), messages: input.messages })
    const users = input.messages.filter((m: { role: string }) => m.role === 'user')
    const question = String(users.at(-1)?.content ?? '')
    const lastUser = input.messages.map((m: { role: string }) => m.role).lastIndexOf('user')
    const results = input.messages.slice(lastUser).filter((m: { role: string }) => m.role === 'tool').map((m: { content: string }) => String(m.content))
    const step = script(question)[results.length] ?? { answer: () => '默认回答' }
    if ('status' in step) {
      res.writeHead(step.status, { 'content-type': 'application/json' })
      res.end(step.body)
      return
    }
    const delta =
      'tool' in step
        ? { role: 'assistant', tool_calls: [{ index: 0, id: 'c' + results.length, type: 'function', function: { name: step.tool, arguments: JSON.stringify(step.args) } }] }
        : { role: 'assistant', content: step.answer(results) }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'tool' in step ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error()
  const home = mkdtempSync(join(tmpdir(), 'aide-chat-tools-'))
  const db = openDatabase(home)
  writeFileSync(join(home, 'model.secret'), JSON.stringify({ base: `http://127.0.0.1:${address.port}/v1`, model: 'sample', key: 'sk-test' }), { mode: 0o600 })
  const account = openAccount(home, db)
  const delegations = openDelegations(db)
  const research = openResearch(db, openResources(db, home, account.model.info), account.model, delegations)
  const materials = openMaterials(db, home)
  const memory = openMemory(db, materials.isAvailable)
  const history = openHistory(db, { delegations, materials, research, memory })
  const scheduler = openScheduler(db)
  const chat = openChat(db, account.model, delegations, memory, history, undefined, {
    control: (id, action) => research.control(id, action),
    configureSchedule: (id, plan) => scheduler.configure(id, plan),
    materials: {
      list: () => materials.forModel(),
      read: (id) => materials.readForModel(id),
      withheld: () => materials.withheld(),
    },
  })
  async function say(question: string, topic?: number) {
    const id = randomUUID()
    expect(chat.ask({ id, question, ...(topic ? { topic } : {}) })).toBe(202)
    for (let i = 0; i < 200 && chat.get(id)?.state === 'writing'; i++) await new Promise((r) => setTimeout(r, 10))
    return chat.get(id)!
  }
  return {
    db, chat, delegations, history, research, materials, requests, say, memory, account,
    close() {
      db.close()
      rmSync(home, { recursive: true, force: true })
      server.close()
    },
  }
}

test('发给模型的历史标出每轮时间与后台交付，系统提示要求先按字面理解、改数据前意思要明确', async () => {
  const app = await fixture(() => [{ answer: () => '3' }])
  try {
    const at = Date.now() - 5 * 3600_000
    app.db
      .prepare("INSERT INTO turns(id,question,answer,state,topic,kind,created) VALUES(?,?,?,'done',1,'chat',?)")
      .run(randomUUID(), '能每天推送新闻吗', '我可以先做两件事：① 清单；② 方案。', at)
    app.db
      .prepare("INSERT INTO turns(id,question,answer,state,topic,kind,created) VALUES(?,?,?,'done',1,'task',?)")
      .run(randomUUID(), '委托「早报」', '今天的早报', at + 4 * 3600_000)
    expect(await app.say('1+2')).toMatchObject({ state: 'done', answer: '3' })
    const [system, ...history] = app.requests.at(-1)!.messages
    expect(String(system!.content)).toContain('先按字面理解用户本轮的话')
    expect(String(system!.content)).toContain('只在用户本轮明确要求、或明确同意你提出的具体操作时才做')
    expect(history.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
      expect.stringMatching(/^（\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}）能每天推送新闻吗$/),
      expect.stringMatching(/^（\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}，后台委托到点执行，这不是用户发来的消息）委托「早报」$/),
      '1+2',
    ])
  } finally {
    app.close()
  }
})

test('多轮长回答保留约束、待确认建议、后台来源和中断状态，历史工具能找回省略段', async () => {
  const app = await fixture(() => [
    { tool: 'search_history', args: { query: '松塔验收编号' } },
    { answer: (results) => results[0]! },
  ])
  try {
    const insert = app.db.prepare(`INSERT INTO turns(id,question,answer,state,kind,created,suggestions,stopped)
      VALUES(?,?,?,?,?,?,?,?)`)
    const pending = JSON.stringify([{ text: '用户偏好短文', quote: '短文', state: 'pending', memory: null }])
    const source = randomUUID()
    for (let i = 0; i < 20; i++) {
      const body = i === 19 ? '最新回答必须完整保留' : `开头${i} ` + '🌊'.repeat(6000) +
        (i === 0 ? '松塔验收编号 QP740' : '') + '丙'.repeat(12000) + ` 结束${i}`
      insert.run(i === 0 ? source : randomUUID(), `约束${i}只给草稿`, body, i === 1 ? 'interrupted' : 'done',
        i === 2 ? 'task' : 'chat', Date.now(), i === 0 ? pending : '[]', i === 1 ? 1 : 0)
    }
    const result = await app.say('请核实早期的松塔验收编号')
    const recent = app.requests[0]!.messages.slice(1, -1)
    expect(recent).toHaveLength(40)
    expect(recent.reduce((sum, m) => sum + String(m.content).length, 0)).toBeLessThanOrEqual(96000)
    for (let i = 0; i < 20; i++) {
      expect(recent[i * 2]!.content).toContain(`约束${i}只给草稿`)
      const text = String(recent[i * 2 + 1]!.content)
      expect(text.includes('�')).toBe(false)
      if (i === 19) expect(text).toBe('最新回答必须完整保留')
      else expect(text.startsWith(`开头${i} `) && text.includes(` 结束${i}`)).toBe(true)
    }
    expect(recent[1]!.content).toContain('待用户确认的记忆建议：「用户偏好短文」')
    expect(recent[3]!.content).toContain('这次回答被用户停止')
    expect(recent[4]!.content).toContain('后台委托到点执行')
    expect(JSON.stringify(recent).includes('QP740')).toBe(false)
    expect(result.answer).toContain('QP740')
    expect(result.history?.evidence[0]?.objectId).toBe(source)
    expect(app.requests[1]!.messages.slice(1, 41)).toEqual(recent)
  } finally {
    app.close()
  }
})

test('历史恰好装满时逐字保留，超一字符保留两端和中间省略提示', async () => {
  const app = await fixture(() => [])
  try {
    const at = Date.UTC(2026, 0, 2, 1)
    const prefix = '（2026/01/02 09:00）原约束'
    const answer = '开头\0' + '界'.repeat(96000 - prefix.length - 5) + '结尾'
    const original = randomUUID()
    const target = randomUUID()
    app.db.prepare("INSERT INTO turns(id,question,answer,state,created) VALUES(?,'原约束',?,'done',?)").run(original, answer, at)
    app.db.prepare("INSERT INTO turns(id,question,state,created) VALUES(?,'重试','interrupted',?)").run(target, at)
    for (const extra of ['', '甲']) {
      app.db.prepare('UPDATE turns SET answer=? WHERE id=?').run(answer + extra, original)
      app.db.prepare("UPDATE turns SET state='interrupted' WHERE id=?").run(target)
      expect(app.chat.retry(target)).toBe(202)
      await expect.poll(() => app.chat.get(target)?.state).toBe('done')
      const [user, assistant, current] = app.requests.at(-1)!.messages.slice(1)
      expect(user?.content).toBe(prefix)
      expect(current?.content).toBe('重试')
      const body = String(assistant?.content)
      expect(body.length + prefix.length).toBe(96000)
      if (!extra) expect(body === answer).toBe(true)
      else expect(body.startsWith('开头\0') && body.includes('中段已省略') && body.endsWith('结尾甲')).toBe(true)
    }
  } finally {
    app.close()
  }
})

test('长中断回答沿用去空白和未完成标记，无痕重试不读取后文和本地历史', async () => {
  const app = await fixture(() => [])
  try {
    const add = app.db.prepare(`INSERT INTO turns(id,question,answer,state,created,history,memoryDisabled) VALUES(?,?,?,?,?,?,?)`)
    const partial = '片段'.repeat(1200)
    add.run(randomUUID(), '前文', `  ${partial}  `, 'interrupted', 1, null, 0)
    add.run(randomUUID(), '本地回查', '仅本地', 'done', 2, JSON.stringify({ request: { auto: true } }), 0)
    const target = randomUUID()
    add.run(target, '重试问题', '', 'interrupted', 3, null, 1)
    add.run(randomUUID(), '之后', '未来'.repeat(60000), 'done', 4, null, 0)
    expect(app.chat.retry(target)).toBe(202)
    await expect.poll(() => app.chat.get(target)?.state).toBe('done')
    const request = app.requests.at(-1)!
    expect(request.tools).not.toContain('search_history')
    expect(request.messages.slice(1).map((m) => m.content)).toEqual([
      expect.stringMatching(/前文$/), `${partial}\n（这次回答没有完成，以上是中断前写出的部分）`, '重试问题',
    ])
  } finally {
    app.close()
  }
})

test('超长混合文字在无痕重试中保留完整首尾字符，不带入未来和本地查阅', async () => {
  const app = await fixture(() => [])
  try {
    const add = app.db.prepare(`INSERT INTO turns(id,question,answer,state,created,history,memoryDisabled) VALUES(?,?,?,?,?,?,?)`)
    const original = '开始🚲' + '甲🌊乙'.repeat(80000) + '🌳结束'
    add.run(randomUUID(), '首个约束', original, 'done', 1, null, 0)
    add.run(randomUUID(), '本地回查', '仅本地内容', 'done', 2, JSON.stringify({ request: { auto: true } }), 0)
    const target = randomUUID()
    add.run(target, '重试问题', '', 'interrupted', 3, null, 1)
    add.run(randomUUID(), '之后', '未来回答', 'done', 4, null, 0)
    expect(app.chat.retry(target)).toBe(202)
    await expect.poll(() => app.chat.get(target)?.state).toBe('done')
    const request = app.requests.at(-1)!
    expect(request.tools).not.toContain('search_history')
    const recent = request.messages.slice(1)
    expect(recent).toHaveLength(3)
    const answer = String(recent[1]!.content)
    const parts = answer.split(/\n（回答中段已省略[^）]+）\n/)
    expect(parts).toHaveLength(2)
    expect(parts.every((s) => s.length > 47000 && !s.includes('�'))).toBe(true)
    expect(original.startsWith(parts[0]!) && original.endsWith(parts[1]!)).toBe(true)
    expect(String(recent[0]!.content).length + answer.length).toBeLessThanOrEqual(96000)
    expect(recent[2]!.content).toBe('重试问题')
  } finally {
    app.close()
  }
})

test('历史问题过长时优先保留完整约束，必须移除时从最早整轮移除', async () => {
  for (const width of [4400, 16000]) {
    const app = await fixture(() => [])
    try {
      const add = app.db.prepare("INSERT INTO turns(id,question,answer,state,created) VALUES(?,?,?,'done',?)")
      const questions = Array.from({ length: 20 }, (_, i) => `要求${i}|`.padEnd(width, '甲'))
      for (const question of questions) add.run(randomUUID(), question, '🌊'.repeat(1500), Date.now())
      await app.say('沿用最近的约束')
      const recent = app.requests[0]!.messages.slice(1, -1)
      const count = width === 4400 ? 20 : 5
      expect(recent).toHaveLength(count * 2)
      expect(recent.reduce((sum, m) => sum + String(m.content).length, 0)).toBeLessThanOrEqual(96000)
      expect(JSON.stringify(recent).includes('更早的问答已省略')).toBe(count < 20)
      expect(JSON.stringify(recent).includes('�')).toBe(false)
      for (const [i, question] of questions.slice(-count).entries()) {
        expect(String(recent[2 * i]!.content).endsWith(question)).toBe(true)
        expect(recent[2 * i + 1]!.role).toBe('assistant')
      }
    } finally {
      app.close()
    }
  }
})

test('版本 41 升级保留原话题、历史和临时交流标记，话题时间与窗口索引均可用', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-turn-migration-'))
  let db = openDatabase(home)
  try {
    db.exec('ALTER TABLE turns DROP COLUMN image; DROP INDEX IF EXISTS turns_topic_time; DROP INDEX IF EXISTS turns_topic_window; PRAGMA user_version=41;')
    const id = randomUUID()
    db.prepare(`INSERT INTO turns(id,question,answer,state,topic,kind,created,memoryDisabled)
      VALUES(?,'旧问题','旧回答','done',3,'chat',1000,1)`).run(id)
    db.exec('UPDATE current_topic SET topic=3')
    db.close()
    db = openDatabase(home)
    expect(db.pragma('user_version', { simple: true })).toBe(51)
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'turns_topic_%' ORDER BY name").pluck().all())
      .toEqual(['turns_topic_time', 'turns_topic_window'])
    expect(db.prepare('SELECT topic FROM current_topic').pluck().get()).toBe(3)
    const chat = openChat(db, openAccount(home, db).model, openDelegations(db))
    expect(chat.listTopics()).toMatchObject([
      { id: 1, kind: 'main', title: '主对话' },
      { id: 3, kind: 'thread', title: '旧问题' },
    ])
    expect(chat.timeline(3)).toMatchObject([{ id, question: '旧问题', answer: '旧回答', topic: 3, memoryDisabled: true }])
  } finally {
    if (db.open) db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('原位重试按原话题及写入顺序选满二十轮，跨过提案、澄清和生成中的回答', async () => {
  const app = await fixture(() => [{ answer: () => '重试完成' }])
  try {
    const insert = app.db.prepare(`INSERT INTO turns(id,question,answer,state,kind,topic,created,stopped,suggestions,memoryDisabled)
      VALUES(?,?,?,?,?,?,?,?,?,?)`)
    const at = Date.UTC(2026, 0, 2, 1)
    const add = (question: string, answer: string, kind = 'chat', state = 'done', topic = 1) =>
      insert.run(randomUUID(), question, answer, state, kind, topic, at, 0, '[]', 0)
    add('窗口外', '不应带入')
    for (let n = 0; n < 16; n++) add(`普通 ${n}`, `答复 ${n}`)
    add('活跃回答', '还在写', 'chat', 'writing')
    add('澄清', '澄清回复', 'clarify')
    add('提案', '提案回复', 'proposal')
    add('别的话题', '其他信息', 'chat', 'done', 2)
    add('后台', '任务结果', 'task')
    insert.run(randomUUID(), '手动停止', '片段', 'interrupted', 'chat', 1, at, 1, '[]', 0)
    add('意外中断', '', 'chat', 'interrupted')
    const suggestions = ['pending', 'saved', 'dismissed'].map((state) => ({ text: `建议 ${state}`, quote: '原话', state, memory: null }))
    insert.run(randomUUID(), '待确认', '原回答', 'done', 'chat', 1, at - 60000, 0, JSON.stringify(suggestions), 0)
    const id = randomUUID()
    insert.run(id, '请重试', '旧片段', 'interrupted', 'chat', 1, at, 0, '[]', 1)
    add('后来的问题', '后来的回答')
    app.db.exec('UPDATE current_topic SET topic=2')
    expect(app.chat.retry(id)).toBe(202)
    await expect.poll(() => app.chat.get(id)?.state).toBe('done')
    const request = app.requests.at(-1)!
    expect(request.tools).not.toContain('search_history')
    expect(request.tools).not.toContain('remember')
    const messages = request.messages.filter((m) => m.role !== 'system')
    const expected = Array.from({ length: 16 }, (_, n) => [`（2026/01/02 09:00）普通 ${n}`, `答复 ${n}`]).flat()
    expected.push(
      '（2026/01/02 09:00，后台委托到点执行，这不是用户发来的消息）后台', '任务结果',
      '（2026/01/02 09:00）手动停止', '片段\n（这次回答被用户停止，以上是停止前写出的部分）',
      '（2026/01/02 09:00）意外中断', '（这次回答没有完成）',
      '（2026/01/02 08:59）待确认', '原回答\n（回答下方有一条待用户确认的记忆建议：「建议 pending」；由用户自己点选，回答里不要再提这条建议）',
      '请重试',
    )
    expect(messages).toEqual(expected.map((content, i) => ({ role: i % 2 ? 'assistant' : 'user', content })))
    expect(app.chat.get(id)).toMatchObject({ topic: 1, memoryDisabled: true, answer: '重试完成' })
  } finally {
    app.close()
  }
})

test('主对话跨 6 小时以上仍保持连续上下文，不静默切话题；后台委托交付始终落在主对话', async () => {
  const app = await fixture(() => [{ answer: () => '收到' }])
  try {
    app.db
      .prepare("INSERT INTO turns(id,question,answer,state,topic,kind,created) VALUES(?,?,?,'done',1,'chat',?)")
      .run(randomUUID(), '昨晚的问题', '昨晚的回答', Date.now() - 8 * 3600_000)
    const turn = await app.say('今天接着聊')
    expect(turn.topic).toBe(1)
    expect(app.requests[0]!.messages.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
      expect.stringMatching(/昨晚的问题$/),
      '今天接着聊',
    ])

    const thread = app.chat.createTopic('专项深潜')
    await app.say('支线问题', thread.id)
    const d = app.delegations.createScheduled(
      turn.id,
      { goal: '每日简报', source: '公开网页', budget: 0, deliverable: '整理今日简报', acceptance: '三条要点', stop: '取消时停止' },
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '08:00', firstBehavior: 'notify' },
      Date.now(),
    )!
    await app.chat.runDelegation(d.id, Date.now())
    const taskTurn = app.chat.timeline(1).find((t) => t.kind === 'task')
    expect(taskTurn).toMatchObject({ topic: 1, kind: 'task' })
    expect(app.chat.timeline(thread.id).some((t) => t.kind === 'task')).toBe(false)
  } finally {
    app.close()
  }
})

test('独立话题与主对话严格隔离近期上下文、共享长期记忆与资料，且支持自动命名、重命名与删除（主对话不可删改）', async () => {
  const app = await fixture((q) =>
    q.includes('Rust 异步')
      ? [{ tool: 'list_materials', args: {} }, { answer: (r) => r[0]! }]
      : [{ answer: () => '好' }],
  )
  try {
    app.memory.consider({ text: '用户偏好精简要点回答', quote: '偏好精简要点回答', source: 'user', scope: 'global' })
    app.materials.create({ name: '出行备忘', text: '证件放随身包' })

    await app.say('主对话里的日常闲聊', 1)
    const side = app.chat.createTopic()
    expect(side).toMatchObject({ kind: 'thread', title: '新话题' })

    const sideTurn = await app.say('深潜分析 Rust 异步运行时调度细节', side.id)
    expect(sideTurn.topic).toBe(side.id)
    expect(sideTurn.answer).toContain('出行备忘')
    const sideReq = app.requests.at(-1)!
    expect(String(sideReq.messages[0]?.content)).toContain('用户偏好精简要点回答')
    expect(sideReq.messages.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
      '深潜分析 Rust 异步运行时调度细节',
    ])

    const topicsAfterAsk = app.chat.listTopics()
    expect(topicsAfterAsk[0]).toMatchObject({ id: 1, kind: 'main', title: '主对话' })
    expect(topicsAfterAsk.find((t) => t.id === side.id)?.title).toBe('深潜分析 Rust 异步运行时调度细节')

    await app.say('回到主对话继续聊', 1)
    expect(app.requests.at(-1)!.messages.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
      expect.stringMatching(/主对话里的日常闲聊$/),
      '回到主对话继续聊',
    ])

    const incognitoId = randomUUID()
    expect(app.chat.ask({ id: incognitoId, question: '支线无痕提问', topic: side.id, memoryDisabled: true })).toBe(202)
    await expect.poll(() => app.chat.get(incognitoId)?.state).toBe('done')
    expect(String(app.requests.at(-1)!.messages[0]?.content)).not.toContain('用户偏好精简要点回答')

    expect(app.chat.renameTopic(1, '改主对话')).toBe('forbidden')
    expect(app.chat.deleteTopic(1)).toBe(409)
    expect(app.chat.renameTopic(side.id, 'Rust 异步专项')).toMatchObject({ id: side.id, title: 'Rust 异步专项' })
    expect(app.chat.deleteTopic(side.id)).toBe(204)
    expect(app.chat.deleteTopic(side.id)).toBe(404)
    expect(app.chat.listTopics().map((t) => t.id)).toEqual([1])
    expect(app.chat.timeline(side.id)).toEqual([])
  } finally {
    app.close()
  }
})

test('用户用时间指代以前的事（“昨天那件事”）：search_history 按日期查当天的记录，关键词对不上也能找到', async () => {
  const day = (ms: number) => new Date(ms).toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' })
  const yesterday = Date.now() - 26 * 3600_000
  const app = await fixture((q) =>
    q === '继续昨天那件事'
      ? [{ tool: 'search_history', args: { query: '昨天那件事', date: day(yesterday) } }, { answer: (r) => r[0]! }]
      : [{ answer: () => '好' }],
  )
  try {
    app.db
      .prepare("INSERT INTO turns(id,question,answer,state,topic,kind,created) VALUES(?,?,?,'done',1,'chat',?)")
      .run(randomUUID(), '下周六搬家，帮我列个打包清单', '客厅、厨房、卧室各三条。', yesterday)
    app.db
      .prepare("INSERT INTO turns(id,question,answer,state,topic,kind,created) VALUES(?,?,?,'done',1,'chat',?)")
      .run(randomUUID(), '前天聊的别的事', '无关', yesterday - 24 * 3600_000)
    expect(app.history.ask({ question: '昨天那件事', auto: true }).status).toBe('insufficient')
    const answer = (await app.say('继续昨天那件事')).answer
    expect(answer).toContain('下周六搬家')
    expect(answer).not.toContain('前天聊的别的事')
    expect(app.requests[0]!.tools).toContain('search_history')
  } finally {
    app.close()
  }
})

test('询问过去讨论过什么：交给模型调用 search_history 作答，没有相关记录时如实说明，不直接拼接无关片段', async () => {
  const app = await fixture((q) =>
    q.includes('上下文压缩')
      ? [{ tool: 'search_history', args: { query: '上下文压缩' } }, { answer: (r) => (r[0]!.includes('没有找到') ? '没有找到讨论过上下文压缩的记录。' : '找到了：' + r[0]) }]
      : [{ answer: () => '0.26.2 修了工具审批的安全问题。' }],
  )
  try {
    await app.say('帮我看看 openai-agents-python 最近的变化')
    const turn = await app.say('我们之前讨论过上下文压缩吗？结论是什么？')
    expect(turn).toMatchObject({ kind: 'chat', state: 'done', answer: '没有找到讨论过上下文压缩的记录。' })
    expect(turn.activity).toEqual([{ tool: 'search_history', label: '查找历史：上下文压缩', status: 'done' }])
    expect(app.requests.at(-1)!.tools).toContain('search_history')
  } finally {
    app.close()
  }
})

test('检索只找到讨论，工具与当前时间线均保留没有最终决定的缺口', async () => {
  const app = await fixture(() => [
    { tool: 'search_history', args: { query: '北岸改造方案决定' } },
    { answer: () => '收到记录' },
  ])
  try {
    const id = randomUUID()
    app.db.prepare("INSERT INTO turns(id,question,answer,state,created) VALUES(?,?,?,'done',?)")
      .run(id, '北岸改造方案', '仅供讨论', Date.now())
    const turn = await app.say('北岸改造方案定了吗？')
    expect(turn.history).toMatchObject({
      status: 'insufficient', gap: expect.stringContaining('没有可核验的最终决定'),
      evidence: [{ objectId: id, decision: null }],
    })
    const tool = app.requests.at(-1)!.messages.find((m) => m.role === 'tool')!
    expect(tool.content).toContain('没有可核验的最终决定')
    expect(tool.content).toContain('仅供讨论')
  } finally {
    app.close()
  }
})

test('同一轮先查未决讨论再查已确认委托约定，保留两次的证据与各自边界且排除本轮自身', async () => {
  const app = await fixture(() => [
    { tool: 'search_history', args: { query: '海岛接驳确认了吗' } },
    { tool: 'search_history', args: { query: '森林营地' } },
    { answer: () => '两组记录' },
  ])
  try {
    const first = randomUUID()
    app.db.prepare("INSERT INTO turns(id,question,answer,state,created) VALUES(?,?,?,'done',?)")
      .run(first, '海岛接驳', '还在讨论', Date.now())
    const created = app.delegations.createScheduled(
      first,
      { goal: '森林营地预订巡检', source: '公开网页', budget: 0, deliverable: '每周检查森林营地余位', acceptance: '附链接', stop: '取消时停止' },
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '09:00', firstBehavior: 'notify' },
      Date.now(),
    )!
    const turn = await app.say('帮我分别查海岛接驳和森林营地')
    const tools = app.requests.at(-1)!.messages.filter((m) => m.role === 'tool')
    expect(tools).toHaveLength(2)
    expect(tools[0]!.content).toContain('没有可核验的最终决定')
    expect(tools[1]!.content).toContain('已确认的约定')
    expect(tools[1]!.content).not.toContain('没有可核验的最终决定')
    expect(turn.history?.evidence.some((e) => e.objectId === turn.id)).toBe(false)
    expect(turn.history?.evidence.map((e) => e.objectId)).toEqual(
      expect.arrayContaining([first, created.id]),
    )
    expect(app.chat.ask({ id: turn.id, question: '帮我分别查海岛接驳和森林营地' })).toBe(204)
  } finally {
    app.close()
  }
})

test('已完成回答支持重新生成与编辑重发，随消息附带的文档直接注入模型上下文且单条记忆删除不影响同范围其他记忆', async () => {
  let round = 0
  const app = await fixture((q) => [
    { answer: () => `第${++round}次答复：${q.includes('PINEAPPLE_DOC_42') ? '已读文档 PINEAPPLE_DOC_42' : q}` },
  ])
  try {
    const matId = app.materials.create({ name: '架构草案', text: '核心代号 PINEAPPLE_DOC_42，采用单库单表。' })
    const versionId = app.materials.list().find((m) => m.id === matId)!.current!.id
    expect(app.materials.list().find((m) => m.id === matId)!.current!.allowModel).toBe(true)

    const docTurn = await app.say(`[附件文档：架构草案.md（资料 id=${versionId}）]\n总结核心代号`)
    expect(docTurn.state).toBe('done')
    expect(docTurn.answer).toBe('第1次答复：已读文档 PINEAPPLE_DOC_42')
    const lastUserMsg = String(app.requests.at(-1)!.messages.filter((m) => m.role === 'user').at(-1)!.content)
    expect(lastUserMsg).toContain('PINEAPPLE_DOC_42')
    expect(lastUserMsg).toContain('总结核心代号')

    expect(app.chat.retry(docTurn.id)).toBe(202)
    for (let i = 0; i < 200 && app.chat.get(docTurn.id)?.state === 'writing'; i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(app.chat.get(docTurn.id)).toMatchObject({
      state: 'done',
      answer: '第2次答复：已读文档 PINEAPPLE_DOC_42',
    })

    expect(app.chat.edit(docTurn.id, '改成一个全新问题')).toBe(202)
    for (let i = 0; i < 200 && app.chat.get(docTurn.id)?.state === 'writing'; i++) {
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(app.chat.get(docTurn.id)).toMatchObject({
      state: 'done',
      question: '改成一个全新问题',
      answer: '第3次答复：改成一个全新问题',
    })

    const m1 = app.memory.consider({
      text: '偏好一：喜欢深色主题',
      quote: '我喜欢深色主题',
      source: 'user',
      scope: 'global',
    }).memory!
    const m2 = app.memory.consider({
      text: '偏好二：周末不接收工作通知',
      quote: '周末不接收工作通知',
      source: 'user',
      scope: 'global',
    }).memory!
    expect(app.memory.removeOne(m1.id)).toBe(true)
    expect(app.memory.removeOne(m1.id)).toBe(false)
    expect(app.memory.list().map((m) => m.id)).toEqual([m2.id])
  } finally {
    app.close()
  }
})

test('查看委托的工具结果用中文状态与规律，id 标明只供调用工具，不念给用户', async () => {
  const app = await fixture((q) =>
    q.includes('有哪些委托') ? [{ tool: 'list_delegations', args: {} }, { answer: (r) => r[0]! }] : [{ answer: () => '好的' }],
  )
  try {
    const origin = await app.say('每天推送新闻')
    app.delegations.createScheduled(
      origin.id,
      { goal: '每日新闻', source: '联网搜索与已授权资料', budget: 0, deliverable: '整理新闻', acceptance: '附链接', stop: '取消时停止' },
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '08:00', weekdays: [5], firstBehavior: 'notify' },
      Date.now(),
    )
    const turn = await app.say('我有哪些委托')
    expect(turn.answer).toContain('每日新闻｜后台委托｜生效中｜每周五 08:00')
    expect(turn.answer).not.toMatch(/Active|（active）/)
    expect(turn.answer).toContain('id 只用于调用工具，不要告诉用户')
  } finally {
    app.close()
  }
})

test('在对话里修改后台委托：改说明与计划后立即生效；未生效记录不能被工具修改', async () => {
  let agentId = ''
  let researchId = ''
  const app = await fixture((q) =>
    q.includes('只看 Anthropic')
      ? [
          { tool: 'list_delegations', args: {} },
          { tool: 'update_delegation', args: { id: agentId, instruction: '只整理 Anthropic 的上海岗位', schedule: 'weekly', weekdays: [1], time_of_day: '08:00' } },
          { answer: (r) => r[1]! },
        ]
      : q.includes('研究的预算')
        ? [{ tool: 'update_delegation', args: { id: researchId, instruction: '预算改成 5 美元' } }, { answer: (r) => r[0]! }]
        : [{ answer: () => '好的' }],
  )
  try {
    const origin = await app.say('每天整理岗位')
    agentId = app.delegations.createScheduled(
      origin.id,
      { goal: '岗位周报', source: '联网搜索与已授权资料', budget: 0, deliverable: '整理 Anthropic 与 OpenAI 的岗位', acceptance: '附链接', stop: '取消时停止' },
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '09:00', firstBehavior: 'notify' },
      Date.now(),
    )!.id
    const turn = await app.say('把刚才那个岗位关注改成只看 Anthropic，每周一早上 8 点')
    expect(turn.kind).toBe('chat')
    expect(turn.answer).toContain('已修改')
    const updated = app.delegations.list().find((d) => d.id === agentId)!
    expect(updated).toMatchObject({ state: 'Active', revision: 2, pending: null })
    expect(updated.terms.deliverable).toBe('只整理 Anthropic 的上海岗位')
    expect(updated.schedule).toMatchObject({ purpose: 'agent', kind: 'calendar', timeOfDay: '08:00', weekdays: [1], status: 'active' })
    expect(app.db.prepare('SELECT count(*) FROM runs').pluck().get()).toBe(0)

    const rOrigin = randomUUID()
    app.db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(rOrigin, '请研究项目 alpha 的源码', Date.now())
    expect(app.delegations.draft(rOrigin, 'research', '请研究项目 alpha 的源码', '')).toBe(true)
    researchId = app.delegations.list().find((d) => d.origin === rOrigin)!.id
    const before = JSON.stringify(app.delegations.list().find((d) => d.id === researchId))
    const refused = await app.say('把那个研究的预算改成 5 美元')
    expect(refused.kind).toBe('chat')
    expect(refused.answer).toContain('找不到该委托')
    expect(JSON.stringify(app.delegations.list().find((d) => d.id === researchId))).toBe(before)
  } finally {
    app.close()
  }
})

test('对话委托统一走 create_delegation 与 create_artifact：chatTools 与系统提示均不再暴露已退役的 draft_delegation 合同草稿', async () => {
  const app = await fixture((q) =>
    q.includes('LangGraph')
      ? [
          {
            tool: 'create_delegation',
            args: {
              title: 'LangGraph checkpoint 源码与架构调研',
              instruction: '系统分析 LangGraph checkpoint 机制并生成正式 Markdown 报告产物',
              acceptance: '结合公开文档与代码给出架构结论并沉淀到产物库',
              schedule: 'daily',
              time_of_day: '09:00',
            },
          },
          { answer: (r) => r.join('\n') },
        ]
      : [{ answer: () => '好的' }],
  )
  try {
    const turn = await app.say('我想系统研究一下 LangGraph 的代码实现，特别是 checkpoint 那块，每天早上帮我跟进并出报告')
    expect(turn.kind).toBe('chat')
    expect(turn.activity.map((a) => `${a.label}:${a.status}`)).toEqual(['建立委托：LangGraph checkpoint 源码与架构调研:done'])
    expect(turn.answer).toContain('已建立并生效')
    const created = app.delegations.list().filter((d) => d.origin === turn.id)
    expect(created).toHaveLength(1)
    expect(created[0]).toMatchObject({
      state: 'Active',
      schedule: { purpose: 'agent', status: 'active' },
      terms: {
        goal: 'LangGraph checkpoint 源码与架构调研',
        deliverable: '系统分析 LangGraph checkpoint 机制并生成正式 Markdown 报告产物',
      },
    })
    expect(app.delegations.list().filter((d) => d.state === 'Draft')).toEqual([])

    const lastReq = app.requests.at(-1)!
    expect(lastReq.tools).not.toContain('draft_delegation')
    expect(lastReq.tools).toContain('create_delegation')
    const system = JSON.stringify(lastReq.messages[0])
    expect(system).not.toContain('draft_delegation')
    expect(system).toContain('create_delegation')
  } finally {
    app.close()
  }
})

test('所有普通对话消息一律直达模型，不再做正则关键词拦截或自动吐出提案卡片', async () => {
  const app = await fixture(() => [{ answer: () => 'README 介绍了一个极简的 Agent 框架。' }])
  try {
    const turn = await app.say('帮我查看一下这个仓库的 README 讲了什么')
    expect(turn).toMatchObject({ kind: 'chat', answer: 'README 介绍了一个极简的 Agent 框架。' })
    expect(app.delegations.list()).toEqual([])
    const research = await app.say('睡前帮我研究一下 pi-mono 的源码，明早给我报告')
    expect(research).toMatchObject({ kind: 'chat', answer: 'README 介绍了一个极简的 Agent 框架。' })
    expect(app.delegations.list()).toEqual([])
  } finally {
    app.close()
  }
})

test('停止或中断的那一轮仍进入下一轮的对话上下文，并标明没有答完', async () => {
  const app = await fixture(() => [{ answer: () => '好的，那个调研先不做了。' }])
  try {
    const stopped = randomUUID()
    app.db
      .prepare("INSERT INTO turns(id,question,answer,state,kind,topic,created,stopped) VALUES(?,?,?,'interrupted','chat',1,?,1)")
      .run(stopped, '帮我调研一下开源 Agent 框架', '我来搜集一下最新的公开信息。', Date.now() - 2000)
    const broken = randomUUID()
    app.db
      .prepare("INSERT INTO turns(id,question,answer,state,kind,topic,created) VALUES(?,?,?,'interrupted','chat',1,?)")
      .run(broken, '再查一下 LangGraph', '', Date.now() - 1000)
    await app.say('刚才那个先不用了')
    const messages = app.requests
      .at(-1)!
      .messages.slice(1)
      .map((m) => `${m.role}:${String(m.content).replace(/^（\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}）/, '')}`)
    expect(messages).toEqual([
      'user:帮我调研一下开源 Agent 框架',
      'assistant:我来搜集一下最新的公开信息。\n（这次回答被用户停止，以上是停止前写出的部分）',
      'user:再查一下 LangGraph',
      'assistant:（这次回答没有完成）',
      'user:刚才那个先不用了',
    ])
  } finally {
    app.close()
  }
})

test('对话中明确要求记住：写入个人记忆，原话必须能在本轮逐字核验，下一轮模型能看到这条记忆', async () => {
  const app = await fixture((q) =>
    q.startsWith('记住')
      ? [
          { tool: 'remember', args: { text: '求职地点只考虑上海或远程', quote: '我以后只看上海或远程的岗位，不考虑北京', scope: 'global' } },
          { answer: (r) => r[0]! },
        ]
      : q.includes('编造')
        ? [{ tool: 'remember', args: { text: '用户喜欢北京', quote: '我喜欢北京', scope: 'global' } }, { answer: (r) => r[0]! }]
        : [{ answer: () => '好的' }],
  )
  try {
    const turn = await app.say('记住：我以后只看上海或远程的岗位，不考虑北京')
    expect(turn.activity).toEqual([{ tool: 'remember', label: '记住：求职地点只考虑上海或远程', status: 'done' }])
    expect(turn.answer).toContain('已记住')
    const stored = app.memory.list()
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({ scope: 'global', text: '求职地点只考虑上海或远程', quote: '我以后只看上海或远程的岗位，不考虑北京', source: 'user', sourceTurn: turn.id, status: 'active' })

    const fake = await app.say('编造一条记忆试试')
    expect(fake.answer).toContain('逐字核验')
    expect(app.memory.list()).toHaveLength(1)

    await app.say('推荐岗位时注意什么')
    expect(JSON.stringify(app.requests.at(-1)!.messages[0])).toContain('求职地点只考虑上海或远程')
  } finally {
    app.close()
  }
})

test('明确要求记住时作用范围必填：模型没给范围就让它补上再调用，不转给用户确认；给了长期范围直接记住', async () => {
  const app = await fixture((q) =>
    q.startsWith('记住')
      ? [
          { tool: 'remember', args: { text: '我住在上海', quote: '我住在上海' } },
          { tool: 'remember', args: { text: '我住在上海', quote: '我住在上海', scope: 'global' } },
          { answer: (r) => r.join('§') },
        ]
      : [{ answer: () => '好的' }],
  )
  try {
    const turn = await app.say('记住，我住在上海')
    const [first, second] = turn.answer.split('§')
    expect(first).toContain('scope')
    expect(first).not.toContain('请确认')
    expect(second).toContain('已记住（长期）')
    expect(app.memory.list().map((m) => [m.scope, m.text, m.status])).toEqual([['global', '我住在上海', 'active']])
    const remember = app.requests[0]!.tools.includes('remember')
    expect(remember).toBe(true)
  } finally {
    app.close()
  }
})

test('顺带提到的长期事实：模型用 suggest_memory 在回答下方建议记住，用户确认前不写入；确认后按原话写入，忽略后不写入', async () => {
  const app = await fixture((q) =>
    q.startsWith('我是做后端的')
      ? [
          { tool: 'suggest_memory', args: { text: '用户是后端工程师，主要写 Go', quote: '我是做后端的，平时主要写 Go' } },
          { tool: 'suggest_memory', args: { text: '用户喜欢读书', quote: '推荐两本书' } },
          { answer: (r) => r.join('§') },
        ]
      : q.startsWith('我女儿')
        ? [
            { tool: 'suggest_memory', args: { text: '用户的女儿上小学一年级', quote: '女儿上一年级' } },
            { tool: 'suggest_memory', args: { text: '用户的女儿上小学一年级', quote: '我女儿今年上小学一年级' } },
            { answer: (r) => r.join('§') },
          ]
        : [{ answer: () => '好的' }],
  )
  try {
    const turn = await app.say('我是做后端的，平时主要写 Go。推荐两本书')
    const [first, second] = turn.answer.split('§')
    expect(first).toContain('回答下方')
    expect(second).toContain('只能建议一条')
    expect(turn.suggestions).toEqual([{ text: '用户是后端工程师，主要写 Go', quote: '我是做后端的，平时主要写 Go', state: 'pending', memory: null }])
    expect(app.memory.list()).toHaveLength(0)

    const saved = app.chat.resolveSuggestion(turn.id, 0, 'save')
    expect(saved).toMatchObject({ status: 'stored' })
    const memory = app.memory.list()[0]!
    expect(memory).toMatchObject({ scope: 'global', text: '用户是后端工程师，主要写 Go', sourceTurn: turn.id, status: 'active' })
    expect(app.chat.get(turn.id)!.suggestions[0]).toMatchObject({ state: 'saved', memory: memory.id })
    expect(app.chat.resolveSuggestion(turn.id, 0, 'save')).toBeNull()

    const other = await app.say('我女儿今年上小学一年级，周末去哪')
    expect(other.answer.split('§')[0]).toContain('逐字')
    expect(app.chat.resolveSuggestion(other.id, 0, 'dismiss')).toMatchObject({ status: 'dismissed' })
    expect(app.chat.get(other.id)!.suggestions[0]!.state).toBe('dismissed')
    expect(app.memory.list()).toHaveLength(1)

    const tools = app.requests.at(-1)!.tools
    expect(tools).toContain('suggest_memory')
    const id = randomUUID()
    expect(app.chat.ask({ id, question: '我是做后端的，临时交流', memoryDisabled: true })).toBe(202)
    for (let i = 0; i < 200 && app.chat.get(id)?.state === 'writing'; i++) await new Promise((r) => setTimeout(r, 10))
    expect(app.requests.at(-1)!.tools).not.toContain('suggest_memory')
  } finally {
    app.close()
  }
})

test('回答下方有待确认的建议时，用户在对话里说“记一下”：按那条建议的原话写入并把卡片标为已记住，不再重复写入', async () => {
  const app = await fixture((q) =>
    q.startsWith('我是左撇子')
      ? [{ tool: 'suggest_memory', args: { text: '用户是左撇子', quote: '我是左撇子' } }, { answer: () => '推荐对称鼠标。' }]
      : q.includes('帮我记一下')
        ? [{ tool: 'remember', args: { text: '用户是左撇子。', quote: '帮我记一下', scope: 'global' } }, { answer: (r) => r[0]! }]
        : [{ answer: () => '好的' }],
  )
  try {
    const first = await app.say('我是左撇子，买什么鼠标合适')
    const second = await app.say('对，刚才那个帮我记一下')
    const history = JSON.stringify(app.requests.at(-2)!.messages)
    expect(history).toContain('回答下方有一条待用户确认的记忆建议：「用户是左撇子」')
    expect(second.answer).toContain('已记住')
    const memories = app.memory.list()
    expect(memories).toHaveLength(1)
    expect(memories[0]).toMatchObject({ text: '用户是左撇子', quote: '我是左撇子', sourceTurn: first.id, scope: 'global' })
    expect(app.chat.get(first.id)!.suggestions[0]).toMatchObject({ state: 'saved', memory: memories[0]!.id })
    expect(app.chat.resolveSuggestion(first.id, 0, 'save')).toBeNull()
  } finally {
    app.close()
  }
})

test('用户同意的是别的事时，模型拿之前的原话去记那条待确认建议：不写入，卡片仍待确认；历史标注提醒不要在回答里催', async () => {
  const app = await fixture((q) =>
    q.startsWith('我每周五')
      ? [{ tool: 'suggest_memory', args: { text: '用户每周五下午写周报', quote: '我每周五下午都要写周报' } }, { answer: () => '要不要每周五推送提纲？' }]
      : q.startsWith('好啊')
        ? [{ tool: 'remember', args: { text: '用户每周五下午写周报', quote: '我每周五下午都要写周报', scope: 'global' } }, { answer: (r) => r[0]! }]
        : [{ answer: () => '好的' }],
  )
  try {
    const first = await app.say('我每周五下午都要写周报，好烦')
    const second = await app.say('好啊，就这么办')
    expect(second.answer).toContain('没有记住')
    expect(app.memory.list()).toHaveLength(0)
    expect(app.chat.get(first.id)!.suggestions[0]!.state).toBe('pending')
    const history = JSON.stringify(app.requests.at(-2)!.messages)
    expect(history).toContain('回答里不要再提这条建议')
  } finally {
    app.close()
  }
})

test('同样的内容已经在别处记住后，再点建议卡片上的记住：卡片标为已记住，不写入重复的记忆', async () => {
  const app = await fixture((q) =>
    q.startsWith('我是左撇子')
      ? [{ tool: 'suggest_memory', args: { text: '用户是左撇子', quote: '我是左撇子' } }, { answer: () => '推荐对称鼠标。' }]
      : [{ answer: () => '好的' }],
  )
  try {
    const turn = await app.say('我是左撇子，买什么鼠标合适')
    expect(app.memory.consider({ text: '用户是左撇子', quote: '用户是左撇子', source: 'user', scope: 'global' }, { fresh: true })).toMatchObject({ status: 'stored' })
    const existing = app.memory.list()[0]!
    expect(app.chat.resolveSuggestion(turn.id, 0, 'save')).toMatchObject({ status: 'stored' })
    expect(app.memory.list()).toHaveLength(1)
    expect(app.chat.get(turn.id)!.suggestions[0]).toMatchObject({ state: 'saved', memory: existing.id })
  } finally {
    app.close()
  }
})

test('用户确认新建议时，同文的已过期记忆不会冒充生效记录', async () => {
  const app = await fixture(() => [
    { tool: 'suggest_memory', args: { text: '本月住在武汉', quote: '本月住在武汉' } },
    { answer: () => '好的' },
  ])
  try {
    const old = app.memory.consider({ text: '本月住在武汉', quote: '本月住在武汉', source: 'user', scope: 'global', validUntil: Date.now() - 1 }).memory!
    const turn = await app.say('本月住在武汉，周末有什么好去处')
    expect(app.chat.resolveSuggestion(turn.id, 0, 'save')).toMatchObject({ status: 'stored' })
    const current = app.memory.contextForModel().memories
    expect(current).toHaveLength(1)
    expect(current[0]!.id).not.toBe(old.id)
    expect(app.chat.get(turn.id)!.suggestions[0]!.memory).toBe(current[0]!.id)
  } finally {
    app.close()
  }
})

test('建议记住的内容可以先修改再记住：写入修改后的内容，原话依据不变', async () => {
  const app = await fixture((q) =>
    q.startsWith('我女儿')
      ? [{ tool: 'suggest_memory', args: { text: '用户的女儿上一年级，周末常带她出去玩', quote: '我女儿今年上小学一年级' } }, { answer: () => '好的' }]
      : [{ answer: () => '好的' }],
  )
  try {
    const turn = await app.say('我女儿今年上小学一年级，周末去哪')
    expect(app.chat.resolveSuggestion(turn.id, 0, 'save', '  用户的女儿上小学一年级  ')).toMatchObject({ status: 'stored' })
    expect(app.memory.list()[0]).toMatchObject({ text: '用户的女儿上小学一年级', quote: '我女儿今年上小学一年级' })
    expect(app.chat.get(turn.id)!.suggestions[0]).toMatchObject({ state: 'saved', text: '用户的女儿上小学一年级' })
  } finally {
    app.close()
  }
})

test('忘记或更正过的事，用户之后在新的一轮重新明确说出时可以再记住；从旧对话迟到写入仍被拦下', async () => {
  const app = await fixture((q) =>
    q.startsWith('我搞错了')
      ? [{ tool: 'remember', args: { text: '我对花生过敏', quote: '我确实对花生过敏', scope: 'global' } }, { answer: (r) => r[0]! }]
      : [{ answer: () => '好的' }],
  )
  try {
    const origin = await app.say('我以后长期对花生过敏')
    const id = app.memory.consider({ text: '我对花生过敏', quote: '我以后长期对花生过敏', source: 'user', sourceTurn: origin.id }).memory!.id
    app.memory.forget(id)
    await new Promise((r) => setTimeout(r, 5))
    expect(app.memory.consider({ text: '我对花生过敏', quote: '我以后长期对花生过敏', source: 'user', sourceTurn: origin.id, scope: 'global' })).toMatchObject({ status: 'rejected' })
    expect(app.memory.consider({ text: '我对花生过敏', quote: '我对花生过敏', source: 'user', scope: 'global' })).toMatchObject({ status: 'rejected' })

    const again = await app.say('我搞错了，我确实对花生过敏，记住')
    expect(again.answer).toContain('已记住（长期）：我对花生过敏')
    expect(app.memory.list().filter((m) => m.status === 'active').map((m) => m.text)).toEqual(['我对花生过敏'])

    await new Promise((r) => setTimeout(r, 5))
    app.memory.forget(app.memory.list().find((m) => m.status === 'active')!.id)
    expect(app.memory.consider({ text: '我对花生过敏', quote: '我确实对花生过敏', source: 'user', sourceTurn: again.id, scope: 'global' })).toMatchObject({ status: 'rejected' })
    expect(app.memory.consider({ text: '我对花生过敏', quote: '我对花生过敏', source: 'user', scope: 'global' }, { fresh: true })).toMatchObject({ status: 'stored' })
  } finally {
    app.close()
  }
})

test('已遗忘的事实不再被建议记住', async () => {
  const app = await fixture((q) =>
    q.startsWith('我住在上海')
      ? [{ tool: 'suggest_memory', args: { text: '我住在上海', quote: '我住在上海' } }, { answer: (r) => r[0]! }]
      : [{ answer: () => '好的' }],
  )
  try {
    const origin = await app.say('我以后长期住在上海')
    const id = app.memory.consider({ text: '我住在上海', quote: '我以后长期住在上海', source: 'user', sourceTurn: origin.id }).memory!.id
    app.memory.forget(id)
    const turn = await app.say('我住在上海，附近有什么好吃的')
    expect(turn.answer).toContain('忘记')
    expect(turn.suggestions).toEqual([])
  } finally {
    app.close()
  }
})

test('建立后台委托需要用户要求或同意：用户只是说起自己的事时先提议，同意后只建立提议的那一项', async () => {
  const app = await fixture(() => [{ answer: () => '好的' }])
  try {
    await app.say('我每周一都要整理上周的新闻，挺费时间的')
    const system = String(app.requests.at(-1)!.messages[0]!.content)
    expect(system).toContain('用户只是说起自己在做的事或遇到的麻烦、没有要你接手时，先在回答里提议')
    expect(system).toContain('只建立用户同意的那一项')
    expect(system).not.toContain('“每天/每周/每隔一段时间”“到某个时间提醒我”时直接创建')
  } finally {
    app.close()
  }
})

test('系统提示中的每条记忆带记下的日期，模型能据此换算记忆里的“上个月”这类相对时间', async () => {
  const app = await fixture(() => [{ answer: () => '好的' }])
  try {
    const id = app.memory.consider({ text: '上个月刚搬到北京', quote: '我以后长期住在北京，上个月刚搬过来', source: 'user', scope: 'global' }).memory!.id
    const recorded = Date.UTC(2026, 7, 19, 4)
    app.db.prepare('UPDATE memories SET validFrom=?, created=? WHERE id=?').run(recorded, recorded, id)
    await app.say('我搬到北京多久了')
    const system = String(app.requests.at(-1)!.messages[0]!.content)
    expect(system).toContain(`id=${id}｜长期｜记于 2026-08-19｜上个月刚搬到北京`)
  } finally {
    app.close()
  }
})

test('到了复查时间的记忆仍在系统提示里，后面标明可能已过时、从哪天起该复查；没到期和没有复查时间的不标', async () => {
  const app = await fixture(() => [{ answer: () => '好的' }])
  try {
    const remember = (text: string, reviewDays?: number) =>
      app.memory.consider({ text, quote: text, source: 'user', scope: 'global', ...(reviewDays ? { reviewDays } : {}) }).memory!.id
    const due = remember('我最近最关心：年后跳槽', 30)
    const later = remember('我这个月在准备面试', 30)
    const stable = remember('我是后端 Java 工程师')
    app.db.prepare('UPDATE memories SET reviewAt=? WHERE id=?').run(Date.UTC(2026, 10, 2, 4), due)
    await app.say('这周末我该怎么安排学习？')
    const lines = String(app.requests.at(-1)!.messages[0]!.content).split('\n')
    const line = (id: string) => lines.find((l) => l.includes(`id=${id}`)) ?? ''
    expect(line(due)).toMatch(/｜我最近最关心：年后跳槽｜可能已过时（2026-11-02 起该复查）/)
    expect(line(later)).toMatch(/｜我这个月在准备面试$/)
    expect(line(stable)).toMatch(/｜我是后端 Java 工程师$/)
  } finally {
    app.close()
  }
})

test('对话里记住只在一段时间内成立的事时，模型给出的复查天数写进记忆；天数超出 7 到 180 时不写入', async () => {
  const app = await fixture((q) =>
    q.includes('准备面试')
      ? [{ tool: 'remember', args: { text: '我这个月在准备面试', quote: '我这个月在准备面试', scope: 'global', review_days: 30 } }, { answer: (r) => r[0]! }]
      : q.includes('一直')
        ? [{ tool: 'remember', args: { text: '我一直写 Java', quote: '我一直写 Java', scope: 'global', review_days: 3 } }, { answer: (r) => r[0]! }]
        : q.includes('LangGraph')
          ? [{ tool: 'remember', args: { text: '我最近在学 LangGraph', quote: '我最近在学 LangGraph', scope: 'exchange', review_days: 30 } }, { answer: (r) => r[0]! }]
          : [{ tool: 'remember', args: { text: '我是后端 Java 工程师', quote: '我是后端 Java 工程师', scope: 'global' } }, { answer: (r) => r[0]! }],
  )
  try {
    const before = Date.now()
    const temporary = await app.say('记住：我这个月在准备面试')
    expect(temporary.answer).toContain('已记住')
    expect(temporary.answer).toContain('30 天后')
    const stable = await app.say('记住：我是后端 Java 工程师')
    expect(stable.answer).toContain('已记住')
    expect((await app.say('记住：我一直写 Java')).answer).toContain('review_days')
    const exchange = await app.say('记住：我最近在学 LangGraph')
    expect(exchange.answer).toContain('没有记住')
    expect(exchange.answer).toContain('global')
    const all = app.memory.list()
    expect(all.map((m) => m.text).sort()).toEqual(['我是后端 Java 工程师', '我这个月在准备面试'])
    const interview = all.find((m) => m.text === '我这个月在准备面试')!
    expect(interview.reviewAt! - interview.validFrom).toBe(30 * 86_400_000)
    expect(interview.validFrom).toBeGreaterThanOrEqual(before)
    expect(all.find((m) => m.text === '我是后端 Java 工程师')!.reviewAt).toBeNull()
  } finally {
    app.close()
  }
})

test('对话中更正已有记忆：remember 带 replaces 时旧记忆标为已取代并保留历史，新记忆记下来源；目标无效或原话不符时不写入', async () => {
  let oldId = ''
  const app = await fixture((q) =>
    q.startsWith('更正')
      ? [{ tool: 'remember', args: { text: '我住在北京', quote: '我上个月搬到北京了', scope: 'global', replaces: oldId } }, { answer: (r) => r[0]! }]
      : q.startsWith('再更正')
        ? [
            { tool: 'remember', args: { text: '我住在广州', quote: '我搬到广州了', scope: 'global', replaces: oldId } },
            { tool: 'remember', args: { text: '我住在广州', quote: '没说过的话', scope: 'global', replaces: app.memory.list().find((m) => m.status === 'active')!.id } },
            { answer: (r) => r.join('§') },
          ]
        : [{ answer: () => '好的' }],
  )
  try {
    const origin = await app.say('我以后长期住在上海')
    oldId = app.memory.consider({ text: '我住在上海', quote: '我以后长期住在上海', source: 'user', sourceTurn: origin.id }).memory!.id
    const before = Date.now()
    await new Promise((r) => setTimeout(r, 5))
    const turn = await app.say('更正一下，我上个月搬到北京了，记住')
    expect(turn.answer).toContain('取代')
    const all = app.memory.list()
    expect(all.find((m) => m.id === oldId)).toMatchObject({ status: 'superseded' })
    const next = all.find((m) => m.status === 'active')!
    expect(next).toMatchObject({ text: '我住在北京', scope: 'global', supersedes: oldId, sourceTurn: turn.id })
    expect(app.memory.resolve({ at: before }).memories.map((m) => m.text)).toEqual(['我住在上海'])
    expect(app.memory.resolve().memories.map((m) => m.text)).toEqual(['我住在北京'])

    const again = await app.say('再更正：我搬到广州了')
    const [stale, unverified] = again.answer.split('§')
    expect(stale).toContain('没有记住')
    expect(unverified).toContain('逐字核验')
    expect(app.memory.list().filter((m) => m.status === 'active').map((m) => m.text)).toEqual(['我住在北京'])
  } finally {
    app.close()
  }
})

test('对话中要求忘掉：模型按记忆 id 调用 forget_memory，记忆停止使用，旧对话里的原话不能让它重新写入；无痕交流不提供记忆工具', async () => {
  let memoryId = ''
  const app = await fixture((q) =>
    q.includes('忘掉')
      ? [{ tool: 'forget_memory', args: { id: memoryId } }, { answer: (r) => r[0]! }]
      : [{ answer: () => '好的' }],
  )
  try {
    const origin = await app.say('我以后长期住在上海')
    memoryId = app.memory.consider({ text: '我住在上海', quote: '我以后长期住在上海', source: 'user', sourceTurn: origin.id }).memory!.id
    expect(JSON.stringify(app.requests.at(-1)!.messages)).not.toContain(memoryId)
    await app.say('你还记得我住哪吗')
    expect(JSON.stringify(app.requests.at(-1)!.messages[0])).toContain(`id=${memoryId}`)

    const forgot = await app.say('忘掉我住在哪里')
    expect(forgot.answer).toContain('已忘记')
    expect(app.memory.list().find((m) => m.id === memoryId)!.status).toBe('forgotten')
    expect(app.memory.consider({ text: '我住在上海', quote: '我以后长期住在上海', source: 'user', sourceTurn: origin.id, scope: 'global' }).status).toBe('rejected')
    expect(app.memory.list().filter((m) => m.status === 'active')).toHaveLength(0)

    const id = randomUUID()
    expect(app.chat.ask({ id, question: '这是临时交流', memoryDisabled: true })).toBe(202)
    for (let i = 0; i < 200 && app.chat.get(id)?.state === 'writing'; i++) await new Promise((r) => setTimeout(r, 10))
    const tools = app.requests.at(-1)!.tools
    expect(tools).not.toContain('remember')
    expect(tools).not.toContain('forget_memory')
  } finally {
    app.close()
  }
})

test('模型服务拒绝密钥时，中断的回答写明原因和去哪里改；改好后重试清除原因', async () => {
  let reject = true
  const app = await fixture(() =>
    reject ? [{ status: 401, body: '{"error":{"message":"Invalid token (request id: 2026)","type":"new_api_error"}}' }] : [{ answer: () => '杭州今天多云。' }],
  )
  try {
    const turn = await app.say('今天杭州天气怎么样')
    expect(turn).toMatchObject({ state: 'interrupted', answer: '', failure: { kind: 'auth' } })
    expect(turn.failure!.message).toContain('「设置 → 模型服务」')
    expect(turn.failure!.message).not.toContain('request id')
    expect(app.account.model.failure()).toMatchObject({ kind: 'auth' })
    reject = false
    expect(app.chat.retry(turn.id)).toBe(202)
    for (let i = 0; i < 200 && app.chat.get(turn.id)?.state === 'writing'; i++) await new Promise((r) => setTimeout(r, 10))
    expect(app.chat.get(turn.id)).toMatchObject({ state: 'done', answer: '杭州今天多云。', failure: null })
    expect(app.account.model.failure()).toBeNull()
  } finally {
    app.close()
  }
})

test('模型请求的常见失败翻译成用户能看懂、知道下一步怎么做的说明', () => {
  const kind = (message: string) => describeModelFailure(Error(message), 'DeepSeek-X').kind
  expect(kind('401: {"message":"Invalid token"}')).toBe('auth')
  expect(kind('403: {"message":"forbidden"}')).toBe('auth')
  expect(kind('503: {"code":"model_not_found","message":"No available channel for model x"}')).toBe('model')
  expect(kind('404: {"message":"not found"}')).toBe('model')
  expect(kind('429: {"message":"rate limited"}')).toBe('rate')
  expect(kind('500 oops')).toBe('server')
  expect(kind('Connection error.: bad port')).toBe('network')
  expect(kind('Request was aborted')).toBe('timeout')
  expect(kind('模型未配置')).toBe('config')
  expect(describeModelFailure(Error('503: {"code":"model_not_found"}'), 'DeepSeek-X').message).toContain('「DeepSeek-X」')
  const other = describeModelFailure(Error('weird failure with sk-abcdefghijklmnopqrstuvwxyz123456 inside'), 'm')
  expect(other.kind).toBe('other')
  expect(other.message).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456')
})

test('在「委托与产物」里修改后台委托的名称、每次要做的事和完成标准：保存后立即生效，不留待应用修订；源码研究委托不走这里', async () => {
  const app = await fixture(() => [{ answer: () => '好的' }])
  try {
    const origin = await app.say('每天早上推送 AI 新闻')
    const created = app.delegations.createScheduled(
      origin.id,
      { goal: 'AI 早报', source: '联网搜索与已授权资料', budget: 0, deliverable: '搜索 AI 新闻', acceptance: '三条带链接', stop: '用户取消时停止。' },
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '08:00', firstBehavior: 'notify' },
      Date.now(),
    )!
    expect(app.delegations.reviseTask(created.id, { goal: 'AI 早报（开源）', deliverable: '搜索 AI 新闻\n- 不放融资\n- 优先开源', acceptance: '三条带链接，附为什么重要' })).toBe(204)
    const after = app.delegations.list().find((d) => d.id === created.id)!
    expect(after).toMatchObject({ revision: 2, pending: null, terms: { goal: 'AI 早报（开源）', deliverable: '搜索 AI 新闻\n- 不放融资\n- 优先开源', acceptance: '三条带链接，附为什么重要', source: '联网搜索与已授权资料', stop: '用户取消时停止。' } })
    expect(app.delegations.reviseTask(created.id, { goal: 'AI 早报（开源）', deliverable: '搜索 AI 新闻\n- 不放融资\n- 优先开源', acceptance: '三条带链接，附为什么重要' })).toBe(204)
    expect(app.delegations.list().find((d) => d.id === created.id)!.revision).toBe(2)
    expect(app.delegations.reviseTask(created.id, { goal: ' ', deliverable: 'x', acceptance: 'y' })).toBe(400)
    const draftOrigin = randomUUID()
    app.db.prepare("INSERT INTO turns(id,question,state,topic,created) VALUES(?,?,'done',1,?)").run(draftOrigin, '请研究项目 alpha 的源码', Date.now())
    expect(app.delegations.draft(draftOrigin, 'research', '请研究项目 alpha 的源码', '')).toBe(true)
    const draft = app.delegations.list().find((d) => d.origin === draftOrigin)!
    expect(app.delegations.reviseTask(draft.id, { goal: 'x', deliverable: 'y', acceptance: 'z' })).toBe(404)
  } finally {
    app.close()
  }
})
