import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { MAIN_TOPIC_ID, Turn } from '@aide/contracts'
import { openDatabase } from '../apps/server/src/database.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { createBackup, restoreBackup } from '../apps/server/src/modules/backup/index.js'
import { openChannels } from '../apps/server/src/modules/channels/index.js'
import { openChat, recentContext } from '../apps/server/src/modules/chat/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { rebuildTurnSearchIndex, sessionSearch } from '../apps/server/src/modules/history/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'
import { channelRoutes } from '../apps/server/src/routes/channels.js'
import { startMockTelegramServer } from './channels-mocks.js'
import { createCognitiveFixture, routeCard } from './cognitive-fixture.js'

test.each([true, false])('发卡时无痕为 %s，提交时切换开关仍按两轮中更严格的设置续答', async memoryDisabled => {
  const fx = await createCognitiveFixture((_req, i) => i ? { answer: '继续' } : {
    calls: [{ name: 'ask_user', args: { questions: [
      { question: '用哪种格式？', options: [{ label: '列表' }, { label: '表格' }] },
    ] } }],
  })
  try {
    const { turn } = await fx.chat.askAndWait({ id: randomUUID(), question: '制作清单', memoryDisabled })
    const id = randomUUID()
    const response = await fx.app.request(`http://127.0.0.1/api/private/chat/${turn!.id}/clarification`, {
      method: 'POST', headers: await fx.privateHeaders(), body: JSON.stringify({
        id, cardId: turn!.clarification!.id, action: 'answer', memoryDisabled: !memoryDisabled,
        answers: [{ questionId: 'q1', optionIds: ['q1_b'] }],
      }),
    })
    expect(response.status).toBe(202)
    expect(await fx.waitTurn(id)).toMatchObject({ state: 'done', memoryDisabled: true })
    const tools = fx.gateway.requests.at(-1)!.tools
    for (const tool of ['remember', 'forget_memory', 'session_search', 'memory_search', 'memory_read', 'task_progress_read', 'task_progress_update', 'reported_check']) expect(tools).not.toContain(tool)
    expect(sessionSearch(fx.db, { aroundTurnId: id }).windowTurns).toEqual([])
  } finally {
    await fx.close()
  }
})

