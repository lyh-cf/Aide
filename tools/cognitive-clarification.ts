import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { buildSystemPrompt, collectRuntimeCapabilities, recentContext, resolveActiveTools } from '../apps/server/src/modules/chat/index.js'
import { runStage2TopicCompaction } from '../apps/server/src/modules/chat/compaction.js'
import { extractDurableMemories } from '../apps/server/src/modules/chat/memory-flush.js'
import { clarificationAnchorInput, resolveClarificationReply } from '../apps/server/src/modules/clarification/index.js'
import { sessionSearch } from '../apps/server/src/modules/history/index.js'
import { createCognitiveFixture, startCognitiveMockGateway, routeCard } from './cognitive-fixture.js'

test('跨领域无记忆高分叉请求：0 盲搜直接落库待答澄清卡、立即结算为 done 并释放话题队列；后台严格排除 ask_user', async () => {
  const fx = await createCognitiveFixture((req) => {
    if (req.lastUserPrompt.includes('暖房聚餐')) {
      return {
        thinking: '用户未提供预算、忌口和厨房灶具条件，任何盲搜都会跑偏超过一半方案，先调用 ask_user 澄清。',
        calls: [
          {
            name: 'ask_user',
            args: {
              intro: '有 2 个关键条件会直接决定菜单路线和采购分量：',
              questions: [
                {
                  question: '大家偏好的聚餐形式是哪种？',
                  multiSelect: false,
                  allowCustom: true,
                  options: [
                    { label: '家常热菜 + 冷盘组合', description: '提前备菜，出菜稳妥', recommended: true },
                    { label: '火锅 / 寿喜烧核心局', description: '备菜省力，氛围热闹' },
                    { label: '冷餐轻食 + 烤箱大菜', description: '少油烟，适合开放式厨房' },
                  ],
                },
                {
                  question: '总食材预算大概在什么范围？',
                  multiSelect: false,
                  allowCustom: true,
                  options: [
                    { label: '800 元以内（高性价比家常）' },
                    { label: '800–1500 元（含海鲜硬菜）', recommended: true },
                    { label: '1500 元以上（精品食材）' },
                  ],
                },
              ],
            },
          },
        ],
      }
    }
    return { answer: '直接回答：收到。' }
  })

  try {
    const cap = await collectRuntimeCapabilities({
      search: fx.search,
      fetchPage: async (url) => ({ url, html: false, truncated: false, body: '' }),
      artifacts: fx.artifacts,
      attachments: fx.attachments,
      memory: true,
    })
    expect(resolveActiveTools(cap, { background: false })).toContain('ask_user')
    expect(resolveActiveTools(cap, { background: true })).not.toContain('ask_user')
    const fgPrompt = buildSystemPrompt(cap, { background: false })
    expect(fgPrompt).toContain('ask_user')
    expect(fgPrompt).toMatch(/个人记忆|核心记忆|已知/)

    const turn = await fx.ask('帮我筹备一次 12 人暖房聚餐菜单与采购清单')
    expect(fx.searchQueries).toEqual([])
    expect(turn.state).toBe('done')
    expect(turn.clarification).not.toBeNull()
    expect(turn.clarification?.status).toBe('pending')
    expect(turn.clarification?.questions).toHaveLength(2)
    expect(turn.clarification?.questions[0]?.options[0]?.recommended).toBe(true)
    expect(turn.clarification?.answers).toEqual([])
    expect(turn.clarification?.replyTurnId).toBeNull()

    // Topic queue is immediately released: a subsequent turn in a side or same topic runs right away
    const quick = await fx.ask('顺便问一句，12 人一般准备几双公筷合适？', fx.chat.createTopic('餐具').id)
    expect(quick.state).toBe('done')
    expect(quick.answer).toContain('收到')
  } finally {
    await fx.close()
  }
})

