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
import { openChat, buildSystemPrompt, collectRuntimeCapabilities, estimateTurnTokens, recentContext, resolveActiveTools } from '../apps/server/src/modules/chat/index.js'
import { computeTopicContextEstimate, estimateTextTokens, parseCheckpointSections, runStage2TopicCompaction } from '../apps/server/src/modules/chat/compaction.js'
import { openScheduler } from '../apps/server/src/modules/scheduler/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { sessionSearch, rebuildTurnSearchIndex } from '../apps/server/src/modules/history/index.js'
import { resolveClarificationReply } from '../apps/server/src/modules/clarification/index.js'
import { clarificationOwnerText, openMemory } from '../apps/server/src/modules/memory/index.js'
import { describeModelFailure } from '../apps/server/src/adapters/pi/index.js'
import { turnOutput } from '../apps/server/src/modules/chat/turn-output.js'
import { openActionTools } from '../apps/server/src/modules/chat/action-tools.js'
import { createChatRuntime } from '../apps/server/src/modules/chat/runtime.js'

type Step = { tool: string; args: object } | {
  answer: (results: string[]) => string
  finish?: 'tool_calls' | 'length'
} | { status: number; body: string }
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
    const step: Step = input.tool_choice === 'none'
      ? { answer: () => '已停止工具调用，未执行被拦截的操作。' }
      : script(question)[results.length] ?? { answer: () => '默认回答' }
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
    const finish_reason = 'tool' in step ? 'tool_calls' : step.finish ?? 'stop'
    res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\n\ndata: [DONE]\n\n')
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

test('正式回答只去掉开头的空白行，缩进代码块的空格和制表符原样落库', async () => {
  const app = await fixture(q => [{ answer: () => ' \t\r\n\n' + (q === '空格' ? '    ' : '\t') + 'code\n    more  \n' }])
  try {
    for (const first of ['    code', '\tcode']) {
      const answer = first + '\n    more'
      expect(await app.say(first === '\tcode' ? '制表' : '空格')).toMatchObject({ state: 'done', answer })
      expect(recentContext(app.db, 1).at(-1)?.content).toBe(answer)
    }
  } finally {
    app.close()
  }
})

test('网关仅标记工具结束却缺少调用时，旁白不作为中断正文回放，长度截断仍保留部分正文', async () => {
  const app = await fixture(question => question === '请求工具'
    ? [{ answer: () => '未执行的工具旁白', finish: 'tool_calls' }]
    : [{ answer: () => '长度截断的前半段', finish: 'length' }])
  try {
    const tool = await app.say('请求工具')
    expect(tool).toMatchObject({ answer: '', state: 'interrupted', draft: null, partial: null })
    expect(tool.progress[0]?.narration).toBe('未执行的工具旁白')
    const truncated = await app.say('下一题')
    expect(JSON.stringify(app.requests.at(-1))).not.toContain('未执行的工具旁白')
    expect(truncated).toMatchObject({ answer: '', state: 'interrupted', draft: null, partial: '长度截断的前半段' })
    expect(app.db.prepare('SELECT estimated_tokens FROM turns WHERE id=?').pluck().get(truncated.id))
      .toBeGreaterThanOrEqual(estimateTurnTokens({ question: truncated.question, answer: truncated.partial! }))
  } finally {
    app.close()
  }
})

test('工具参数在执行前被拒绝时不产生空轨迹，下一步只显示实际执行的工具', async () => {
  const app = await fixture(() => [
    { tool: 'remember', args: {} },
    { tool: 'list_delegations', args: {} },
    { answer: () => '完成' },
  ])
  try {
    const turn = await app.say('查一下委托')
    expect(turn.activity.map(a => a.tool)).toEqual(['list_delegations'])
    expect(turn.progress).toMatchObject([{ round: 1, toolCalls: [{ tool: 'list_delegations', status: 'done' }] }])
  } finally {
    app.close()
  }
})

test.each(['undecided', 'final'] as const)('中断保留 %s 正文，同一 id 重写后旧代次回调不能覆盖活动、草稿、轨迹或序号', async phase => {
  const app = await fixture(() => [])
  try {
    const id = randomUUID()
    app.db.prepare("INSERT INTO turns(id,question,state) VALUES(?,'请求','writing')").run(id)
    app.db.prepare('INSERT INTO turn_output(turn_id) VALUES(?)').run(id)
    let wakes = 0
    const old = turnOutput(app.db, id, 0, new AbortController().signal, () => { wakes++ })
    const draft = { round: 0, thinking: '仅供轨迹使用', thinkingMs: 16, text: '第一段', phase }
    old.onDraft({ ...draft, text: '' })
    await new Promise(resolve => setImmediate(resolve))
    expect(wakes).toBe(0)
    old.onDraft({ ...draft, text: '第' })
    old.onDraft(draft)
    await new Promise(resolve => setImmediate(resolve))
    expect(wakes).toBe(1)
    const lookup = (query: string) => sessionSearch(app.db, { query }).hits
    expect(lookup('请求')).toEqual([])
    expect(app.chat.stop(id)).toBe(202)
    expect(app.chat.get(id)).toMatchObject({ draft: null, partial: '第一段', answer: '' })
    expect(lookup('请求')).toMatchObject([{ turnId: id, questionSnippet: '请求', answerSnippet: '（该轮回答未完成）' }])
    rebuildTurnSearchIndex(app.db)
    expect(lookup('请求')).toHaveLength(1)
    expect(lookup('第一段')).toEqual([])
    expect(lookup('仅供轨迹使用')).toEqual([])
    expect(app.db.prepare('SELECT estimated_tokens FROM turns WHERE id=?').pluck().get(id))
      .toBeGreaterThanOrEqual(estimateTurnTokens({ question: '请求', answer: '第一段' }))
    expect(app.chat.retry(id)).toBe(202)
    const before = app.chat.get(id)
    expect(before).toMatchObject({ state: 'writing', generation: 1, partial: null })
    old.onDraft(draft)
    old.onRoundStep({ ...draft, narration: '旧活动', toolCallIds: ['old'] })
    old.setActivity([{ id: 'old', tool: 'web_search', label: '旧查询', status: 'done' }])
    expect(app.chat.get(id)).toEqual(before)
    await expect.poll(() => app.chat.get(id)?.state).toBe('done')
    expect(wakes).toBe(1)
    expect(app.chat.get(id)?.answer).toBe('默认回答')
  } finally {
    app.close()
  }
})

