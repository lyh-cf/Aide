import { test, expect } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openChat, buildSystemPrompt, collectRuntimeCapabilities, resolveActiveTools } from '../apps/server/src/modules/chat/index.js'
import { openScheduler } from '../apps/server/src/modules/scheduler/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { sessionSearch, rebuildTurnSearchIndex } from '../apps/server/src/modules/history/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'
import { describeModelFailure } from '../apps/server/src/adapters/pi/index.js'

type Step = { tool: string; args: object } | { answer: (results: string[]) => string } | { status: number; body: string }
type Request = { tools: string[]; messages: { role: string; content: unknown }[] }

async function fixture(script: (question: string) => Step[], clock?: () => number) {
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
    const question = String(users.at(-1)?.content ?? '').split('\n\n').at(-1)!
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
  const attachments = openAttachments(db, home)
  const memory = openMemory(db)
  const scheduler = openScheduler(db)
  const chat = openChat(db, account.model, delegations, memory, undefined, {
    configureSchedule: (id, plan) => scheduler.configure(id, plan),
    attachments, home, clock,
  })
  async function say(question: string, topic?: number) {
    const id = randomUUID()
    expect(chat.ask({ id, question, ...(topic ? { topic } : {}) })).toBe(202)
    for (let i = 0; i < 200 && chat.get(id)?.state === 'writing'; i++) await new Promise((r) => setTimeout(r, 10))
    return chat.get(id)!
  }
  return {
    db, chat, delegations, attachments, requests, say, memory, account, scheduler,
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
      expect.stringMatching(/^\[sourceChannel=web\]\n会话日期：\d{4}-\d{2}-\d{2}（Asia\/Shanghai）。\n\n1\+2$/),
    ])
  } finally {
    app.close()
  }
})

test('已压缩会话可按关键词和相邻原文回查，编辑、删除、回滚、无痕与重建均保持索引一致', async () => {
  const id = randomUUID()
  const app = await fixture(() => [
    { tool: 'session_search', args: { query: '竹林车站', scope: 'all' } },
    { tool: 'session_search', args: { around_turn_id: id, window: 1 } },
    { answer: (results) => results.join('§') },
  ])
  try {
    const { db } = app
    const topic = app.chat.createTopic('旅行').id
    const insert = db.prepare("INSERT INTO turns(id,topic,question,answer,compacted,memoryDisabled,state) VALUES(?,?,'目的地',?,1,?,'done')")
    insert.run(randomUUID(), topic, '上文行李清单', 0)
    insert.run(id, topic, '竹林车站，站台编号 A3', 0)
    insert.run(randomUUID(), topic, '竹林车站，保密编号', 1)
    insert.run(randomUUID(), topic, '下文转车', 0)
    const query = { query: '竹林车站' }
    expect(sessionSearch(db, { ...query, currentTopic: 1, scope: 'topic' }).hits).toEqual([])
    expect(sessionSearch(db, { aroundTurnId: id, currentTopic: 1, scope: 'topic' }).windowTurns).toEqual([])
    expect(sessionSearch(db, query).hits.map((hit) => hit.turnId)).toEqual([id])
    db.exec('DELETE FROM turns_fts')
    rebuildTurnSearchIndex(db)
    const turn = await app.say('之前说的车站是哪里？')
    const [search, original] = turn.answer.split('§')
    expect(search).toContain(id)
    expect(original).toContain('上文行李清单')
    expect(original).toContain('站台编号 A3')
    expect(original).toContain('下文转车')
    expect(original).toContain('compacted=true')
    expect(turn.answer).not.toContain('保密编号')
    const edit = db.prepare('UPDATE turns SET answer=? WHERE id=?')
    db.exec('BEGIN')
    edit.run('城南码头', id)
    expect(sessionSearch(db, { query: '城南码头' }).hits[0]?.turnId).toBe(id)
    db.exec('ROLLBACK')
    expect(sessionSearch(db, { query: '城南码头' }).hits).toEqual([])
    edit.run('城南码头', id)
    expect(sessionSearch(db, { ...query, scope: 'topic', currentTopic: topic }).hits).toEqual([])
    expect(app.chat.deleteTopic(topic)).toBe(204)
    expect(db.prepare('SELECT COUNT(*) FROM turns_fts WHERE turn_id=?').pluck().get(id)).toBe(0)
  } finally {
    app.close()
  }
})