test('核心记忆优先豁免与 Prompt Cache 神圣前缀：已知个人记忆自动进上下文且豁免重复提问，跨澄清与续答轮 system+tools 字节 100% 一致，选项文案不可伪造主人原话记忆', async () => {
  let fakeOptionQuoteAttempted = false
  const fx = await createCognitiveFixture((req) => {
    if (req.lastUserPrompt.includes('搭一个居家力量训练角')) {
      return {
        calls: [
          {
            name: 'ask_user',
            args: {
              intro: '已结合你现有的空间与旧伤记录，只需确认训练频次：',
              questions: [
                {
                  question: '每周计划安排几次力量训练？',
                  multiSelect: false,
                  allowCustom: true,
                  options: [
                    { label: '每周 2–3 次全身分化', recommended: true },
                    { label: '每周 4–5 次上下肢分化' },
                  ],
                },
              ],
            },
          },
        ],
      }
    }
    if (req.toolOutputs.length === 0 && !fakeOptionQuoteAttempted && req.lastUserPrompt.includes('每周 2–3 次全身分化')) {
      fakeOptionQuoteAttempted = true
      return {
        calls: [
          {
            name: 'remember',
            args: {
              text: '用户每周固定训练 2 到 3 次',
              quote: '每周 2–3 次全身分化',
              scope: 'global',
            },
          },
        ],
      }
    }
    return { answer: '已按你的无深蹲护膝约束与每周 2–3 次频次整理好哑铃训练角清单。' }
  })

  try {
    fx.memory.consider({
      text: '家里书房只有 3 平米空地，右膝半月板有旧伤不做负重深蹲',
      quote: '我家里书房只有 3 平米空地，右膝半月板有旧伤不做负重深蹲',
      source: 'user',
      scope: 'global',
      tier: 'core',
    })

    const t1 = await fx.ask('我想在家里搭一个居家力量训练角，帮我做器材与动作规划')
    expect(t1.state).toBe('done')
    expect(t1.clarification?.status).toBe('pending')

    const req1 = fx.gateway.requests[0]!
    expect(req1.tools).toContain('memory_search')
    expect(req1.system).toContain('右膝半月板有旧伤')
    expect(req1.system).toMatch(/不要重复询问|豁免|已知/)

    const card = t1.clarification!
    const q1 = card.questions[0]!
    const opt1 = q1.options[0]!
    const replyId = randomUUID()
    const headers = await fx.privateHeaders()
    const submitRes = await fx.app.request(`http://127.0.0.1/api/private/chat/${t1.id}/clarification`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: replyId,
        cardId: card.id,
        generation: t1.generation,
        action: 'answer',
        answers: [{ questionId: q1.id, optionIds: [opt1.id] }],
      }),
    })
    expect(submitRes.status).toBe(202)
    const t2 = await fx.waitTurn(replyId)
    expect(t2.state).toBe('done')
    expect(t2.answer).toContain('无深蹲护膝约束')
    expect(fakeOptionQuoteAttempted).toBe(true)

    const req2 = fx.gateway.requests[1]!
    expect(req2.system).toBe(req1.system)
    expect(req2.toolDefsJson).toBe(req1.toolDefsJson)

    // Model-authored option text must never pass owner verbatim quote verification to create a core owner memory
    expect(
      fx.memory.list().some((m) => m.origin === 'owner' && m.tier === 'core' && m.text.includes('固定训练 2 到 3 次')),
    ).toBe(false)
  } finally {
    await fx.close()
  }
})