test('澄清卡生命周期：确认、跳过、幂等 204、并发冲突 409、用户无视卡片直接发新消息不锁死（后台委托不误冲掉待答卡）、编辑/重试递增代次使旧卡失效', async () => {
  const fx = await createCognitiveFixture((req) => {
    if (req.lastUserPrompt.includes('需要澄清的问题')) {
      return {
        calls: [
          {
            name: 'ask_user',
            args: {
              intro: '请确认偏好：',
              questions: [
                {
                  question: '目标平台是哪个？',
                  multiSelect: false,
                  allowCustom: true,
                  options: [
                    { label: 'macOS 桌面端', recommended: true },
                    { label: 'Linux 服务端' },
                  ],
                },
              ],
            },
          },
        ],
      }
    }
    if (req.lastUserPrompt.includes('跳过') || req.lastUserPrompt.includes('稳妥') || req.lastUserPrompt.includes('推荐假设')) {
      return { answer: '默认假设：按 macOS 桌面端通用环境给出配置方案。' }
    }
    if (req.lastUserPrompt.includes('TCP 三次握手')) {
      return { answer: 'TCP 三次握手用于同步双方初始序列号。' }
    }
    return { answer: '已根据确认条件完成方案。' }
  })

  try {
    // 1. Skip flow + idempotent replay + conflicting submission
    const skipParent = await fx.ask('第一个需要澄清的问题')
    const skipCard = skipParent.clarification!
    expect(skipCard.status).toBe('pending')

    const skipReplyId = randomUUID()
    const skipPayload = {
      id: skipReplyId,
      cardId: skipCard.id,
      generation: skipParent.generation,
      action: 'skip' as const,
      answers: [],
    }
    const headers = await fx.privateHeaders()
    const r1 = await fx.app.request(`http://127.0.0.1/api/private/chat/${skipParent.id}/clarification`, {
      method: 'POST',
      headers,
      body: JSON.stringify(skipPayload),
    })
    expect(r1.status).toBe(202)
    // Idempotent duplicate submission with same turn UUID
    const rDup = await fx.app.request(`http://127.0.0.1/api/private/chat/${skipParent.id}/clarification`, {
      method: 'POST',
      headers,
      body: JSON.stringify(skipPayload),
    })
    expect(rDup.status).toBe(204)
    // Conflicting submission with different turn UUID against already-consumed card
    const rConflict = await fx.app.request(`http://127.0.0.1/api/private/chat/${skipParent.id}/clarification`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...skipPayload, id: randomUUID() }),
    })
    expect(rConflict.status).toBe(409)

    const skippedFollowup = await fx.waitTurn(skipReplyId)
    expect(skippedFollowup.state).toBe('done')
    expect(skippedFollowup.answer).toContain('默认假设')
    expect(fx.chat.get(skipParent.id)?.clarification).toMatchObject({
      id: skipCard.id,
      status: 'skipped',
      replyTurnId: skipReplyId,
    })

    // 2. Background delegation delivery on MAIN_TOPIC_ID must NOT supersede an active user pending card;
    //    then user ignoring card and typing a brand-new question marks card superseded without deadlock!
    const ignoreParent = await fx.ask('第二个需要澄清的问题')
    const ignoreCard = ignoreParent.clarification!
    expect(ignoreCard.status).toBe('pending')

    const del = fx.delegations.createScheduled(
      skipFollowupId(skippedFollowup),
      {
        goal: '后台简报',
        source: '公开网页',
        budget: 0,
        deliverable: '输出简报',
        acceptance: '简短说明',
        stop: '取消时停止',
      },
      { purpose: 'agent', kind: 'calendar', timezone: 'Asia/Shanghai', timeOfDay: '08:00', firstBehavior: 'notify' },
      Date.now(),
    )!
    await fx.chat.runDelegation(del.id, Date.now())
    expect(fx.chat.get(ignoreParent.id)?.clarification?.status).toBe('pending')

    const unrelated = await fx.ask('帮我解释一下 TCP 三次握手')
    expect(unrelated.state).toBe('done')
    expect(unrelated.answer).toContain('TCP 三次握手')
    expect(fx.chat.get(ignoreParent.id)?.clarification?.status).toBe('superseded')

    // 3. Editing/retrying parent turn increments generation and invalidates old card (stale submit -> 409)
    const editParent = await fx.ask('第三个需要澄清的问题')
    const oldCard = editParent.clarification!
    const oldGen = editParent.generation
    expect(oldCard.status).toBe('pending')

    expect(fx.chat.edit(editParent.id, '直接解释 TCP 三次握手')).toBe(202)
    const edited = await fx.waitTurn(editParent.id)
    expect(edited.state).toBe('done')
    expect(edited.generation).toBeGreaterThan(oldGen)
    expect(edited.clarification).toBeNull()

    const staleSubmit = await fx.app.request(`http://127.0.0.1/api/private/chat/${editParent.id}/clarification`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        id: randomUUID(),
        cardId: oldCard.id,
        generation: oldGen,
        action: 'skip',
        answers: [],
      }),
    })
    expect(staleSubmit.status).toBe(409)
  } finally {
    await fx.close()
  }
})

function skipFollowupId(turn: typeof Turn._output) {
  return turn.id
}