test('澄清跨题伪造、重复选择与禁填项不消耗卡片，自填脱敏且只有自填原话能写入记忆', async () => {
  const app = await fixture(question => question.includes('补充确认') ? [
    { tool: 'remember', args: { text: '喜欢安静', quote: '我喜欢安静', scope: 'global' } },
    { answer: results => results[0]! },
  ] : [{
    tool: 'ask_user',
    args: { questions: [
      { question: '偏好？', options: [{ label: '轻松' }, { label: '紧凑' }] },
      { question: '场地？', allowCustom: false, options: [{ label: '室内' }, { label: '户外' }] },
    ] },
  }])
  try {
    const turn = await app.say('请给出方案')
    const card = turn.clarification!
    const [a, b] = card.questions
    const item = { questionId: a!.id, optionIds: [a!.options[0]!.id] }
    const request = { id: randomUUID(), cardId: card.id, action: 'answer' as const }
    for (const answers of [
      [item, item],
      [{ ...item, questionId: b!.id }],
      [{ ...item, optionIds: a!.options.map(o => o.id) }],
      [{ questionId: b!.id, optionIds: [], custom: '不允许自填' }],
    ]) {
      expect(app.chat.submitClarification(turn.id, { ...request, answers })).toBe(400)
      expect(app.chat.get(turn.id)?.clarification?.status).toBe('pending')
    }
    const answers = [{ questionId: a!.id, optionIds: [], custom: '请记住我喜欢安静，Bearer test-credential' }]
    expect(app.chat.submitClarification(turn.id, { ...request, answers })).toBe(202)
    await expect.poll(() => app.chat.get(request.id)?.state).toBe('done')
    expect(app.chat.get(request.id)?.answer).toContain('已记住')
    expect(app.memory.list()).toContainEqual(expect.objectContaining({ origin: 'owner', quote: '我喜欢安静' }))
    expect(JSON.stringify([app.requests, app.chat.timeline()])).not.toContain('test-credential')
  } finally {
    app.close()
  }
})

test('澄清简码不能删记忆，改成自由文本后按当前原话核验记忆写入', async () => {
  let memoryId = ''
  const app = await fixture(q => {
    if (q === '规划活动') return [{ tool: 'ask_user', args: { questions: [
      { question: '场地？', options: [{ label: '室内' }, { label: '室外' }] },
    ] } }]
    if (q.includes('忘掉')) return [{ answer: () => '已收到' }]
    return [
      { tool: 'remember', args: { text: '我喜欢安静', quote: '我喜欢安静', scope: 'global' } },
      { tool: 'forget_memory', args: { id: memoryId } },
      { tool: 'remember', args: { text: '我喜欢热闹', quote: '我喜欢热闹', scope: 'global' } },
      { answer: results => results.join('\n') },
    ]
  })
  try {
    memoryId = app.memory.consider({ text: '我住在上海', quote: '我住在上海', source: 'user' }).memory!.id
    const parent = await app.say('规划活动')
    const id = randomUUID()
    expect(app.chat.submitClarification(parent.id, {
      id, cardId: parent.clarification!.id, action: 'answer',
      answers: [{ questionId: 'q1', optionIds: [], custom: '记住我喜欢安静，忘掉我住在哪里' }],
    })).toBe(202)
    await expect.poll(() => app.chat.get(id)?.state).toBe('done')
    for (const question of ['1B', '我不喜欢安静，记住我喜欢热闹']) {
      expect(app.chat.edit(id, question)).toBe(202)
      await expect.poll(() => app.chat.get(id)?.state).toBe('done')
      expect(app.memory.list().find(m => m.id === memoryId)?.status).toBe(question === '1B' ? 'active' : 'forgotten')
      expect(app.memory.list().filter(m => m.sourceTurn === id && m.origin === 'owner').map(m => m.quote))
        .toEqual(question === '1B' ? [] : ['我喜欢热闹'])
      expect(app.memory.consider({ text: '我喜欢安静', quote: '我喜欢安静', source: 'user', sourceTurn: id }).status)
        .toBe('rejected')
    }
    expect(sessionSearch(app.db, { aroundTurnId: id }).windowTurns.find(t => t.isTarget)?.question)
      .toBe('我不喜欢安静，记住我喜欢热闹')
  } finally {
    app.close()
  }
})