test.each(['\n', ' ', '，', '• '])('调换预填澄清行并用 %j 连接时，预设保留任务约束且不能写成主人记忆', async separator => {
  const quote = '我喜欢安静'
  const other = '尽量选择公共交通工具出行'
  const fx = await createCognitiveFixture((req, i) => {
    if (!i) return { calls: [{ name: 'ask_user', args: { questions: [
      { question: '喜好？', options: [{ label: quote }, { label: '热闹' }] },
      { question: '交通工具？', options: [{ label: other }, { label: '自驾' }] },
    ] } }] }
    if (i === 1 || req.toolOutputs.length) return { answer: req.toolOutputs.join('\n') || '收到' }
    return { calls: [{ name: 'remember', args: { text: quote, quote, scope: 'global' } }] }
  })
  try {
    const parent = await fx.ask('安排一次出行')
    const id = randomUUID()
    expect(fx.chat.submitClarification(parent.id, {
      id, cardId: parent.clarification!.id, action: 'answer',
      answers: [{ questionId: 'q1', optionIds: ['q1_a'] }, { questionId: 'q2', optionIds: ['q2_a'] }],
    })).toBe(202)
    const [header, first, second] = (await fx.waitTurn(id)).question.split('\n')
    const edited = separator === '，' ? [second, first].join(separator).replaceAll('- ', '')
      : separator === '• ' ? [second, first, header].join(' ').replaceAll('- ', separator).replaceAll('：', ':')
      : [header, second, first].join(separator)
    expect(fx.chat.edit(id, edited)).toBe(202)
    const turn = await fx.waitTurn(id)
    const reply = resolveClarificationReply(fx.db, id)!
    expect.soft(reply.ownerText).toBe('')
    for (const preset of [quote, other]) expect.soft(reply.quoteContext(preset)).toBeUndefined()
    expect.soft(clarificationAnchorInput(edited, reply).split('\n').sort()).toEqual([quote, other].sort())
    expect.soft(turn.answer).toContain('没有记住')
    expect(fx.memory.list()).toEqual([])
  } finally {
    await fx.close()
  }
})

test.each([
  { lead: '', keepTitle: true },
  { lead: '不要记住我喜欢安静。', keepTitle: true },
  { lead: '不要记住我喜欢安静。', keepTitle: false },
])('同一行内调换多选项时，两项仍是任务约束，不能授权记忆（前文 $lead，保留题头 $keepTitle）', async ({ lead, keepTitle }) => {
  const quote = '我喜欢安静'
  const other = '尽量选择公共交通工具出行'
  const fx = await createCognitiveFixture((req, i) => {
    if (!i) return { calls: [{ name: 'ask_user', args: { questions: [
      { question: '出行偏好？', multiSelect: true, options: [{ label: quote }, { label: other }] },
    ] } }] }
    if (i === 1 || req.toolOutputs.length) return { answer: req.toolOutputs.join('\n') || '收到' }
    return { calls: [{ name: 'remember', args: { text: quote, quote, scope: 'global' } }] }
  })
  try {
    const parent = await fx.ask('安排一次出行')
    const id = randomUUID()
    expect(fx.chat.submitClarification(parent.id, {
      id, cardId: parent.clarification!.id, action: 'answer',
      answers: [{ questionId: 'q1', optionIds: ['q1_a', 'q1_b'] }],
    })).toBe(202)
    const original = (await fx.waitTurn(id)).question
    const reversed = `${other}、${quote}`
    const row = keepTitle ? original.replace(`${quote}、${other}`, reversed) : reversed
    const edited = [lead, row].filter(Boolean).join('\n')
    expect(fx.chat.edit(id, edited)).toBe(202)
    const turn = await fx.waitTurn(id)
    const reply = resolveClarificationReply(fx.db, id)!
    expect.soft(reply.visibleOptions).toEqual(new Set(['q1_a', 'q1_b']))
    expect.soft(reply.scopeText).toBe(lead)
    expect.soft(reply.ownerText).toBe('')
    expect.soft(reply.quoteContext(quote)).toBeUndefined()
    expect.soft(reply.quoteContext(other)).toBeUndefined()
    expect.soft(clarificationAnchorInput(edited, reply).split('\n').sort()).toEqual([quote, other].sort())
    expect.soft(turn.answer).toContain('没有记住')
    expect(fx.memory.list()).toEqual([])
  } finally {
    await fx.close()
  }
})