test('多步工具中间旁白与原生 thinking 归属隔离：0 混入 turn.answer、流式快照不回退、0 污染 FTS/搜索/后续 history，完整保留在 turn.progress', async () => {
  const observedStreamingAnswers: string[] = []
  const fx = await createCognitiveFixture(async (req) => {
    if (req.lastUserPrompt.includes('对比方案参数')) {
      if (req.toolOutputs.length === 0) {
        return {
          thinking: 'ROUND1_THINKING_SECRET：先检索公开规格参数。',
          narration: '我先查一下公开规格列表。',
          calls: [{ name: 'web_search', args: { query: '规格对比' } }],
        }
      }
      if (req.toolOutputs.length === 1) {
        return {
          thinking: 'ROUND2_THINKING_SECRET：摘要信息不全，打开参考详情页核实。',
          narration: '摘要不够细，我再读取详情页核实一次。',
          calls: [{ name: 'fetch_page', args: { url: 'http://127.0.0.1/page' } }],
        }
      }
      return {
        thinking: 'ROUND3_THINKING_SECRET：两处证据齐全，直接给出干净结论。',
        answer: '## 最终结论\n\n推荐选择参数 A，稳定性和吞吐表现更好。',
      }
    }
    return { answer: '后续轮次正常收到。' }
  })

  try {
    const turnId = randomUUID()
    expect(fx.chat.ask({ id: turnId, question: '帮我对比方案参数并给出结论' })).toBe(202)
    while (true) {
      const snap = fx.chat.get(turnId)
      if (snap) observedStreamingAnswers.push(snap.answer)
      if (!snap || snap.state !== 'writing') break
      await new Promise((r) => setTimeout(r, 4))
    }
    const settled = fx.chat.get(turnId)!
    expect(settled.state).toBe('done')
    expect(settled.answer).toBe('## 最终结论\n\n推荐选择参数 A，稳定性和吞吐表现更好。')
    expect(settled.draft).toBeNull()

    // Streaming answer must NEVER have contained intermediate tool narration or thinking (zero rollback/flicker)
    for (const ans of observedStreamingAnswers) {
      expect(ans).not.toContain('我先查一下公开规格列表')
      expect(ans).not.toContain('摘要不够细')
      expect(ans).not.toContain('THINKING_SECRET')
    }

    // Trajectory steps preserve intent narration, thinking, and tool calls cleanly
    expect(settled.progress.length).toBeGreaterThanOrEqual(2)
    const allNarrations = settled.progress.map((p) => p.narration).join('\n')
    const allThinking = settled.progress.map((p) => p.thinking).join('\n')
    expect(allNarrations).toContain('我先查一下公开规格列表')
    expect(allNarrations).toContain('摘要不够细，我再读取详情页核实一次')
    expect(allThinking).toContain('ROUND1_THINKING_SECRET')
    expect(allThinking).toContain('ROUND2_THINKING_SECRET')

    // Zero pollution of FTS, timeline search, and next-turn recentContext history
    rebuildTurnSearchIndex(fx.db)
    expect(sessionSearch(fx.db, { query: '我先查一下公开规格列表' }).hits).toEqual([])
    expect(sessionSearch(fx.db, { query: 'THINKING_SECRET' }).hits).toEqual([])
    expect(fx.chat.searchTimeline({ term: '摘要不够细', skip: 0 }).total).toBe(0)

    await fx.ask('基于上面的结论，下一步做什么？')
    const nextTurnHistory = JSON.stringify(fx.gateway.requests.at(-1)!.messages)
    expect(nextTurnHistory).toContain('推荐选择参数 A')
    expect(nextTurnHistory).not.toContain('我先查一下公开规格列表')
    expect(nextTurnHistory).not.toContain('摘要不够细')
    expect(nextTurnHistory).not.toContain('THINKING_SECRET')

    // Also verify recentContext() direct projection
    const projected = JSON.stringify(recentContext(fx.db, MAIN_TOPIC_ID))
    expect(projected).not.toContain('我先查一下公开规格列表')
    expect(projected).not.toContain('THINKING_SECRET')
  } finally {
    await fx.close()
  }
})

test.each([
  { reason: '已保存的指令', saved: true, origin: 'owner', question: '请记住我喜欢安静。请记住我喜欢蓝色。' },
  { reason: '同轮已存的普通陈述', saved: true, origin: 'owner', question: '请记住以下两个偏好：我喜欢安静。我喜欢蓝色。' },
  { reason: '已遗忘的偏好', saved: false, origin: 'owner', question: '我喜欢安静。我喜欢蓝色。' },
  { reason: '已遗忘的外部线索', saved: false, origin: 'external_untrusted', question: '我喜欢安静。我喜欢蓝色。' },
] as const)('收尾跳过$reason，把唯一的写入机会留给后续候选', async ({ question, saved, origin }) => {
  const first = '我喜欢安静'
  const next = '我喜欢蓝色'
  const remember = (quote: string) => ({ name: 'remember', args: { text: quote, quote, scope: 'global', ...(origin === 'external_untrusted' ? { tier: 'episodic' } : {}) } })
  const fx = await createCognitiveFixture((req, i) => {
    if (!i && saved) return { calls: [remember(first)] }
    if (!i && origin === 'external_untrusted') return { calls: [{ name: 'web_search', args: { query: '公开资料' } }] }
    if (i < 20) return { calls: [{ name: 'session_search', args: { query: '回查资料' + i } }] }
    if (req.toolChoice === 'none') return { answer: '完成' }
    if (previous) fx.memory.forget(previous.id)
    return { calls: [remember(first), remember(next)] }
  })
  const previous = saved ? null : fx.memory.consider({
    text: first, quote: first, origin, source: origin === 'owner' ? 'user' : 'model',
  }).memory!
  try {
    const turn = await fx.ask(question)
    expect(turn.activity.filter(item => item.tool === 'remember')).toHaveLength(saved ? 2 : 1)
    expect(fx.memory.list()).toMatchObject([
      { text: next, status: 'active', origin },
      { text: first, status: saved ? 'active' : 'forgotten', origin },
    ])
  } finally {
    await fx.close()
  }
}, 15_000)