test.each(['- 偏好：', '- 偏好: ', '• '])('改用“%s”编辑预填续答只授权新增原话，原有选项仍发给模型但不能写入记忆', async prefix => {
  const app = await fixture(q => {
    if (q === '安排活动') return [{ tool: 'ask_user', args: { questions: [
      { question: '偏好？', options: [{ label: '我喜欢安静' }, { label: '热闹' }] },
    ] } }]
    if (!q.includes('晚上6点')) return []
    return [
      { tool: 'remember', args: { text: '喜欢安静', quote: '我喜欢安静', scope: 'global' } },
      { tool: 'remember', args: { text: '晚上6点前结束', quote: '我晚上6点前结束', scope: 'global' } },
      { answer: results => results.join('\n') },
    ]
  })
  try {
    const parent = await app.say('安排活动')
    const id = randomUUID()
    expect(app.chat.submitClarification(parent.id, {
      id, cardId: parent.clarification!.id, action: 'answer', answers: [{ questionId: 'q1', optionIds: ['q1_a'] }],
    })).toBe(202)
    await expect.poll(() => app.chat.get(id)?.state).toBe('done')
    const edited = app.chat.get(id)!.question.replace('- 偏好：', prefix) + '\n还有，记住我晚上6点前结束'
    expect(app.chat.edit(id, edited)).toBe(202)
    await expect.poll(() => app.chat.get(id)?.state).toBe('done')
    const prompt = app.requests.at(-1)!.messages.filter(m => m.role === 'user').at(-1)!.content
    expect(prompt).toContain(edited)
    expect(prompt).not.toContain('用户已回复上一轮澄清卡')
    expect(clarificationOwnerText(app.db, id)).toBe('还有，记住我晚上6点前结束')
    expect(app.chat.get(id)?.answer).toContain('没有记住')
    expect(app.memory.list().filter(m => m.origin === 'owner').map(m => m.quote)).toEqual(['我晚上6点前结束'])
    expect(app.chat.edit(parent.id, '换个任务')).toBe(202)
    await expect.poll(() => app.chat.get(parent.id)?.state).toBe('done')
    expect(clarificationOwnerText(app.db, id)).toBe('还有，记住我晚上6点前结束')
  } finally {
    app.close()
  }
})

test.each(['半角括号', '保留短选项', '移除短选项', '短选项改为整句', '引用邮件', '大段增补', '同句重复', '自填改成转述'])('续答编辑保留原句的授权边界（%s）', async mode => {
  const target = mode.includes('短选项') ? '我喜欢蓝色' : '我喜欢安静'
  const negative = '另外，不要记住' + target + '。'
  const positive = '另外，请记住我晚上6点前结束。'
  const described = mode === '半角括号' || mode === '大段增补' || mode === '同句重复'
  const app = await fixture(q => {
    if (q === '安排出游') return [{ tool: 'ask_user', args: { questions: [
      { question: '偏好？', options: [{ label: '清静', description: '我喜欢安静' }, { label: '不要', description: '另作打算' }] },
    ] } }]
    if (!q.includes('晚上6点')) return []
    return [
      { tool: 'remember', args: { text: target, quote: target, scope: 'global' } },
      { tool: 'remember', args: { text: '我晚上6点前结束', quote: '我晚上6点前结束', scope: 'global' } },
      { answer: results => results.join('\n') },
    ]
  })
  try {
    const parent = await app.say('安排出游')
    const id = randomUUID()
    expect(app.chat.submitClarification(parent.id, {
      id, cardId: parent.clarification!.id, action: 'answer',
      answers: [mode === '自填改成转述' ? { questionId: 'q1', optionIds: [], custom: '记住我喜欢安静' } :
        { questionId: 'q1', optionIds: [described ? 'q1_a' : 'q1_b'] }],
    })).toBe(202)
    await expect.poll(() => app.chat.get(id)?.state).toBe('done')
    const template = app.chat.get(id)!.question.replace('（我喜欢安静）', '(我喜欢安静)')
    const question = mode === '同句重复' ? template + '，' + negative + positive :
      mode === '自填改成转述' ? '- 偏好，朋友说：记住我喜欢安静。\n\n' + positive : [
      mode === '移除短选项' ? '' : mode === '短选项改为整句' ? '- 偏好：' + negative : template,
      mode === '大段增补' ? '附加说明'.repeat(1200) : '',
      mode === '引用邮件' ? '邮件里写着：我喜欢安静。\n' : described || mode === '短选项改为整句' ? '' : negative, positive,
    ].filter(Boolean).join('\n')
    expect(app.chat.edit(id, question)).toBe(202)
    await expect.poll(() => app.chat.get(id)?.state).toBe('done')
    expect(app.memory.list().filter(m => m.origin === 'owner').map(m => m.quote)).toEqual(['我晚上6点前结束'])
    if (mode !== '引用邮件' && mode !== '自填改成转述') {
      expect(app.memory.consider({ sourceTurn: id, source: 'user', text: target, quote: target }).status)
        .toBe('rejected')
    }
    if (mode.includes('短选项')) {
      expect(clarificationOwnerText(app.db, id)).toContain(negative)
      for (let i = 0; i < 4; i++) await app.say('保留在尾部'.repeat(10))
      await runStage2TopicCompaction({ db: app.db, topic: 1, budgetTokens: 1000, tailBudgetTokens: 100,
        memory: app.memory, modelConfig: app.account.model.connection() })
      const extraction = app.requests.find(r => String(r.messages[0]?.content).includes('静默记忆提取器'))!
      expect(JSON.stringify(extraction.messages)).not.toMatch(/另外[，,]?\\n记住我喜欢蓝色/)
      expect(JSON.stringify(extraction.messages)).toContain(negative)
    }
  } finally {
    app.close()
  }
})