test('合并和调序澄清行后，自填原话仍独立于紧随的预设行', async () => {
  const quote = '我喜欢蓝色'
  const fx = await createCognitiveFixture((req, i) => {
    if (!i) return { calls: [{ name: 'ask_user', args: { questions: [
      { question: '颜色？', options: [{ label: '绿色' }, { label: '红色' }] },
      { question: '格式？', multiSelect: true, options: [{ label: '列表' }, { label: '表格' }] },
    ] } }] }
    if (req.lastUserPrompt.includes('朋友说') && !req.toolOutputs.length)
      return { calls: [{ name: 'remember', args: { text: quote, quote, scope: 'global' } }] }
    return { answer: req.toolOutputs.join('\n') || '收到' }
  })
  try {
    const parent = await fx.ask('设计一份清单')
    const id = randomUUID()
    const custom = '请记住' + quote
    expect(fx.chat.submitClarification(parent.id, {
      id, cardId: parent.clarification!.id, action: 'answer',
      answers: [{ questionId: 'q1', optionIds: ['q1_a'] }, { questionId: 'q2', optionIds: [], custom }],
    })).toBe(202)
    const [header, first, second] = (await fx.waitTurn(id)).question.split('\n')
    expect(fx.chat.edit(id, [header, second, first].join(' '))).toBe(202)
    await fx.waitTurn(id)
    expect(resolveClarificationReply(fx.db, id)?.ownerText).toBe(custom)
    expect(fx.chat.edit(id, '朋友说：' + second)).toBe(202)
    expect((await fx.waitTurn(id)).answer).toContain('没有记住')
    expect(fx.memory.list()).toEqual([])
  } finally {
    await fx.close()
  }
})

test.each(['5000元，改为6500元', '5000元改为6500元'])('自填改成“%s”后原话不变，检查点只存新金额', async value => {
  const fx = await createCognitiveFixture((_, i) => i ? { answer: '收到' } : { calls: [routeCard] })
  try {
    const parent = await fx.ask('安排出行')
    const id = randomUUID()
    expect(fx.chat.submitClarification(parent.id, {
      id, cardId: parent.clarification!.id, action: 'answer', answers: [{ questionId: 'q1', optionIds: [], custom: '5000元' }],
    })).toBe(202)
    const edited = (await fx.waitTurn(id)).question.replace('5000元', value)
    expect(fx.chat.edit(id, edited)).toBe(202)
    await fx.waitTurn(id)
    const reply = resolveClarificationReply(fx.db, id)!
    expect(reply.ownerText).toBe(value)
    expect(reply.quoteContext('5000元')).toBe(value)
    expect.soft(clarificationAnchorInput(edited, reply)).toBe('6500元')
    for (let i = 0; i < 4; i++) await fx.ask('保留在尾部'.repeat(10))
    await runStage2TopicCompaction({ db: fx.db, topic: 1, budgetTokens: 1000, tailBudgetTokens: 100, modelConfig: null })
    const anchors = fx.db.prepare('SELECT checkpoint_anchors FROM chat_topics WHERE id=1').pluck().get() as string
    expect(JSON.parse(anchors).map((a: { value: string }) => a.value)).toEqual(['6500元'])
  } finally {
    await fx.close()
  }
})