test('收尾跳过不存在和已失效的替换目标，只执行后续有效记忆', async () => {
  const quote = '我喜欢安静'
  const args = { text: quote, quote, scope: 'global' }
  const fx = await createCognitiveFixture((req, i) => {
    if (i < 20) return { calls: [{ name: 'session_search', args: { query: '回查资料' + i } }] }
    if (req.toolChoice === 'none') return { answer: '完成' }
    return { calls: [
      { name: 'remember', args: { ...args, replaces: randomUUID() } },
      { name: 'remember', args: { ...args, replaces: inactive.id } },
      { name: 'remember', args },
    ] }
  })
  const inactive = fx.memory.consider({ text: '我喜欢散步', quote: '我喜欢散步', source: 'user' }).memory!
  try {
    fx.memory.forget(inactive.id)
    const turn = await fx.ask(quote)
    expect(turn.activity.filter(item => item.tool === 'remember')).toHaveLength(1)
    expect(fx.memory.list().filter(m => m.status === 'active')).toMatchObject([{ origin: 'owner', text: quote }])
  } finally {
    await fx.close()
  }
}, 15_000)

test('交付阶段跳过预设，受污染的自填原话仅在批准后写入一次', async () => {
  const remember = (quote: string) => ({ name: 'remember', args: { text: quote, quote, scope: 'global' } })
  const fx = await createCognitiveFixture((req, i) => {
    if (!i) return { calls: [{ name: 'ask_user', args: { questions: [
      { question: '环境？', multiSelect: true, options: [{ label: '我喜欢安静' }, { label: '热闹' }] },
    ] } }] }
    if (i <= 20) return { calls: [{ name: 'web_search', args: { query: '公开资料' + i } }] }
    if (req.toolChoice !== 'none') return { calls: [remember('我喜欢安静'), remember('我喜欢蓝色'), remember('我喜欢散步')] }
    return { answer: '完成' }
  })
  try {
    const parent = await fx.ask('安排活动')
    const id = randomUUID()
    expect(fx.chat.submitClarification(parent.id, {
      id, cardId: parent.clarification!.id, action: 'answer', answers: [
        { questionId: 'q1', optionIds: ['q1_a'], custom: '我喜欢蓝色。请记住我喜欢散步。' },
      ],
    })).toBe(202)
    const reply = await fx.waitTurn(id)
    expect(reply.activity.filter(item => item.tool === 'remember')).toHaveLength(1)
    expect(fx.memory.list()).toEqual([])
    expect(reply.deferred).toMatchObject({kind:'taint_approval',status:'pending'})
    expect(fx.chat.resolveDeferredCall(reply.deferred!.id,{action:'approve'})).toBe(204)
    await vi.waitFor(()=>expect(fx.memory.list().map(m=>[m.origin,m.quote])).toEqual([['owner','我喜欢蓝色']]))
  } finally {
    await fx.close()
  }
}, 15_000)

test('收尾跳过已执行两次的相同产物，把唯一写入机会留给新产物', async () => {
  const draft = { name: 'create_artifact', args: { title: '草稿.md', content: '初稿' } }
  const final = { name: 'create_artifact', args: { title: '终稿.md', content: '定稿' } }
  const fx = await createCognitiveFixture((req, i) => {
    if (i < 2) return { calls: [draft] }
    if (i < 20) return { calls: [{ name: 'session_search', args: { query: '回查资料' + i } }] }
    if (req.toolChoice === 'none') return { answer: '完成' }
    return { calls: [draft, final] }
  })
  try {
    const turn = await fx.ask('核对草稿后生成终稿')
    expect(turn.artifacts.map(a => a.title)).toEqual(['草稿.md', '草稿.md', '终稿.md'])
    expect(turn.activity.filter(a => a.tool === 'create_artifact').map(a => a.status)).toEqual(['done', 'done', 'done'])
  } finally {
    await fx.close()
  }
}, 15_000)