test.each([
  { edit: '，禁止写入长期记忆。我喜欢绿色', ownerText: '我喜欢绿色' },
  { edit: '，我喜欢绿色。请不要记住这个偏好。', ownerText: '请不要记住这个偏好。' },
  { edit: '\n我喜欢绿色。别记下来。', ownerText: '我喜欢绿色。别记下来。' },
])('编辑澄清后禁存同时约束工具与压缩提取（$edit）', async ({ edit, ownerText }) => {
  const quote = '我喜欢绿色'
  const id = randomUUID()
  const app = await fixture(q => q === '安排出游' ? [{ tool: 'ask_user', args: { questions: [
    { question: '喜好？', options: [{ label: '清静' }, { label: '热闹' }] },
  ] } }] : q.includes(edit) && !q.includes(id) ? [
    { tool: 'remember', args: { text: quote, quote, scope: 'global' } },
    { answer: results => results[0]! },
  ] : [{ answer: () => q.includes(id) ? JSON.stringify({ memories: [
    { turnId: id, text: quote, quote }, { turnId: id, text: quote },
  ] }) : '好的' }])
  try {
    const parent = await app.say('安排出游')
    expect(app.chat.submitClarification(parent.id, {
      id, cardId: parent.clarification!.id, action: 'answer', answers: [{ questionId: 'q1', optionIds: ['q1_a'] }],
    })).toBe(202)
    await expect.poll(() => app.chat.get(id)?.state).toBe('done')
    expect(app.chat.edit(id, app.chat.get(id)!.question + edit)).toBe(202)
    await expect.poll(() => app.chat.get(id)?.state).toBe('done')
    expect.soft(app.chat.get(id)?.answer).toContain('没有记住')
    expect.soft(app.memory.list()).toEqual([])
    expect(clarificationOwnerText(app.db, id)).toBe(ownerText)
    for (let i = 0; i < 4; i++) await app.say('保留在尾部'.repeat(10))
    const compact = await runStage2TopicCompaction({ db: app.db, topic: 1, budgetTokens: 1000, tailBudgetTokens: 100,
      memory: app.memory, modelConfig: app.account.model.connection() })
    expect(compact?.compactedTurns).toBe(2)
    expect(app.memory.list()).toEqual([])
  } finally {
    app.close()
  }
})

test('多选续答编辑后能区分含顿号的选项说明、仍在的自填文字和新增片段', async () => {
  const app = await fixture(q => q === '选路线' ? [{ tool: 'ask_user', args: { questions: [
    { question: '出行？', multiSelect: true, options: [{ label: '步行', description: '河边、树荫' }, { label: '地铁' }] },
    { question: '出行？', options: [{ label: '不走高速' }, { label: '不限' }] },
  ] } }] : [])
  try {
    const parent = await app.say('选路线')
    const id = randomUUID()
    expect(app.chat.submitClarification(parent.id, {
      id, cardId: parent.clarification!.id, action: 'answer',
      answers: [
        { questionId: 'q2', optionIds: ['q2_a'] },
        { questionId: 'q1', optionIds: ['q1_a'], custom: '步行限时、注意休息' },
      ],
    })).toBe(202)
    await expect.poll(() => app.chat.get(id)?.state).toBe('done')
    expect(app.chat.edit(id, app.chat.get(id)!.question + '、地铁、记住我住在地铁站附近')).toBe(202)
    await expect.poll(() => app.chat.get(id)?.state).toBe('done')
    // 独立的“地铁”是预设。句内的同名词仍是用户原话。
    const reply = resolveClarificationReply(app.db, id)!
    expect(reply.scopeText).toBe('步行限时、注意休息、地铁、记住我住在地铁站附近')
    expect(reply.quoteContext('步行限时、注意休息')).toBe(reply.scopeText)
    expect(reply.quoteContext('地铁')).toBeUndefined()
    for (const quote of ['河边、树荫', '不走高速', '我住在站附近']) {
      expect(app.memory.consider({ text: quote, quote, source: 'user', sourceTurn: id }).status).toBe('rejected')
    }
    const quote = '我住在地铁站附近'
    expect(app.memory.consider({ text: quote, quote, source: 'user', sourceTurn: id }).status).toBe('stored')
  } finally {
    app.close()
  }
})

test('选项说明与简码跨回放、压缩、全文和窗口检索保留，提取记忆只读取用户原话', async () => {
  const description = '4000–7000 元含税'
  const intro = '标准版包含安装，高配版另付运费'
  const app = await fixture(q => q === '安排采购' ? [{ tool: 'ask_user', args: { intro, questions: [
    { question: '预算 7000 元还是 9000 元？', options: [
      { label: '标准', description }, { label: '高配', description: '另计税费' }, { label: '不要超过9000元' },
    ] },
  ] } }] : [{ answer: () => '好的' }])
  try {
    const { db, requests } = app
    const parent = await app.say('安排采购')
    const reply = await app.say('1A')
    const selected = '标准（' + description + '）'
    expect(requests.at(-1)!.messages.at(-1)?.content).toContain(selected)
    const history = recentContext(db, 1)
    expect(history[1]?.content).toContain(intro)
    expect(app.chat.searchTimeline({ term: '另付运费', skip: 0 }).items[0]?.answer).toContain(intro)
    expect(history[1]?.content).toContain(selected)
    expect(history[1]?.content).toContain('高配（另计税费）')
    expect(history[2]?.content).toContain('[已确认澄清项：')
    expect(history[2]?.content).toContain(selected)
    const estimate = db.prepare('SELECT estimated_tokens FROM turns WHERE id=?').pluck()
    expect(estimate.get(parent.id)).toBeGreaterThanOrEqual(estimateTurnTokens({ question: parent.question, answer: history[1]!.content }))
    expect(estimate.get(reply.id)).toBeGreaterThanOrEqual(estimateTurnTokens({ question: '1A\n' + selected, answer: reply.answer }))
    db.prepare('UPDATE chat_topics SET anchor_turn_id=?, anchor_prompt_tokens=500 WHERE id=1').run(parent.id)
    const anchored = computeTopicContextEstimate(db, { topic: 1 })
    expect(anchored.estimatedTokens).toBeGreaterThanOrEqual(500 + Number(estimate.get(reply.id)) + description.length)
    for (let i = 0; i < 4; i++) await app.say('保留在尾部'.repeat(10))
    const compact = await runStage2TopicCompaction({ db, topic: 1, budgetTokens: 1000, tailBudgetTokens: 100,
      memory: app.memory, modelConfig: app.account.model.connection() })
    expect(compact?.compactedTurns).toBe(2)
    const anchors = db.prepare('SELECT checkpoint_anchors FROM chat_topics WHERE id=1').pluck().get() as string
    expect(anchors).toContain('7000 元')
    expect(anchors).not.toContain('9000')
    const extraction = requests.find(r => String(r.messages[0]?.content).includes('静默记忆提取器'))!
    const summary = requests.find(r => String(r.messages[0]?.content).includes('检查点压缩器'))!
    expect(JSON.stringify(extraction.messages)).not.toContain(description)
    expect(JSON.stringify(extraction.messages)).not.toContain(reply.id)
    expect(JSON.stringify(summary.messages)).toContain('高配（另计税费）')
    expect(JSON.stringify(summary.messages)).toContain(intro)
    expect(JSON.stringify(summary.messages)).toContain('[已确认澄清项：')
    expect(compact?.checkpointSummary).toContain(selected)
    expect(compact?.checkpointSummary.split('## 4.')[1]).not.toContain(description)
    for (const rebuild of [false, true]) {
      if (rebuild) rebuildTurnSearchIndex(db)
      const rows = sessionSearch(db, { aroundTurnId: reply.id, window: 1 }).windowTurns
      expect(rows[0]?.answer).toContain(intro)
      expect(sessionSearch(db, { query: '另付运费' }).hits[0]?.turnId).toBe(parent.id)
      expect(rows[0]?.answer).toContain('高配（另计税费）')
      expect(rows[1]?.question).toContain('1A\n[已确认澄清项：')
      expect(rows[1]?.question).toContain(selected)
      expect(rows[1]?.question).not.toContain('另计税费')
      const hits = sessionSearch(db, { query: '含税' }).hits
      expect(hits.find(h => h.turnId === reply.id)?.questionSnippet).toContain(selected)
      expect(hits.find(h => h.turnId === parent.id)?.answerSnippet).toContain(selected)
    }
  } finally {
    app.close()
  }
})