test('资料库文件可分页读取，移出后其他话题凭旧编号无法读取正文', async () => {
  let id = ''
  const app = await fixture(() => [
    { tool: 'list_library', args: {} },
    { tool: 'file_read', args: { attachment_id: id, offset: 0, limit: 500 } },
    { answer: (results) => results.join('§') },
  ])
  try {
    const item = await app.attachments.createNote({ title: '旅行笔记', content: '约定在东门集合', note: '行程' })
    if (typeof item === 'string') throw Error(item)
    id = item.id
    const first = await app.say('查看我的笔记')
    expect(first.answer).toContain('旅行笔记')
    expect(first.answer).toContain('约定在东门集合')
    expect(first.tainted).toBe(true)
    app.attachments.updateLibraryMeta(id, { inLibrary: false })
    const second = await app.say('还能看到笔记吗', app.chat.createTopic().id)
    expect(second.answer).toContain('未找到该文件')
    expect(second.answer).not.toContain('约定在东门集合')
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
      expect.stringMatching(/^\[sourceChannel=web\]\n会话日期：\d{4}-\d{2}-\d{2}（Asia\/Shanghai）。\n\n今天接着聊$/),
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
      ? [{ tool: 'list_library', args: {} }, { answer: (r) => r[0]! }]
      : [{ answer: () => '好' }],
  )
  try {
    app.memory.consider({ text: '用户偏好精简要点回答', quote: '偏好精简要点回答', source: 'user', scope: 'global' })
    await app.attachments.createNote({ title: '出行备忘', content: '证件放随身包', note: '' })

    await app.say('主对话里的日常闲聊', 1)
    const side = app.chat.createTopic()
    expect(side).toMatchObject({ kind: 'thread', title: '新话题' })

    const sideTurn = await app.say('深潜分析 Rust 异步运行时调度细节', side.id)
    expect(sideTurn.topic).toBe(side.id)
    expect(sideTurn.answer).toContain('出行备忘')
    const sideReq = app.requests.at(-1)!
    expect(String(sideReq.messages[0]?.content)).toContain('用户偏好精简要点回答')
    expect(sideReq.messages.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
      expect.stringMatching(/^\[sourceChannel=web\]\n会话日期：\d{4}-\d{2}-\d{2}（Asia\/Shanghai）。\n\n深潜分析\ Rust\ 异步运行时调度细节$/),
    ])

    const topicsAfterAsk = app.chat.listTopics()
    expect(topicsAfterAsk[0]).toMatchObject({ id: 1, kind: 'main', title: '主对话' })
    expect(topicsAfterAsk.find((t) => t.id === side.id)?.title).toBe('深潜分析 Rust 异步运行时调度细节')

    await app.say('回到主对话继续聊', 1)
    expect(app.requests.at(-1)!.messages.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
      expect.stringMatching(/主对话里的日常闲聊$/),
      expect.stringMatching(/^\[sourceChannel=web\]\n会话日期：\d{4}-\d{2}-\d{2}（Asia\/Shanghai）。\n\n回到主对话继续聊$/),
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

test('在对话里修改后台委托：改说明与计划后立即生效', async () => {
  let agentId = ''
  const app = await fixture((q) =>
    q.includes('只看 Anthropic')
      ? [
          { tool: 'list_delegations', args: {} },
          { tool: 'update_delegation', args: { id: agentId, instruction: '只整理 Anthropic 的上海岗位', schedule: 'weekly', weekdays: [1], time_of_day: '08:00' } },
          { answer: (r) => r[1]! },
        ]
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
    const updated = app.delegations.listScheduled().find((d) => d.id === agentId)!
    expect(updated).toMatchObject({ state: 'Active', revision: 2 })
    expect(updated.terms.deliverable).toBe('只整理 Anthropic 的上海岗位')
    expect(updated.schedule).toMatchObject({ purpose: 'agent', kind: 'calendar', timeOfDay: '08:00', weekdays: [1], status: 'active' })
    expect(app.db.prepare('SELECT count(*) FROM task_runs').pluck().get()).toBe(0)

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
    const created = app.delegations.listScheduled().filter((d) => d.origin === turn.id)
    expect(created).toHaveLength(1)
    expect(created[0]).toMatchObject({
      state: 'Active',
      schedule: { purpose: 'agent', status: 'active' },
      terms: {
        goal: 'LangGraph checkpoint 源码与架构调研',
        deliverable: '系统分析 LangGraph checkpoint 机制并生成正式 Markdown 报告产物',
      },
    })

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
    expect(app.delegations.listScheduled()).toEqual([])
    const reply = await app.say('睡前帮我研究一下 pi-mono 的源码，明早给我报告')
    expect(reply).toMatchObject({ kind: 'chat', answer: 'README 介绍了一个极简的 Agent 框架。' })
    expect(app.delegations.listScheduled()).toEqual([])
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
      expect.stringMatching(/^user:\[sourceChannel=web\]\n会话日期：\d{4}-\d{2}-\d{2}（Asia\/Shanghai）。\n\n刚才那个先不用了$/),
    ])
  } finally {
    app.close()
  }
})

test('对话中明确要求记住：写入个人记忆，原话必须能在本轮逐字核验，下一轮模型能看到这条记忆', async () => {
  const app = await fixture((q) =>
    q.startsWith('记住')
      ? [
          { tool: 'remember', args: { text: '以后只看上海或远程的岗位', quote: '我以后只看上海或远程的岗位，不考虑北京', scope: 'global' } },
          { answer: (r) => r[0]! },
        ]
      : q.includes('编造')
        ? [{ tool: 'remember', args: { text: '用户喜欢北京', quote: '我喜欢北京', scope: 'global' } }, { answer: (r) => r[0]! }]
        : [{ answer: () => '好的' }],
  )
  try {
    const turn = await app.say('记住：我以后只看上海或远程的岗位，不考虑北京')
    expect(turn.activity).toEqual([{ tool: 'remember', label: '记住：以后只看上海或远程的岗位', status: 'done' }])
    expect(turn.answer).toContain('已记住')
    const stored = app.memory.list()
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({ scope: 'global', text: '以后只看上海或远程的岗位', quote: '我以后只看上海或远程的岗位，不考虑北京', source: 'user', sourceTurn: turn.id, status: 'active' })

    const fake = await app.say('编造一条记忆试试')
    expect(fake.answer).toContain('逐字核验')
    expect(app.memory.list()).toHaveLength(1)

    await app.say('推荐岗位时注意什么')
    expect(app.requests.at(-1)!.messages[0]).toEqual(app.requests[0]!.messages[0])
    expect(JSON.stringify(app.requests.at(-1)!.messages.at(-1))).toContain('以后只看上海或远程的岗位')
  } finally {
    app.close()
  }
})

test('短期计划通过 remember 写入情景记忆并设置有效期', async () => {
  const app = await fixture(() => [
    { tool: 'remember', args: { text: '这周在南京出差', quote: '这周在南京出差', scope: 'global', tier: 'episodic', ttl_days: 7 } },
    { answer: (r) => r[0]! },
  ])
  try {
    const before = Date.now()
    await app.say('记住我这周在南京出差')
    const entry = app.memory.list()[0]!
    expect(entry).toMatchObject({ tier: 'episodic', status: 'active', text: '这周在南京出差' })
    expect(entry.expiresAt).toBeGreaterThanOrEqual(before + 7 * 86400000)
    expect(entry.expiresAt).toBeLessThanOrEqual(Date.now() + 7 * 86400000)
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
    expect(JSON.stringify(app.requests.at(-1)!.messages.at(-1))).toContain(`id=${memoryId}`)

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

test('在「委托与产物」里修改后台委托的名称、每次要做的事和完成标准：保存后立即生效，不留待应用修订', async () => {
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
    const after = app.delegations.listScheduled().find((d) => d.id === created.id)!
    expect(after).toMatchObject({ revision: 2, terms: { goal: 'AI 早报（开源）', deliverable: '搜索 AI 新闻\n- 不放融资\n- 优先开源', acceptance: '三条带链接，附为什么重要', source: '联网搜索与已授权资料', stop: '用户取消时停止。' } })
    expect(app.delegations.reviseTask(created.id, { goal: 'AI 早报（开源）', deliverable: '搜索 AI 新闻\n- 不放融资\n- 优先开源', acceptance: '三条带链接，附为什么重要' })).toBe(204)
    expect(app.delegations.listScheduled().find((d) => d.id === created.id)!.revision).toBe(2)
    expect(app.delegations.reviseTask(created.id, { goal: ' ', deliverable: 'x', acceptance: 'y' })).toBe(400)
    expect(app.delegations.reviseTask(randomUUID(), { goal: 'x', deliverable: 'y', acceptance: 'z' })).toBe(404)
  } finally {
    app.close()
  }
})

test('通道概况只暴露配对能力，来源标签逐轮变化，显式配置变化刷新缓存的前缀', async () => {
  const app = await fixture(() => [{ answer: () => 'ok' }])
  try {
    const common = {
      enabled: true,
      configured: true,
      state: 'online' as const,
      autoPairPending: false,
      apiBase: 'https://private.invalid',
      lastConnectedAt: null,
      lastMessageAt: null,
      lastError: 'private-detail',
    }
    const overview = {
      feishu: { ...common, appId: 'redacted-app', allowedOpenIds: [] as string[] },
      telegram: { ...common, botUsername: 'redacted-username', allowedChatIds: ['redacted-owner'] },
      pairingCode: '581407',
      queuedCount: 0,
    }
    const services = {
      db: app.db,
      account: app.account,
      delegations: app.delegations,
      attachments: app.attachments,
      channelsOverview: () => overview,
    }
    const snapshot = await collectRuntimeCapabilities({ ...services, sourceChannel: 'feishu' })
    const prompt = buildSystemPrompt(snapshot)
    expect(snapshot.channels.feishu).toMatchObject({ paired: false, online: true })
    expect(snapshot.channels.telegram.paired).toBe(true)
    expect(snapshot.channels.pairingActive).toBe(true)
    expect(prompt).toContain('设置 → 双向消息通道')
    expect(prompt).toContain('/pair <6位配对码>')
    expect(prompt).toContain('[sourceChannel=feishu]')
    expect(JSON.stringify(snapshot) + prompt).not.toMatch(/581407|redacted-|private\.invalid|private-detail/)
    expect(resolveActiveTools(snapshot)).toContain('view_media')
    expect(resolveActiveTools(snapshot, { background: true })).not.toContain('create_delegation')
    const chat = openChat(services)
    const first = await chat.ask({ question: '配对流程是什么？' }, { sourceChannel: 'feishu' })
    expect(first.state).toBe('done')
    const prefix = app.requests.at(-1)!.messages[0]!.content
    expect(app.requests.at(-1)!.messages.at(-1)?.content).toContain('[sourceChannel=feishu]')
    overview.pairingCode = '491523'
    await chat.ask({ question: '查看当前在线状态' }, { sourceChannel: 'telegram' })
    expect(app.requests.at(-1)!.messages[0]!.content).toBe(prefix)
    expect(app.requests.at(-1)!.messages.at(-1)?.content).toContain('[sourceChannel=telegram]')
    await app.attachments.createNote({ title: '临时资料', content: '摘要不传出资料正文' })
    await chat.ask({ question: '有几份资料？' })
    expect(app.requests.at(-1)!.messages[0]!.content).toBe(prefix)
    expect(app.requests.at(-1)!.messages.at(-1)?.content).toContain('资料库共 1 项')
    expect(app.requests.at(-1)!.messages.at(-1)?.content).not.toContain('摘要不传出资料正文')
    overview.feishu.allowedOpenIds.push('redacted-owner')
    await chat.ask({ question: '飞书已绑定吗？' })
    const refreshed = String(app.requests.at(-1)!.messages[0]!.content)
    expect(refreshed).not.toBe(prefix)
    expect(refreshed).toMatch(/飞书官方 WebSocket 长连接：[^\n]*已配对/)
    expect(JSON.stringify(app.requests)).not.toMatch(/581407|491523|redacted-owner/)
  } finally {
    app.close()
  }
})

test('第三次重复工具调用按规范化参数截断，下一轮不继承计数', async () => {
  const app = await fixture(() => [
    { tool: 'session_search', args: { scope: 'topic', query: 'synthetic' } },
    { tool: 'session_search', args: { query: 'synthetic', scope: 'topic' } },
    { tool: 'session_search', args: { scope: 'topic', query: 'synthetic' } },
    { answer: (results) => JSON.stringify(results.map((t) => t.includes('停止重复调用'))) },
  ])
  try {
    for (const q of ['查一遍', '再查一遍']) expect((await app.say(q)).answer).toBe('[false,false,true]')
  } finally {
    app.close()
  }
})

test('跨上海午夜仍复用稳定前缀，本轮日期和超额画像召回随问题变化', async () => {
  let now = Date.now() + 86400000
  now -= (now + 8 * 3600000) % 86400000
  now += 86400000 - 500
  const app = await fixture(() => [{ answer: () => '已读' }], () => now)
  try {
    const entries = Array.from({ length: 20 }, (_, i) => {
      const text = '方案代号 ' + String.fromCharCode(65 + i).repeat(6) + ' ' + ('合成说明' + i).repeat(70)
      return app.memory.consider({ scope: 'global', text, quote: text, source: 'user', tier: 'core', topicKey: 'sample' + i }).memory!
    })
    await app.say('今天有哪些安排')
    const first = app.requests.at(-1)!.messages
    expect(app.memory.list().filter((item) => item.status === 'active')).toHaveLength(20)
    const omitted = entries.find((m) => !JSON.stringify(first).includes(m.id))!
    expect(omitted).toBeDefined()
    const day = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(now)
    expect(first.at(-1)?.content).toContain('会话日期：' + day())
    now += 1000
    await app.say(omitted.text)
    const next = app.requests.at(-1)!.messages
    expect(next[0]!.content).toBe(first[0]!.content)
    expect(next.at(-1)?.content).toContain('会话日期：' + day())
    expect(next.at(-1)?.content).toContain('id=' + omitted.id)
  } finally {
    app.close()
  }
})

test('编辑已归档的旧问题只带前二十轮、不带未来检查点，且完成后失效陈旧检查点并阻断回查未来轮次', async () => {
  const app = await fixture(() => [{ answer: () => '修订成功' }])
  try {
    const insert = app.db.prepare("INSERT INTO turns(id,question,answer,compacted,state) VALUES(?,?,?,1,'done')")
    const ids = Array.from({ length: 120 }, (_, i) => {
      const id = randomUUID()
      insert.run(id, '旧问题' + i, '归档答复' + i)
      return id
    })
    app.db.prepare('UPDATE turns SET answer=? WHERE id=?').run('归档答复115 未来独有口令_FUTURE_999', ids[115]!)
    app.db.prepare("UPDATE chat_topics SET compacted_through_rowid=120,checkpoint_summary='未来的摘要' WHERE id=1").run()
    rebuildTurnSearchIndex(app.db)
    const temporalHits = sessionSearch(app.db, {
      query: 'FUTURE_999',
      scope: 'topic',
      currentTopic: 1,
      excludeTurnId: ids[110]!,
    })
    expect(temporalHits.hits).toEqual([])
    const rareTurnId = randomUUID()
    app.db
      .prepare("INSERT INTO turns(id,question,answer,compacted,state) VALUES(?,?,?,1,'done')")
      .run(rareTurnId, '早期部署记录', 'RARE-ID-7711')
    for (let k = 0; k < 65; k++) {
      app.db
        .prepare("INSERT INTO turns(id,question,answer,compacted,state) VALUES(?,?,?,1,'done')")
        .run(randomUUID(), `高频日志 ${k}`, 'COMMON-ID-9900')
    }
    expect(
      sessionSearch(app.db, { query: 'RARE-ID-7711 COMMON-ID-9900', scope: 'topic', currentTopic: 1, limit: 10 }).hits.some(
        (h) => h.turnId === rareTurnId,
      ),
    ).toBe(true)
    app.db.prepare("DELETE FROM turns WHERE answer IN ('RARE-ID-7711','COMMON-ID-9900')").run()
    const temporalWindow = sessionSearch(app.db, {
      aroundTurnId: ids[109]!,
      window: 3,
      scope: 'topic',
      currentTopic: 1,
      excludeTurnId: ids[110]!,
    })
    expect(temporalWindow.windowTurns.every((t) => !t.answer.includes('归档答复111'))).toBe(true)
    expect(app.chat.edit(ids[110]!, '重新问')).toBe(202)
    // Checkpoint must be invalidated transactionally with edit() even before background generation finishes
    const topicImmediate = app.db
      .prepare('SELECT compacted_through_rowid, checkpoint_summary FROM chat_topics WHERE id=1')
      .get() as { compacted_through_rowid: number; checkpoint_summary: string }
    expect(topicImmediate).toEqual({ compacted_through_rowid: 0, checkpoint_summary: '' })
    await expect.poll(() => app.chat.get(ids[110]!)?.state).toBe('done')
    const messages = app.requests.at(-1)!.messages
    expect(messages.filter((m) => m.role === 'assistant').map((m) => m.content)).toEqual(
      Array.from({ length: 20 }, (_, i) => '归档答复' + (90 + i)),
    )
    expect(JSON.stringify(messages)).not.toContain('未来的摘要')
    const topicAfter = app.db
      .prepare('SELECT compacted_through_rowid, checkpoint_summary FROM chat_topics WHERE id=1')
      .get() as { compacted_through_rowid: number; checkpoint_summary: string }
    expect(topicAfter).toEqual({ compacted_through_rowid: 0, checkpoint_summary: '' })
  } finally {
    app.close()
  }
})

test('暂停中立即执行，运行期间恢复周期计划仍交付本次手动结果', async () => {
  const app = await fixture(() => [{ answer: () => '本次手动结果' }])
  try {
    const task = app.delegations.createScheduled(
      randomUUID(),
      { goal: '日报', source: '公开网页', budget: 0, deliverable: '整理日报', acceptance: '三条要点', stop: '取消时停止' },
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '08:00', firstBehavior: 'notify' },
      Date.now(),
    )!
    expect(app.chat.controlTask(task.id, 'pause')).toBe(202)
    const run = app.chat.triggerDelegationNow(task.id)
    if (run.status !== 202) throw Error('手动执行失败')
    expect(app.chat.controlTask(task.id, 'resume')).toBe(202)
    expect(await run.done).toBe(true)
    expect(app.chat.timeline(1).filter((t) => t.kind === 'task')).toMatchObject([{ answer: '本次手动结果' }])

    // Manual-only once schedule preserves nextRun=null across pause/resume, stays Active after manual runs, and recoverDelegations drains queued rows
    const manualTask = app.delegations.createScheduled(
      randomUUID(),
      { goal: '按需简报', source: '公开网页', budget: 0, deliverable: '简报', acceptance: '要点', stop: '取消时停止' },
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '09:00', firstBehavior: 'notify' },
      Date.now(),
    )!
    expect(
      app.scheduler.configure(manualTask.id, {
        purpose: 'agent',
        kind: 'once',
        timezone: 'Asia/Shanghai',
        firstBehavior: 'notify',
      }),
    ).toBe(true)
    expect(app.chat.controlTask(manualTask.id, 'pause')).toBe(202)
    expect(app.chat.controlTask(manualTask.id, 'resume')).toBe(202)
    expect(app.scheduler.state(manualTask.id)?.nextRun).toBeNull()

    const manualRun1 = app.chat.triggerDelegationNow(manualTask.id)
    if (manualRun1.status !== 202) throw Error('首次手动执行失败')
    expect(await manualRun1.done).toBe(true)
    expect(app.delegations.listScheduled().find((d) => d.id === manualTask.id)?.state).toBe('Active')

    const queuedId = randomUUID()
    app.db
      .prepare("INSERT INTO task_runs(id,delegation,scheduledAt,state,created,manual) VALUES(?,?,?,'queued',?,1)")
      .run(queuedId, manualTask.id, Date.now() + 50, Date.now())
    await app.chat.recoverDelegations()
    expect(app.db.prepare('SELECT state FROM task_runs WHERE id=?').pluck().get(queuedId)).toBe('succeeded')
  } finally {
    app.close()
  }
})