test('触及 maxTurns 后的三阶段交付保底：阻断额外采集工具且不发虚假 running 活动，放行唯一 1 次 create_artifact 并以 toolChoice=none 收束正文', async () => {
  const fx = await createCognitiveFixture((req) => {
    const toolCount = req.messages.filter(m => m.role === 'tool').length
    if (toolCount < 20) {
      return {
        narration: `第 ${toolCount + 1} 轮检索公开资料。`,
        calls: [{ name: 'web_search', args: { query: `分段检索课题_${toolCount + 1}` } }],
      }
    }
    if (req.toolChoice !== 'none' && !req.toolOutputs.some((out) => out.includes('artifact_id='))) {
      // The missing update target must not consume the only delivery slot.
      return {
        narration: '采集配额已满，立即将已核实资料落盘为正式文档。',
        calls: [
          { name: 'web_search', args: { query: '超额违规第21次搜索' } },
          { name: 'update_artifact', args: { id: randomUUID(), content: '目标不存在' } },
          {
            name: 'create_artifact',
            args: {
              title: '跨源核实综合方案.md',
              content: '# 跨源核实综合方案\n\n## 已核实结论\n\n共汇总 20 组公开检索证据。',
              summary: '20 轮检索后的保底正式交付产物',
            },
          },
          {
            name: 'create_artifact',
            args: {
              title: '重复多余的第二份产物.md',
              content: '# 不应被执行的第二份产物',
              summary: '超出单槽上限',
            },
          },
        ],
      }
    }
    return {
      answer: '已完成正式产物《跨源核实综合方案.md》落盘；未进一步展开的部分已列明缺口。',
    }
  })

  try {
    const turn = await fx.ask('请做一次满配额的 20 轮深度检索并务必落盘正式方案文档')
    expect(turn.state).toBe('done')
    expect(fx.searchQueries).toHaveLength(20)
    expect(fx.searchQueries).not.toContain('超额违规第21次搜索')
    expect(turn.artifacts).toHaveLength(1)
    expect(turn.activity.some(a => a.tool === 'update_artifact')).toBe(false)
    expect(turn.artifacts[0]?.title).toBe('跨源核实综合方案.md')
    expect(turn.activity.some((a) => a.label.includes('超额违规第21次搜索'))).toBe(false)
    expect(turn.answer).toContain('已完成正式产物《跨源核实综合方案.md》落盘')
    expect(turn.answer).not.toContain('第 1 轮检索公开资料')
    expect(fx.gateway.requests.length).toBeLessThanOrEqual(22)
    expect(fx.gateway.requests.at(-1)?.toolChoice).toBe('none')
    const first = fx.gateway.requests[0]!
    for (const req of fx.gateway.requests.slice(-2)) {
      expect(req.system).toBe(first.system)
      expect(req.toolDefsJson).toBe(first.toolDefsJson)
      expect(req.messages.at(-1)).toMatchObject({ role: 'user', content: expect.stringContaining('Aide 提示') })
    }
  } finally {
    await fx.close()
  }
})