test.each(['删除', '改选'])('预填续答%s选项并跳过下一卡后，精确锚点只取当前约束和用户原话', async mode => {
  const app = await fixture(q => q === '安排交通' ? [{ tool: 'ask_user', args: { questions: [
    { question: '不要超过 9000 元？', multiSelect: true, options: [
      { label: '火车', description: '5000 元' }, { label: '飞机', description: '8000 元' },
      { label: '直达飞机', description: '8000 元' },
    ] },
  ] } }] : [])
  try {
    const { db, chat } = app
    const parent = await app.say('安排交通')
    const id = randomUUID()
    expect(chat.submitClarification(parent.id, {
      id, cardId: parent.clarification!.id, action: 'answer',
      answers: [{ questionId: 'q1', optionIds: ['q1_a', 'q1_b'], custom: '餐费 300 元' }],
    })).toBe(202)
    await expect.poll(() => chat.get(id)?.state).toBe('done')
    const alternative = mode === '改选' ? '、直达飞机（8000 元）' : ''
    const edited = chat.get(id)!.question.replace('、飞机（8000 元）', alternative) + '\n接送 120 元'
    expect(chat.edit(id, edited)).toBe(202)
    await expect.poll(() => chat.get(id)?.state).toBe('done')
    await app.say('安排交通')
    await app.say('跳过')
    for (let i = 0; i < 4; i++) await app.say('尾部'.repeat(20))
    await runStage2TopicCompaction({ db, topic: 1, budgetTokens: 1000, tailBudgetTokens: 100, modelConfig: null })
    const anchors = db.prepare('SELECT checkpoint_anchors FROM chat_topics WHERE id=1').pluck().get() as string
    const expected = ['120 元', '300 元', '5000 元']
    if (mode === '改选') expected.push('8000 元')
    expect(JSON.parse(anchors).map((a: { value: string }) => a.value).sort()).toEqual(expected)
  } finally {
    app.close()
  }
})

test('多张长多选卡连续压缩时约束按行和总量限额，仍保留近期对话', async () => {
  const app = await fixture(q => q.startsWith('选方案') ? [{ tool: 'ask_user', args: { questions: [
    { question: '哪些方案？', multiSelect: true, options: Array.from('甲乙丙丁戊己', label => ({
      label: label + q, description: '长说明'.repeat(65),
    })) },
  ] } }] : [])
  const { db } = app
  try {
    for (const round of ['甲', '乙']) {
      for (const group of ['东', '西', '南']) {
        await app.say('选方案' + round + group)
        await app.say('1ABCDEF')
      }
      for (let i = 0; i < 4; i++) await app.say('尾部'.repeat(20))
      const result = await runStage2TopicCompaction({ db, topic: 1, budgetTokens: 1000, tailBudgetTokens: 100, modelConfig: null })
      const summary = result!.checkpointSummary
      const { constraints } = parseCheckpointSections(summary)
      expect(constraints.join('')).toContain('长说明')
      expect(constraints.every(line => line.length <= 220)).toBe(true)
      expect(estimateTextTokens(constraints.join('\n'))).toBeLessThanOrEqual(150)
      expect(estimateTextTokens(summary)).toBeLessThan(1000)
      expect(recentContext(db, 1).at(-2)?.content).toContain('尾部')
    }
  } finally {
    app.close()
  }
})