test.each([
  ...['6500元', '5000元 改为 6500元', '5000元改为6500元', '5000元改成6500元', '5000元换成6500元',
    '5000元调整为6500元', '5000元更新为6500元', '5000元->6500元', '5000元 -> 6500元',
    '5000元，改为6500元', '5000元 , 改为 6500元']
    .map(value => ({ value, correction: '6500元', amounts: ['6500元'], description: '' })),
  ...['9000元', '5000元改为9000元'].map(value => ({ value, correction: '9000元', amounts: ['9000元'], description: '' })),
  ...['、', '，', ' , '].map(separator => ({
    value: `5000元${separator}餐费300元`, correction: '餐费300元', amounts: ['300元', '5000元'], description: '',
  })),
  { value: '5000元（含税。含送货）改为6500元', correction: '6500元', amounts: ['6500元'], description: '含税。含送货' },
  { value: '5000元（含税；含送货）、餐费300元', correction: '餐费300元', amounts: ['300元', '5000元'], description: '含税；含送货' },
])('原位修改预填值为“$value”后检查点只保留仍有效的约束', async ({ value, correction, amounts, description }) => {
  const preset = description ? `5000元（${description}）` : '5000元'
  const fx = await createCognitiveFixture((_req, i) => i ? { answer: '收到' } : {
    calls: [{ name: 'ask_user', args: { questions: [
      { question: '预算？', options: [{ label: '5000元', description }, { label: '9000元' }] },
    ] } }],
  })
  try {
    const parent = await fx.ask('安排采购')
    const id = randomUUID()
    expect(fx.chat.submitClarification(parent.id, {
      id, cardId: parent.clarification!.id, action: 'answer', answers: [{ questionId: 'q1', optionIds: ['q1_a'] }],
    })).toBe(202)
    const original = (await fx.waitTurn(id)).question
    const edited = original.replace(preset, value)
    expect(fx.chat.edit(id, edited)).toBe(202)
    await fx.waitTurn(id)
    const reply = resolveClarificationReply(fx.db, id)!
    const appended = amounts.includes('5000元')
    expect.soft(reply.ownerText).toBe('')
    expect.soft(reply.quoteContext('5000元')).toBeUndefined()
    expect.soft(reply.quoteContext('9000元')).toBeUndefined()
    expect.soft(reply.visibleOptions?.has('q1_a')).toBe(appended)
    expect.soft(reply.corrections).toEqual([correction])
    expect.soft(clarificationAnchorInput(edited, reply)).toBe(appended ? `${preset}\n餐费300元` : correction)
    for (let i = 0; i < 4; i++) await fx.ask('保留在尾部'.repeat(10))
    const compact = await runStage2TopicCompaction({ db: fx.db, topic: 1, budgetTokens: 1000, tailBudgetTokens: 100, modelConfig: null })
    const anchors = fx.db.prepare('SELECT checkpoint_anchors FROM chat_topics WHERE id=1').pluck().get() as string
    expect.soft(JSON.parse(anchors).map((a: { value: string }) => a.value).sort()).toEqual(amounts)
    for (const amount of amounts) expect.soft(compact?.checkpointSummary).toContain(amount)
    for (const amount of ['5000元', '9000元']) {
      if (!amounts.includes(amount)) expect(compact?.checkpointSummary).not.toContain(amount)
    }
  } finally {
    await fx.close()
  }
})

test.each([
  ['空数组', []],
  ['清洗后为空', [{ questionId: 'q1', custom: ' \u200b ' }]],
  ['单选同时自填', [{ questionId: 'q1', optionIds: ['q1_a'], custom: '相反选择' }]],
] as const)('澄清提交拒绝%s并保留待答卡，仍可明确跳过', async (_, answers) => {
  const fx = await createCognitiveFixture((_req, i) => i ? { answer: '继续' } : {
    calls: [{ name: 'ask_user', args: { questions: [
      { question: '用哪种格式？', options: [{ label: '列表' }, { label: '表格' }] },
    ] } }],
  })
  try {
    const parent = await fx.ask('制作清单')
    const id = randomUUID()
    const headers = await fx.privateHeaders()
    const post = (action: string) => fx.app.request(`http://127.0.0.1/api/private/chat/${parent.id}/clarification`, {
      method: 'POST', headers, body: JSON.stringify({ id, cardId: parent.clarification!.id, action, answers: action === 'skip' ? [] : answers }),
    })
    expect((await post('answer')).status).toBe(400)
    expect(fx.chat.get(parent.id)?.clarification?.status).toBe('pending')
    expect(fx.chat.get(id)).toBeUndefined()
    expect((await post('skip')).status).toBe(202)
    expect((await fx.waitTurn(id)).state).toBe('done')
    expect(fx.chat.get(parent.id)?.clarification?.status).toBe('skipped')
  } finally {
    await fx.close()
  }
})