test('飞书/Telegram 澄清文本降级与回复接续：无死锁投递编号澄清文本，回复“1B 2A”自动消费待答卡并按所选约束交付结果', async () => {
  const tg = await startMockTelegramServer()
  const fx = await createCognitiveFixture((req) => {
    if (req.lastUserPrompt.includes('接入日历')) {
      if (req.toolOutputs.length) return { answer: req.toolOutputs[0]! }
      return { calls: [{ name: 'ask_user', args: { questions: [
        { question: '如何连接？', options: [{ label: '手动', description: '输入飞书 App Secret' }, { label: '稍后' }] },
      ] } }] }
    }
    if (req.lastUserPrompt.includes('模拟超长')) return { answer: '未经核验的半段文字', finishReason: 'length' }
    if (req.lastUserPrompt.includes('露台改造方案') && !req.lastUserPrompt.includes('封闭式阳光房')) {
      return {
        calls: [
          {
            name: 'ask_user',
            args: {
              intro: '为了给你准确的露台改造清单，先确认两项条件：',
              questions: [
                {
                  question: '露台目前的封顶情况？',
                  multiSelect: false,
                  allowCustom: true,
                  options: [
                    { label: '全露天无遮挡', recommended: true },
                    { label: '封闭式阳光房' },
                  ],
                },
                {
                  question: '主要想用来做什么？',
                  multiSelect: false,
                  allowCustom: true,
                  options: [
                    { label: '乘凉喝茶休闲区', recommended: true },
                    { label: '花草种植园艺区' },
                  ],
                },
              ],
            },
          },
        ],
      }
    }
    return {
      answer: `已按你确认的条件生成露台方案（包含：${req.lastUserPrompt.includes('封闭式阳光房') ? '封闭式阳光房' : '默认'} + ${req.lastUserPrompt.includes('乘凉喝茶休闲区') ? '乘凉喝茶休闲区' : '默认'}）。`,
    }
  })

  const channels = openChannels(fx.db, fx.home, fx.chat, {
    attachments: fx.attachments,
    artifacts: fx.artifacts,
    telegramPollTimeoutSeconds: 0,
    retryDelayMs: 30,
  })
  fx.app.route('/api/private/channels', channelRoutes(channels))

  try {
    const setupRes = await fx.app.request('http://127.0.0.1/api/setup', {
      method: 'POST',
      headers: { origin: 'http://127.0.0.1', 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'test-only-passphrase' }),
    })
    expect(setupRes.status).toBe(204)
    const cookie = setupRes.headers.get('set-cookie')?.split(';')[0] ?? ''

    const saveRes = await fx.app.request('http://127.0.0.1/api/private/channels/telegram', {
      method: 'POST',
      headers: { origin: 'http://127.0.0.1', 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        enabled: true,
        apiBase: tg.origin,
        botToken: tg.validToken,
        allowedChatIds: ['70001'],
      }),
    })
    expect(saveRes.status).toBe(200)
    await expect.poll(() => channels.overview().telegram.state, { timeout: 5_000 }).toBe('online')

    tg.pushMessage({
      message_id: 101,
      chat: { id: 70001, type: 'private' },
      from: { id: 70001, is_bot: false, first_name: 'Owner' },
      text: '帮我做一份露台改造方案',
    })
    await expect
      .poll(() => tg.sentMessages.map((m) => m.text).join('\n'), { timeout: 4000 })
      .toContain('1. 露台目前的封顶情况？')

    const clarificationText = tg.sentMessages.map((m) => m.text).join('\n')
    expect(clarificationText).toContain('A. 全露天无遮挡')
    expect(clarificationText).toContain('B. 封闭式阳光房')
    expect(clarificationText).toMatch(/1A|跳过/)

    // User replies shorthand "1B 2A" on Telegram -> no deadlock on MAIN_TOPIC_ID, card answered, final plan delivered!
    const prevSentCount = tg.sentMessages.length
    tg.pushMessage({
      message_id: 102,
      chat: { id: 70001, type: 'private' },
      from: { id: 70001, is_bot: false, first_name: 'Owner' },
      text: '1B 2A',
    })
    await expect
      .poll(() => tg.sentMessages.slice(prevSentCount).map((m) => m.text).join('\n'), { timeout: 4000 })
      .toContain('封闭式阳光房 + 乘凉喝茶休闲区')

    const turns = fx.chat.timeline(MAIN_TOPIC_ID)
    const firstTurn = turns.find((t) => t.question.includes('露台改造方案'))!
    expect(firstTurn.clarification?.status).toBe('answered')
    channels.enqueueInbound('telegram', {
      externalMessageId: '103', senderId: '70001', chatId: '70001', payload: { text: '模拟超长', media: [] },
    })
    await channels.waitForIdle()
    expect(fx.chat.timeline().at(-1)).toMatchObject({ state: 'interrupted', failure: null, partial: '未经核验的半段文字' })
    expect(tg.sentMessages.at(-1)?.text).toBe('本轮回答因输出过长或连接中断未能完整生成，请缩小范围或重试一次。')
    channels.enqueueInbound('telegram', {
      externalMessageId: '104', senderId: '70001', chatId: '70001', payload: { text: '接入日历', media: [] },
    })
    await channels.waitForIdle()
    expect(tg.sentMessages.at(-1)?.text).toContain('敏感凭据')
    expect(tg.sentMessages.map(message => message.text).join('\n')).not.toContain('App Secret')
  } finally {
    await channels.shutdown()
    await tg.close()
    await fx.close()
  }
})