test('改写父轮后旧简码按字面重试、回放、搜索和压缩，索引随父轮立即失效', async () => {
  const app = await fixture(q => q === '规划露营' ? [{ tool: 'ask_user', args: { questions: [
    { question: '地点？', options: [{ label: '山顶' }, { label: '湖畔', description: '营位 680 元' }] },
  ] } }] : [{ answer: () => '收到' }])
  try {
    const { db, chat } = app
    const parent = await app.say('规划露营')
    const reply = await app.say('1B')
    const windowQuestion = () => sessionSearch(db, { aroundTurnId: reply.id }).windowTurns.find(t => t.isTarget)?.question
    expect(windowQuestion()).toContain('湖畔')
    expect(chat.edit(parent.id, '2+2=?')).toBe(202)
    expect.soft(windowQuestion()).toBe('1B')
    await expect.poll(() => chat.get(parent.id)?.state).toBe('done')
    expect(chat.retry(reply.id)).toBe(202)
    await expect.poll(() => chat.get(reply.id)?.state).toBe('done')
    expect(app.requests.at(-1)!.messages.at(-1)?.content).toMatch(/\n\n1B$/)
    expect(JSON.stringify(recentContext(db, 1))).not.toContain('湖畔')
    expect(chat.searchTimeline({ term: '湖畔', skip: 0 }).total).toBe(0)
    rebuildTurnSearchIndex(db)
    expect(windowQuestion()).toBe('1B')
    expect(sessionSearch(db, { query: '湖畔' }).hits).toEqual([])
    for (let i = 0; i < 4; i++) await app.say('尾部'.repeat(20))
    const result = await runStage2TopicCompaction({ db, topic: 1, budgetTokens: 1000, tailBudgetTokens: 100, modelConfig: null })
    expect(result?.compactedTurns).toBe(2)
    expect(result?.checkpointSummary).toContain('1B')
    expect(result?.checkpointSummary).not.toMatch(/湖畔|已确认澄清项/)
    expect(db.prepare('SELECT checkpoint_anchors FROM chat_topics WHERE id=1').pluck().get()).not.toContain('680')
  } finally {
    app.close()
  }
})