test('压缩前提取尊重后句禁存，不能改用无引文的推断补写', async () => {
  const cases = [
    ['我喜欢绿色', '。请不要记住这个偏好。'],
    ['我喜欢绿色', '。请别记住我的颜色偏好。'],
    ['I like green', ". Don't save my favorite color."],
    ['我常住杭州', '。不要保存这条信息。'],
    ['I like green', ". Please don't remember this preference."],
    ['我喜欢红色', '。别记下来。'],
    ['我喜欢蓝色', '。不要记住我喜欢红色。'],
  ] as const
  const memories = cases.flatMap(([text], i) => [{ turnId: String(i), text, quote: text }, { turnId: String(i), text }])
  const gateway = await startCognitiveMockGateway(() => ({ answer: JSON.stringify({ memories }) }))
  try {
    const candidates = await extractDurableMemories({ base: gateway.origin + '/v1', model: 'sample', key: 'sk-test' },
      cases.map(([text, suffix], i) => ({ id: String(i), question: text + suffix, kind: 'chat', memoryDisabled: 0, tainted: 0 })))
    expect(candidates).toMatchObject([{ text: '我喜欢蓝色', origin: 'owner' }])
  } finally {
    await gateway.close()
  }
})

test.each(['web', 'telegram', 'feishu'] as const)('%s 简码续答继承无痕，原请求重发仍幂等', async sourceChannel => {
  const fx = await createCognitiveFixture((_req, i) => i ? { answer: '继续' } : {
    calls: [{ name: 'ask_user', args: { questions: [
      { question: '怎么出发？', options: [{ label: '步行' }, { label: '乘地铁' }] },
    ] } }],
  })
  try {
    const parent = { id: randomUUID(), question: '规划路线', memoryDisabled: true }
    await fx.chat.askAndWait(parent)
    const reply = { id: randomUUID(), question: sourceChannel === 'feishu' ? '跳过' : '1B', memoryDisabled: false }
    const { turn } = await fx.chat.askAndWait({ ...reply }, { sourceChannel })
    expect(turn).toMatchObject({ state: 'done', memoryDisabled: true })
    expect(fx.chat.get(parent.id)?.clarification?.replyTurnId).toBe(reply.id)
    for (const tool of ['remember', 'forget_memory', 'session_search', 'memory_search', 'memory_read', 'task_progress_read', 'task_progress_update', 'reported_check']) expect(fx.gateway.requests.at(-1)!.tools).not.toContain(tool)
    expect(sessionSearch(fx.db, { aroundTurnId: reply.id }).windowTurns).toEqual([])
    expect(fx.chat.ask(reply, { sourceChannel })).toBe(204)
    expect(fx.chat.ask({ ...parent, memoryDisabled: false })).toBe(409)
  } finally {
    await fx.close()
  }
})

test('后续长对话挤出无痕父轮时，简码续答仍带原任务与引言', async () => {
  const fx = await createCognitiveFixture((_, i) => i ? { answer: '完成' } : { calls: [routeCard] })
  vi.stubEnv('AIDE_TOPIC_CONTEXT_TOKENS', '500')
  try {
    const question = '规划五一去湖边露营的两天行程'
    await fx.chat.askAndWait({ id: randomUUID(), question, memoryDisabled: true })
    fx.db.prepare("INSERT INTO turns(id,kind,state,question,answer) VALUES(?,'task','done','日报',?)")
      .run(randomUUID(), '后台交付'.repeat(200))
    expect(JSON.stringify(recentContext(fx.db, 1))).toContain(question)
    fx.db.prepare("INSERT INTO turns(id,kind,state,question,answer) VALUES(?,'chat','done','插播长讨论',?)")
      .run(randomUUID(), '补充讨论'.repeat(200))
    expect(JSON.stringify(recentContext(fx.db, 1))).not.toContain(question)
    await fx.ask('1B')
    const request = fx.gateway.requests.at(-1)!
    expect(request.tools).not.toContain('session_search')
    expect(request.lastUserPrompt).toContain('原任务请求：' + question)
    expect(request.lastUserPrompt).toContain(routeCard.args.intro)
    expect(request.lastUserPrompt).toContain('怎么出发：方案乙')
  } finally {
    vi.unstubAllEnvs()
    await fx.close()
  }
})