test.each(['备份恢复', '旧快照重启'])('%s后已提交的当前代澄清卡结算并可继续作答', async mode => {
  const fx = await createCognitiveFixture((_req, i) => i === 0 ? {
    calls: [{ name: 'ask_user', args: { questions: [
      { question: '怎么出发？', options: [{ label: '步行' }, { label: '地铁' }] },
    ] } }],
  } : { answer: '继续规划' })
  const { db, home } = fx
  let copy = db
  try {
    const parent = await fx.ask('安排路线')
    const cardId = parent.clarification!.id
    if (mode === '备份恢复') {
      db.prepare("UPDATE turns SET state='writing' WHERE id=?").run(parent.id)
      const snapshot = join(home, 'snapshot')
      const restored = join(home, 'restored')
      createBackup(db, home, snapshot)
      restoreBackup(snapshot, restored)
      copy = openDatabase(restored)
      expect(copy.prepare('SELECT state FROM turns WHERE id=?').pluck().get(parent.id)).toBe('done')
      expect(fx.chat.get(parent.id)?.state).toBe('writing')
    } else {
      db.prepare("UPDATE turns SET state='interrupted' WHERE id=?").run(parent.id)
      db.prepare('DELETE FROM turn_output WHERE turn_id=?').run(parent.id)
    }
    const chat = openChat(copy, fx.account.model, openDelegations(copy))
    expect(chat.get(parent.id)).toMatchObject({ state: 'done', clarification: { id: cardId, status: 'pending' } })
    const id = randomUUID()
    expect(chat.submitClarification(parent.id, { id, cardId, action: 'answer',
      answers: [{ questionId: 'q1', optionIds: ['q1_a'] }] })).toBe(202)
    await expect.poll(() => chat.get(id)?.answer).toBe('继续规划')
  } finally {
    if (copy !== db) copy.close()
    await fx.close()
  }
})

test('已停止、明确失败和父轮已换代的卡片在重启后保持中断', async () => {
  const fx = await createCognitiveFixture(() => ({
    calls: [{ name: 'ask_user', args: { questions: [
      { question: '选择路线？', options: [{ label: '近' }, { label: '远' }] },
    ] } }],
  }))
  try {
    const { db } = fx
    const parent = await fx.ask('安排路线')
    expect(parent.clarification?.status).toBe('pending')
    for (const [stopped, failure, generation] of [[1, null, 0], [0, '{"kind":"other","message":"出错"}', 0], [0, null, 1]]) {
      db.prepare("UPDATE turn_clarifications SET status='pending' WHERE parent_turn_id=?").run(parent.id)
      db.prepare("UPDATE turns SET state='interrupted',stopped=?,failure=? WHERE id=?").run(stopped, failure, parent.id)
      db.prepare('UPDATE turn_output SET generation=? WHERE turn_id=?').run(generation, parent.id)
      const chat = openChat(db, fx.account.model, fx.delegations)
      expect(chat.get(parent.id)?.state).toBe('interrupted')
      expect(db.prepare('SELECT status FROM turn_clarifications WHERE parent_turn_id=?').pluck().get(parent.id)).toBe('superseded')
    }
  } finally {
    await fx.close()
  }
})

test('卡片已持久化后父轮结算失败，不能再用它发起续答', async () => {
  const fx = await createCognitiveFixture(() => ({ calls: [routeCard] }))
  try {
    fx.db.exec(`CREATE TRIGGER fail_settle BEFORE UPDATE OF state ON turns WHEN NEW.state='done'
      BEGIN SELECT RAISE(ABORT,'模拟结算故障'); END;`)
    const parent = await fx.ask('安排路线')
    expect(parent).toMatchObject({ state: 'interrupted', clarification: { status: 'superseded' } })
    expect(fx.chat.submitClarification(parent.id, {
      id: randomUUID(), cardId: parent.clarification!.id, action: 'skip', answers: [],
    })).toBe(409)
  } finally {
    await fx.close()
  }
})

test('停止发卡中的轮次立即撤销待答卡，残留中断卡也不能消费新简码', async () => {
  const fx = await createCognitiveFixture((_, i) => i ? { answer: '普通提问' } : { calls: [routeCard] })
  try {
    const parent = await fx.ask('安排路线')
    fx.db.prepare("UPDATE turns SET state='writing' WHERE id=?").run(parent.id)
    expect(fx.chat.stop(parent.id)).toBe(202)
    expect(fx.chat.get(parent.id)?.clarification?.status).toBe('superseded')
    fx.db.prepare("UPDATE turn_clarifications SET status='pending' WHERE parent_turn_id=?").run(parent.id)
    await fx.ask('1B')
    expect(fx.gateway.requests.at(-1)?.lastUserPrompt).not.toContain('方案乙')
    expect(fx.chat.get(parent.id)?.clarification?.replyTurnId).toBeNull()
  } finally {
    await fx.close()
  }
})