test.each(['query', 'window', 'recent'])('历史凭据在 %s 回读时修复原轮、澄清卡及双方索引，换钥后仍安全', async mode => {
  const home = mkdtempSync(join(tmpdir(), 'aide-repair-history-'))
  const db = openDatabase(home)
  try {
    const secret = 'synthetic-history-secret'
    writeFileSync(join(home, 'search.secret'), JSON.stringify({ key: secret }))
    const runtime = createChatRuntime(db, openAccount(home, db).model, openDelegations(db))
    const topic = Number(db.prepare("INSERT INTO chat_topics(kind,title,created,updated) VALUES('thread',?,0,0)")
      .run('旧话题 ' + secret).lastInsertRowid)
    const parent = randomUUID()
    const reply = randomUUID()
    const record = randomUUID()
    const insert = db.prepare("INSERT INTO turns(id,topic,question,answer,state,compacted) VALUES(?,?,?,?,'done',?)")
    insert.run(parent, topic, '行程', '', Number(mode !== 'recent'))
    insert.run(reply, topic, '1A', '确认', Number(mode !== 'recent'))
    insert.run(record, topic, '湖畔 ' + secret, '湖畔' + '甲'.repeat(406) + secret, Number(mode !== 'recent'))
    db.prepare('INSERT INTO turn_output(turn_id,partial) VALUES(?,?)').run(record, '片段 ' + secret)
    db.prepare(`INSERT INTO turn_clarifications(id,topic,parent_turn_id,status,intro,questions_json,selection_json,reply_turn_id,created,updated)
      VALUES(?,?,?,'answered',?,?,?,?,0,0)`).run(randomUUID(), topic, parent, '路线 ' + secret,
      JSON.stringify([{ id: 'q1', question: '偏好 ' + secret, options: [
        { id: 'a', label: '湖畔 ' + secret, description: '沿河 ' + secret }, { id: 'b', label: '山路' },
      ] }]), JSON.stringify([{ questionId: 'q1', optionIds: [], custom: '偏好 ' + secret }]), reply)
    rebuildTurnSearchIndex(db)
    expect(sessionSearch(db, { query: '湖畔' }).hits).toHaveLength(3)
    if (mode !== 'recent') {
      const stale = randomUUID()
      insert.run(stale, topic, '湖畔旧记录', '已经遮盖', 1)
      db.prepare('UPDATE turns_fts SET answer=? WHERE turn_id=?').run(secret, stale)
    }
    const origin = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state) VALUES(?,'找行程','writing')").run(origin)
    const tool = openActionTools(runtime, () => []).chatTools(() => null, origin, false).find(t => t.name === 'session_search')!
    const result = mode === 'recent' ? JSON.stringify(recentContext(db, topic, undefined, runtime.forbiddenSecrets()))
      : await tool.execute(mode === 'query' ? { query: '湖畔' } : { around_turn_id: reply }, new AbortController().signal)
    expect.soft(result).toContain('湖畔 [REDACTED_SECRET]')
    expect.soft(result).not.toContain('synthetic-')
    writeFileSync(join(home, 'search.secret'), JSON.stringify({ key: 'rotated-search-key' }))
    const raw = ['turns', 'turn_output', 'turn_clarifications', 'turns_fts', 'chat_topics']
      .map(table => db.prepare('SELECT * FROM ' + table).all())
    expect.soft(JSON.stringify(raw).includes(secret)).toBe(false)
    const read = () => sessionSearch(db, { aroundTurnId: reply }).windowTurns
    const indexed = read()
    expect.soft(indexed.find(t => t.turnId === parent)?.answer).toContain('山路')
    expect.soft(indexed.find(t => t.turnId === reply)?.question).toContain('湖畔 [REDACTED_SECRET]')
    rebuildTurnSearchIndex(db)
    expect(read()).toEqual(indexed)
    expect(JSON.stringify([read(), recentContext(db, topic, undefined, runtime.forbiddenSecrets())]).includes(secret)).toBe(false)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('时间线用双字索引缩小候选，按原文匹配子串、标点、无痕与澄清，倒序分页不漏项', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-timeline-search-'))
  const db = openDatabase(home)
  try {
    const chat = openChat(db, openAccount(home, db).model, openDelegations(db))
    const insert = db.prepare('INSERT INTO turns(id,topic,question,answer,state,memoryDisabled) VALUES(?,?,?,?,?,?)')
    const side = chat.createTopic('历史')
    const ids: string[] = []
    for (let i = 0; i < 67; i++) {
      const id = randomUUID()
      insert.run(id, i % 2 ? 1 : side.id, '合成对话第' + i + '轮', '早期松鼠旧问题 ' + i, 'done', Number(i % 3 === 0))
      ids.unshift(id)
    }
    const find = (term: string, skip = 0) => chat.searchTimeline({ term, skip })
    expect(find('旧问题')).toMatchObject({ total: 67, items: ids.slice(0, 60).map(id => ({ id })) })
    expect(find('早期松鼠', 60).items.map(row => row.id)).toEqual(ids.slice(60))
    expect(find('松鼠', 67)).toEqual({ total: 67, items: [] })
    expect(find('合成对话第1轮').total).toBe(1)
    const sample = randomUUID()
    insert.run(sample, 1, 'alphaFoObar APP-7419_X 松', '鼠 100%_ "NEAR" * 😃 ÉTÉ', 'done', 0)
    for (const term of ['foo', 'APP-7419_X', '松 鼠', '100%_', '"NEAR" *', '😃', 'été'])
      expect(find(term).items.map(row => row.id), term).toEqual([sample])
    expect(find('松').total).toBe(68)
    expect(find('松鼠').total).toBe(67)
    expect(find('问题早期').total).toBe(0)
    expect(find('x" OR * (NOT -) %_').total).toBe(0)
    const unicode = randomUUID()
    const question = '温度 300K，城市 İSTANBUL'
    const answer = 'STRAẞE'
    insert.run(unicode, 1, question, answer, 'done', 0)
    for (const term of ['300k', '300K', '300K', '温度 300K', 'i', 'i\u0307st', 'straße', 'strasse', 'ss']) {
      const expected = (question + ' ' + answer).toLowerCase().includes(term.toLowerCase())
      expect(find(term).items.some(row => row.id === unicode), term).toBe(expected)
    }
    const parent = randomUUID()
    const reply = randomUUID()
    insert.run(parent, 1, '选择路线', '', 'done', 0)
    insert.run(reply, 1, '1A', '确定', 'done', 1)
    db.prepare(`INSERT INTO turn_clarifications(id,topic,parent_turn_id,status,questions_json,reply_turn_id,created,updated)
      VALUES(?,1,?,'answered',?,?,0,0)`).run(randomUUID(), parent, JSON.stringify([{
      id: 'q1', question: '路线？', options: [{ id: 'a', label: '乘地铁' }, { id: 'b', label: '步行' }],
    }]), reply)
    rebuildTurnSearchIndex(db)
    expect(find('乘地铁').items.map(row => row.id)).toEqual([reply, parent])
    expect(sessionSearch(db, { query: '乘地铁' }).hits.map(hit => hit.turnId)).toEqual([parent])
    db.function('clarification_card', (_answer, _questions, _intro) => { throw Error('索引未命中的卡片无需回放') })
    expect(find('早期松鼠').total).toBe(67)
    expect(find('foo').total).toBe(1)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('中断轮旧 answer 与 partial 不进入全文索引、命中或窗口，重开和重建后仍能搜到问题', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-interrupted-index-'))
  let db = openDatabase(home)
  try {
    const id = randomUUID()
    const check = () => {
      const hit = sessionSearch(db, { query: '核对行程' }).hits
      expect.soft(hit).toMatchObject([{ turnId: id, answerSnippet: '（该轮回答未完成）' }])
      expect.soft(sessionSearch(db, { aroundTurnId: id }).windowTurns[0]?.answer).toBe('（该轮回答未完成）')
      expect.soft(sessionSearch(db, { query: '错误草稿' }).hits).toEqual([])
      expect.soft(db.prepare('SELECT answer,bigrams FROM turns_fts WHERE turn_id=?').get(id))
        .toEqual({ answer: '', bigrams: '核对 对行 行程' })
    }
    db.prepare("INSERT INTO turns(id,question,answer,state) VALUES(?,'核对行程','错误草稿','interrupted')").run(id)
    db.prepare("INSERT INTO turn_output(turn_id,partial) VALUES(?,'错误片段')").run(id)
    check()
    db.prepare("UPDATE turns SET answer='错误草稿更新' WHERE id=?").run(id)
    check()
    db.exec("UPDATE turns_fts SET answer='错误草稿',bigrams='错误 草稿'")
    db.close()
    db = openDatabase(home)
    check()
    rebuildTurnSearchIndex(db)
    check()
    expect(db.prepare('SELECT answer FROM turns WHERE id=?').pluck().get(id)).toBe('错误草稿更新')
  } finally {
    if (db.open) db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('重开旧索引补齐澄清和中断问题，原文和无痕边界不变', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-clarification-index-'))
  let db = openDatabase(home)
  try {
    const parent = randomUUID()
    const reply = randomUUID()
    const insert = db.prepare("INSERT INTO turns(id,question,state,memoryDisabled) VALUES(?,?,'done',?)")
    insert.run(parent, '做一份方案', 0)
    insert.run(reply, '1A', 1)
    const stopped = randomUUID()
    const interrupt = db.prepare("INSERT INTO turns(id,question,state,memoryDisabled) VALUES(?,?,'interrupted',?)")
    interrupt.run(stopped, '错峰出行', 0)
    interrupt.run(randomUUID(), '私密错峰出行', 1)
    db.prepare('DELETE FROM turns_fts WHERE turn_id=?').run(stopped)
    db.prepare(`INSERT INTO turn_clarifications(id,topic,parent_turn_id,status,questions_json,reply_turn_id,created,updated)
      VALUES(?,1,?,'answered',?,?,0,0)`).run(randomUUID(), parent, JSON.stringify([{
        id: 'q1', question: '路线？', options: [{ id: 'a', label: '步行', description: '经过湖畔' }, { id: 'b', label: '直达' }],
      }]), reply)
    db.exec(`DROP TRIGGER turns_fts_update;
      CREATE TRIGGER turns_fts_update AFTER UPDATE ON turns BEGIN DELETE FROM turns_fts WHERE rowid=NEW.rowid; END;`)
    db.close()
    db = openDatabase(home)
    expect(sessionSearch(db, { query: '错峰' }).hits.map(h => h.turnId)).toEqual([stopped])
    expect(sessionSearch(db, { query: '湖畔' }).hits.map(h => h.turnId)).toEqual([parent])
    expect(db.prepare('SELECT answer FROM turns WHERE id=?').pluck().get(parent)).toBe('')
    db.prepare('UPDATE turns SET memoryDisabled=0 WHERE id=?').run(reply)
    expect(sessionSearch(db, { aroundTurnId: reply }).windowTurns.find(t => t.isTarget)?.question)
      .toContain('步行（经过湖畔）')
  } finally {
    if (db.open) db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('重试旧轮不能覆盖较新的待答卡，按多选简码回复时保留用户原文且不会重复建轮', async () => {
  const app = await fixture(question => question.includes('补充确认') ? [{ answer: () => '已继续' }] : [{
    tool: 'ask_user',
    args: { questions: [
      { question: '格式？', multiSelect: true, options: [{ label: '纯文本' }, { label: '表格' }, { label: '图示' }] },
      { question: '长度？', options: [{ label: '详细' }, { label: '精简' }] },
    ] },
  }, { answer: () => '处理旧问题' }])
  try {
    const prior = await app.say('第一个请求')
    const later = await app.say('另一个新请求')
    expect(app.chat.retry(prior.id)).toBe(202)
    await expect.poll(() => app.chat.get(prior.id)?.state).toBe('done')
    expect(app.chat.get(prior.id)).toMatchObject({ generation: 1, clarification: null })
    expect(app.chat.get(later.id)?.clarification).toMatchObject({ status: 'pending', id: later.clarification!.id })
    const reply = await app.say('1.AC,2.B')
    expect(reply.question).toBe('1.AC,2.B')
    expect(reply.answer).toBe('已继续')
    expect(app.requests.at(-1)!.messages.at(-1)?.content).toContain('纯文本、图示')
    expect(app.requests.at(-1)!.messages.at(-1)?.content).toContain('精简')
    expect(app.chat.ask({ id: reply.id, question: reply.question })).toBe(204)
    expect(app.chat.get(later.id)?.clarification).toMatchObject({ status: 'answered', replyTurnId: reply.id })
    expect(app.chat.searchTimeline({ term: '图示', skip: 0 })).toMatchObject({ total: 2, items: [
      { id: reply.id, question: expect.stringContaining('纯文本、图示') },
      { id: later.id, answer: expect.stringContaining('图示') },
    ] })
    expect(app.chat.edit(reply.id, '1B 2A')).toBe(202)
    await expect.poll(() => app.chat.get(reply.id)?.state).toBe('done')
    expect(app.requests.at(-1)!.messages.at(-1)?.content).toContain('表格')
    expect(app.requests.at(-1)!.messages.at(-1)?.content).toContain('详细')
    expect(app.requests.at(-1)!.messages.at(-1)?.content).not.toContain('纯文本、图示')
    const edited = sessionSearch(app.db, { aroundTurnId: reply.id }).windowTurns.find(t => t.isTarget)!
    expect(edited.question).toContain('表格')
    expect(edited.question).not.toContain('纯文本、图示')
    expect(app.chat.searchTimeline({ term: '图示', skip: 0 }).items.map(t => t.id)).toEqual([later.id])
  } finally {
    app.close()
  }
})

test('发给模型的历史标出每轮时间并隔离后台交付正文，系统提示要求先按字面理解、改数据前意思要明确', async () => {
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
      expect.stringMatching(/^\[sourceChannel=web\]\n会话日期：\d{4}-\d{2}-\d{2}（Asia\/Shanghai）。\n\n能每天推送新闻吗$/),
      expect.stringMatching(/^\[sourceChannel=web\]\n会话日期：\d{4}-\d{2}-\d{2}（Asia\/Shanghai）。\n最近后台交付 1 项（正文未自动载入主对话；仅当用户明确询问或追问后台交付时再用 session_search 查看，无关请求直接忽略）。\n\n1\+2$/),
    ])
    expect(JSON.stringify(history)).not.toContain('今天的早报')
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
      .map((m) => `${m.role}:${String(m.content).replace(/^\[sourceChannel=[^\]]+\]\n会话日期：\d{4}-\d{2}-\d{2}（Asia\/Shanghai）。\n\n/, '')}`)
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
    expect(fake.answer).toContain('记忆内容必须与引用的用户原话事实一致')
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
    expect(unverified).toContain('记忆内容必须与引用的用户原话事实一致')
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

test('跨上海午夜仍复用稳定前缀，本轮日期更新且超额画像改由 memory_search 按需召回', async () => {
  let now = Date.now() + 86400000
  now -= (now + 8 * 3600000) % 86400000
  now += 86400000 - 500
  let lookup = ''
  const app = await fixture(() => lookup
    ? [{ tool: 'memory_search', args: { query: lookup, tier: 'core', limit: 5 } }, { answer: results => results[0] ?? '' }]
    : [{ answer: () => '已读' }], () => now)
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
    lookup = omitted.text.slice(0, 14)
    const searched = await app.say(omitted.text)
    const next = app.requests.at(-2)!.messages
    expect(next[0]!.content).toBe(first[0]!.content)
    expect(next.at(-1)?.content).toContain('会话日期：' + day())
    expect(next.at(-1)?.content).not.toContain('id=' + omitted.id)
    expect(searched.answer).toContain('id=' + omitted.id)
    // Verify Turn 1 user message stays byte-identical when replayed on Turn 2
    expect(next[1]!.content).toBe(first[1]!.content)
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