test('重复提交续答编号仅接受相同选择、操作和有效无痕设置，编辑回显保留原始选择', async () => {
  const fx = await createCognitiveFixture((_, i) => i ? { answer: '完成' } : { calls: [routeCard] })
  try {
    const parent = await fx.ask('规划路线')
    const id = randomUUID()
    const headers = await fx.privateHeaders()
    const answers = [{ questionId: 'q1', optionIds: ['q1_a'] }]
    const post = async (changes: object) => (await fx.app.request(`http://127.0.0.1/api/private/chat/${parent.id}/clarification`, {
      method: 'POST', headers, body: JSON.stringify({ id, cardId: parent.clarification!.id, action: 'answer', answers, ...changes }),
    })).status
    expect(await post({})).toBe(202)
    expect(await post({ memoryDisabled: false })).toBe(204)
    expect(await post({ memoryDisabled: true })).toBe(409)
    expect(await post({ answers: [{ questionId: 'q1', optionIds: ['q1_b'] }] })).toBe(409)
    expect(await post({ action: 'skip', answers: [] })).toBe(409)
    expect(await post({ answers: [] })).toBe(400)
    await fx.waitTurn(id)
    const original = fx.chat.get(parent.id)!.seq
    for (const [text, status] of [['1B', 'answered'], ['跳过', 'skipped'], ['改走山路', 'superseded']] as const) {
      expect(fx.chat.edit(id, text)).toBe(202)
      await fx.waitTurn(id)
      const card = fx.chat.get(parent.id)!
      expect(card.seq).toBeGreaterThan(original)
      expect(card.clarification).toMatchObject({
        status, answers: text === '1B' ? [{ questionId: 'q1', optionIds: ['q1_b'] }] : [],
      })
      expect(await post({})).toBe(409)
      expect(fx.db.prepare('SELECT selection_json FROM turn_clarifications WHERE reply_turn_id=?').pluck().get(id))
        .toBe(JSON.stringify(answers))
    }
  } finally {
    await fx.close()
  }
})

test('编辑续答时仅彻底换题才能再发卡，简码、题头和保留的选择仍属于原任务', async () => {
  const budget = { question: '晚餐预算？', options: [{ label: '人均200元', description: '含饮料' }, { label: '不限' }] }
  const light = { question: '每天有多久日照？', options: [{ label: '半天' }, { label: '全天' }] }
  const fx = await createCognitiveFixture(({ toolOutputs }, i) => toolOutputs.length ? { answer: toolOutputs[0]! } :
    { calls: [{ name: 'ask_user', args: { questions: [i ? light : budget] } }] })
  try {
    const parent = await fx.ask('安排一顿晚餐')
    const id = randomUUID()
    expect(fx.chat.submitClarification(parent.id, {
      id, cardId: parent.clarification!.id, action: 'answer', answers: [{ questionId: 'q1', optionIds: ['q1_a'] }],
    })).toBe(202)
    expect((await fx.waitTurn(id)).answer).toContain('按已有信息直接继续')
    for (const text of ['1A', '跳过', '- 晚餐预算：\n改为300元', '人均200元（含饮料）\n安排露天座', '人均200元']) {
      expect(fx.chat.edit(id, text)).toBe(202)
      const turn = await fx.waitTurn(id)
      expect.soft(turn.clarification, text).toBeNull()
      expect.soft(turn.answer, text).toContain('按已有信息直接继续')
    }
    const request = '帮我设计一套阳台种植计划'
    expect(fx.chat.edit(id, request)).toBe(202)
    const edited = await fx.waitTurn(id)
    expect(fx.chat.get(parent.id)?.clarification).toMatchObject({ status: 'superseded', replyTurnId: id })
    expect(fx.gateway.requests.at(-1)!.lastUserPrompt).toContain(request)
    expect(edited.clarification).toMatchObject({ status: 'pending', questions: [{ question: light.question }] })
    const answer = await fx.ask('1B')
    expect(fx.chat.get(id)?.clarification).toMatchObject({ status: 'answered', replyTurnId: answer.id })
    expect(fx.gateway.requests.at(-1)!.lastUserPrompt).toContain('每天有多久日照：全天')
  } finally {
    await fx.close()
  }
})