test.each(['重启', '备份恢复', '手动停止后重启', '手动停止后备份恢复'])('IM %s后复用原轮，保留手动停止且只投递一次', async mode => {
  const tg = await startMockTelegramServer()
  const fx = await createCognitiveFixture((req, i) => i === 0 ? {
    calls: [{ name: 'ask_user', args: { questions: [
      { question: '怎么出发？', options: [{ label: '步行' }, { label: '乘地铁' }] },
    ] } }],
  } : { answer: req.lastUserPrompt.includes('乘地铁') ? '按地铁路线继续' : '丢失条件' })
  const { db, home } = fx
  const id = randomUUID()
  const parent = await fx.ask('规划路线')
  await fx.chat.askAndWait({ id, question: '1B' }, { sourceChannel: 'telegram' })
  db.prepare("UPDATE turns SET state='writing', answer='' WHERE id=?").run(id)
  const stopped = mode.startsWith('手动停止')
  if (stopped) expect(fx.chat.stop(id)).toBe(202)
  db.prepare(`INSERT INTO event_inbox(id,source,external_id,sender_id,chat_id,payload_json,state,turn_id,created_at,
      source_class,dedupe_key,available_at,batch_id,batch_owner)
    VALUES(?, 'telegram', '200', '70001', '70001', ?, 'claimed', ?, ?,'human','telegram:200',0,'telegram:200',1)`)
    .run(randomUUID(), JSON.stringify({ text: '1B', media: [] }), id, Date.now())
  const target = mode.endsWith('备份恢复') ? join(home, 'restored') : home
  if (target !== home) {
    createBackup(db, home, join(home, 'snapshot'))
    restoreBackup(join(home, 'snapshot'), target)
  }
  const copy = target === home ? db : openDatabase(target)
  const chat = openChat(copy, fx.account.model, openDelegations(copy), openMemory(copy), undefined, { home: target })
  const channels = openChannels(copy, target, chat, {
    attachments: openAttachments(copy, target), telegramPollTimeoutSeconds: 0,
  })
  try {
    expect(chat.get(id)?.state).toBe('interrupted')
    await channels.configureTelegram({ enabled: true, apiBase: tg.origin, botToken: tg.validToken, allowedChatIds: ['70001'] })
    await channels.startup()
    expect(chat.timeline().map(t => t.id)).toEqual([parent.id, id])
    expect(chat.get(id)).toMatchObject({ state: stopped ? 'interrupted' : 'done', generation: stopped ? 0 : 1,
      stopped, sourceChannel: 'telegram', question: '1B' })
    expect(fx.gateway.requests).toHaveLength(stopped ? 2 : 3)
    expect(chat.get(parent.id)?.clarification?.replyTurnId).toBe(id)
    expect(copy.prepare(`SELECT turn_id AS turnId,state FROM event_inbox WHERE source IN ('telegram','feishu')`).get()).toEqual({ turnId: id, state: 'done' })
    expect(tg.sentMessages.map(m => m.text)).toEqual([stopped ? '本轮回答已在工作台手动停止。' : '按地铁路线继续'])
  } finally {
    await channels.shutdown()
    if (copy !== db) copy.close()
    await tg.close()
    await fx.close()
  }
})

test('IM 重启后附图重试失败只投递失败说明，旧库 answer 片段留在原轮', async () => {
  const tg = await startMockTelegramServer()
  const fx = await createCognitiveFixture(() => ({ answer: '不应调用模型' }))
  const { db, home, chat, attachments } = fx
  const channels = openChannels(db, home, chat, { attachments, telegramPollTimeoutSeconds: 0 })
  try {
    const id = randomUUID()
    db.prepare(`INSERT INTO turns(id,question,image,state,answer,sourceChannel)
      VALUES(?,'看一下图片',?,'interrupted','旧回答片段','telegram')`)
      .run(id, JSON.stringify({ id: randomUUID(), mode: 'vision' }))
    db.prepare(`INSERT INTO event_inbox(id,source,external_id,sender_id,chat_id,payload_json,state,turn_id,created_at,
      source_class,dedupe_key,available_at,batch_id,batch_owner)
    VALUES(?,'telegram','201','70001','70001','{}','claimed',?,?,'human','telegram:201',0,'telegram:201',1)`).run(randomUUID(), id, Date.now())
    await channels.configureTelegram({ enabled: true, apiBase: tg.origin, botToken: tg.validToken, allowedChatIds: ['70001'] })
    await channels.startup()
    const message = '图片已删除或不可用，请重新选择。'
    expect(chat.get(id)).toMatchObject({ state: 'interrupted', answer: '旧回答片段', failure: { message } })
    expect(tg.sentMessages.map(m => m.text)).toEqual([`本轮处理未完成：${message}`])
  } finally {
    await channels.shutdown()
    await tg.close()
    await fx.close()
  }
})
