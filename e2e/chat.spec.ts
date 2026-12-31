import { test, expect, type Page } from '@playwright/test'
import { createServer, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { start, setup } from './fixture.js'

function chunk(res: ServerResponse, text: string, done = false) {
  res.write(
    'data: ' +
      JSON.stringify({
        choices: [
          {
            index: 0,
            delta: { content: text },
            finish_reason: done ? 'stop' : null,
          },
        ],
      }) +
      '\n\n',
  )
  if (done) res.end('data: [DONE]\n\n')
}
async function chat(
  page: Page,
  respond: (res: ServerResponse, n: number) => void,
) {
  const calls: { role: string; content: string }[][] = []
  const rawCalls: { role: string; content: string }[][] = []
  const provider = createServer(async (req, res) => {
    req.setEncoding('utf8')
    let body = ''
    for await (const part of req) body += part
    const input = JSON.parse(body)
    if (!input.stream) {
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'OK' } }],
        }),
      )
      return
    }
    rawCalls.push(input.messages)
    const visible = input.messages.filter((m: { role: string }) => m.role !== 'system')
    const last = visible.at(-1)
    if (last?.role === 'user' && typeof last.content === 'string') {
      visible[visible.length - 1] = { ...last, content: last.content.replace(/^\[sourceChannel=web\]\n会话日期：\d{4}-\d{2}-\d{2}（Asia\/Shanghai）。\n\n/u, '') }
    }
    calls.push(visible)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    respond(res, calls.length)
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const addr = provider.address()
  if (!addr || typeof addr === 'string') throw Error()
  const server = await start('0', {
    AIDE_MODEL_BASE: 'http://127.0.0.1:' + addr.port + '/v1',
  })
  async function close() {
    await server.stop()
    provider.closeAllConnections()
    provider.close()
  }
  try {
    await setup(page, server.address)
    await page.getByLabel('模型名称', { exact: true }).fill('sample')
    await page.getByLabel('API 密钥', { exact: true }).fill('test-secret')
    await page.getByRole('button', { name: '验证并保存', exact: true }).click()
    await expect(page.getByText('已验证 · sample')).toBeVisible()
    await page
      .getByRole('button', { name: '主对话', exact: true })
      .click({ timeout: 2000 })
  } catch (error) {
    await close()
    throw error
  }
  return {
    calls,
    rawCalls,
    close,
    address: server.address,
    async ask(question: string) {
      await page.getByLabel('输入消息', { exact: true }).fill(question)
      await page.getByRole('button', { name: '发送', exact: true }).click()
    },
  }
}

test('临时交流禁止写入记忆，说明历史和附件保留且后续模型不读取记忆', async ({ page }) => {
  const app = await chat(page, (res) => chunk(res, '普通答复', true))
  try {
    const memories = app.address + '/api/private/memories'
    const remembered = await page.request.post(memories + '/consider', {
      headers: { origin: app.address },
      data: {
        text: '长期偏好：只看上海岗位',
        quote: '以后我只看上海岗位',
        source: 'user',
        scope: 'global',
      },
    })
    expect(remembered.ok()).toBeTruthy()
    await app.ask('普通问题')
    await expect(page.getByText('普通答复')).toHaveCount(1)
    expect(JSON.stringify(app.rawCalls[0])).toContain('长期偏好：只看上海岗位')

    const toggle = page.getByLabel('临时交流（禁止写入记忆）', { exact: true })
    await toggle.check()
    await expect(toggle).toHaveAccessibleDescription('无痕交流仍保存在历史记录中，不会读取也不会写入个人记忆。')
    await expect(page.locator('.chat-composer.composer-incognito')).toHaveCSS('border-top-style', 'dashed')
    await expect(page.getByLabel('输入消息', { exact: true })).toHaveAttribute('placeholder', /无痕交流.*保留历史.*不读写个人记忆/)
    await app.ask('临时问题')
    await expect(page.getByText('普通答复')).toHaveCount(2)
    expect(JSON.stringify(app.rawCalls[1])).not.toContain('长期偏好：只看上海岗位')
    await expect(toggle).toBeChecked()

    await app.ask('连续第二条临时问题')
    await expect(page.getByText('普通答复')).toHaveCount(3)
    expect(JSON.stringify(app.rawCalls[2])).not.toContain('长期偏好：只看上海岗位')
    await expect(toggle).toBeChecked()

    await toggle.uncheck()
    await app.ask('退出无痕后的问题')
    await expect(page.getByText('普通答复')).toHaveCount(4)
    expect(JSON.stringify(app.rawCalls[3])).toContain('长期偏好：只看上海岗位')

    await page.reload()
    await expect(page.getByText('临时问题', { exact: true })).toBeVisible()
    await expect(page.getByText('连续第二条临时问题', { exact: true })).toBeVisible()
    const timeline = (await (
      await page.request.get(app.address + '/api/private/chat')
    ).json()) as { id: string; question: string; memoryDisabled: boolean }[]
    const temporary = timeline.find((turn) => turn.question === '临时问题')!
    const secondTemporary = timeline.find((turn) => turn.question === '连续第二条临时问题')!
    const normalAgain = timeline.find((turn) => turn.question === '退出无痕后的问题')!
    expect(temporary.memoryDisabled).toBe(true)
    expect(secondTemporary.memoryDisabled).toBe(true)
    expect(normalAgain.memoryDisabled).toBe(false)
    const late = await page.request.post(memories + '/consider', {
      headers: { origin: app.address },
      data: {
        text: '只找外包岗位',
        quote: '临时问题',
        source: 'user',
        scope: 'global',
        sourceTurn: temporary.id,
      },
    })
    expect(late.ok()).toBeTruthy()
    expect(await late.json()).toMatchObject({
      status: 'rejected',
      reason: expect.stringContaining('临时交流禁止写入'),
    })
  } finally {
    await app.close()
  }
})

test('普通问答先显示部分内容，答完刷新保留同一条', async ({ page }) => {
  let finish!: () => void
  const app = await chat(page, (res) => {
    chunk(res, '第一段')
    finish = () => chunk(res, '和第二段', true)
  })
  try {
    await app.ask('什么是工具调用？')
    await expect(page.getByText('第一段', { exact: true })).toBeVisible()
    finish()
    await expect(page.getByText('第一段和第二段')).toBeVisible()
    await page.reload()
    await expect(page.getByText('第一段和第二段')).toHaveCount(1)
    expect(app.calls).toHaveLength(1)
  } finally {
    await app.close()
  }
})

function toolRound(res: ServerResponse, name: string, args: object) {
  const delta = { tool_calls: [{ index: 0, id: 'call_0', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }
  res.end('data: ' + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n')
}

test('澄清卡不预选、不锁输入框，确认、跳过和另提问题均保留原卡回显', async ({ page }) => {
  const app = await chat(page, (res, n) => {
    if (n % 2 === 0) return chunk(res, ['已按选择继续。', '默认假设采用通用配置。', '这是另一道题。'][n / 2 - 1]!, true)
    toolRound(res, 'ask_user', {
      intro: '先确认两项影响范围的条件。',
      questions: [
        { question: '覆盖范围？', recommendedIndex: 1, options: [{ label: '本组' }, { label: '跨组', description: '包含协作方' }] },
        { question: '需要哪些材料？', multiSelect: true, options: [{ label: '概览' }, { label: '清单' }] },
      ],
    })
  })
  try {
    await app.ask('帮我安排分享会')
    const cards = page.locator('.clarification-card')
    const card = cards.first()
    const confirm = card.getByRole('button', { name: '确认并继续' })
    await expect(card).toContainText('已选择 0 / 2 题')
    await expect(card.locator('.clarify-rec-badge')).toHaveCount(1)
    await expect(card.locator('.is-selected')).toHaveCount(0)
    await expect(confirm).toBeDisabled()
    await expect(page.getByLabel('输入消息', { exact: true })).toBeEditable()
    await expect(page.getByRole('button', { name: '复制回答' })).toHaveCount(0)
    await card.getByRole('button', { name: /跨组/ }).click()
    await expect(confirm).toBeEnabled()
    await card.getByRole('button', { name: /概览/ }).click()
    await card.getByRole('button', { name: /清单/ }).click()
    await card.getByLabel('需要哪些材料？ 自定义补充').fill('演示稿')
    await expect(card).toContainText('已选择 2 / 2 题')
    await page.getByLabel('临时交流（禁止写入记忆）', { exact: true }).check()
    await confirm.click()
    await expect(page.getByText('已按选择继续。')).toBeVisible()
    await expect(page.locator('.chat-turn.latest .turn-tag')).toHaveText('临时交流')
    expect(app.calls[1]!.at(-1)?.content).toContain('跨组（包含协作方）')
    expect(app.calls[1]!.at(-1)?.content).toContain('概览、清单、演示稿')
    await page.reload()
    await expect(card).toContainText('已确认')
    await expect(card.locator('[aria-disabled=true].is-selected')).toHaveCount(4)
    await expect(card.locator('[aria-disabled=true].is-unselected')).toHaveCount(1)
    await expect(card).toContainText('其他：演示稿')
    await expect(card.getByRole('button')).toHaveCount(0)
    await app.ask('再安排另一场')
    await cards.nth(1).getByRole('button', { name: '跳过' }).click()
    await expect(cards.nth(1)).toContainText('已跳过（按默认假设继续）')
    await expect(page.getByText('默认假设采用通用配置。')).toBeVisible()
    await app.ask('帮忙组织一次培训')
    await expect(cards.nth(2)).toContainText('已选择 0 / 2 题')
    await app.ask('解释一下多态')
    await expect(cards.nth(2)).toContainText('已由后续提问接续')
    await expect(cards.nth(2).locator('.clarify-option')).toHaveCount(4)
    await expect(page.getByText('这是另一道题。')).toBeVisible()
    expect(app.calls).toHaveLength(6)
  } finally {
    await app.close()
  }
})

test('修改续答简码、跳过和自由补充时，已展示的原卡同步刷新', async ({ page }) => {
  const app = await chat(page, (res, n) => n === 1
    ? toolRound(res, 'ask_user', { questions: [
      { question: '怎么出发？', options: [{ label: '步行' }, { label: '乘地铁' }] },
    ] })
    : chunk(res, '已更新方案' + n, true))
  try {
    const card = page.locator('.clarification-card')
    const selected = card.locator('.is-selected')
    await app.ask('规划路线')
    await expect(card).toContainText('乘地铁')
    await app.ask('1A')
    await expect(selected).toContainText('步行')
    const reply = page.locator('.chat-turn.latest')
    for (const [index, text] of ['1B', '跳过', '改走沿江步道'].entries()) {
      await expect(reply).toContainText('已更新方案' + (index + 2))
      await reply.getByRole('button', { name: '编辑提问', exact: true }).click()
      await reply.getByLabel('编辑提问内容', { exact: true }).fill(text)
      await reply.getByRole('button', { name: '发送修改', exact: true }).click()
      await expect(reply).toContainText('已更新方案' + (index + 3))
      if (!index) await expect(selected).toContainText('乘地铁')
      else {
        await expect(selected).toHaveCount(0)
        await expect(card).toContainText(index === 1 ? '已跳过' : '已由后续提问接续')
      }
    }
  } finally {
    await app.close()
  }
})

test('关掉临时交流后输入简码仍继承原卡的无痕设置，本地搜索可定位卡片和选择', async ({ page }) => {
  const app = await chat(page, (res, n) => n === 1
    ? toolRound(res, 'ask_user', { questions: [
      { question: '怎么出发？', options: [{ label: '步行' }, { label: '乘地铁' }] },
    ] })
    : chunk(res, '已按选择继续。', true))
  try {
    const toggle = page.getByLabel('临时交流（禁止写入记忆）', { exact: true })
    await toggle.check()
    await app.ask('规划路线')
    await expect(page.locator('.clarification-card')).toContainText('乘地铁')
    await toggle.uncheck()
    await app.ask('1B')
    await expect(page.getByText('已按选择继续。')).toBeVisible()
    await expect(page.locator('.chat-turn.latest .turn-tag')).toHaveText('临时交流')
    await page.getByLabel('搜索记录', { exact: true }).fill('乘地铁')
    const hits = page.getByRole('button', { name: '定位消息', exact: true })
    await expect(hits).toHaveCount(2)
    await expect(hits.first()).toContainText(/1B.*乘地铁/s)
    await expect(hits.last()).toContainText(/规划路线.*乘地铁/s)
  } finally {
    await app.close()
  }
})

for (const { scenario, thinking, narration, selected, markdown } of [
  { scenario: '有思考', thinking: true, narration: '检查现有委托', selected: '检查现有委托' },
  { scenario: '无思考', narration: '检查现有委托', selected: '检查现有委托' },
  { scenario: '无思考多段旁白', narration: '先核对第一项。\n\n再核对第二项。', selected: '再核对第二项。' },
  { scenario: '无思考行内 Markdown', narration: '先**核对委托**。', selected: '核对委托', markdown: true },
]) {
  test(`首轮${scenario}，工具标记晚到 360 毫秒时草稿不可引用，轨迹保持展开`, async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    let first!: ServerResponse
    let last!: ServerResponse
    const app = await chat(page, (res, n) => {
      if (n === 1) {
        first = res
        if (thinking) res.write('data: {"choices":[{"index":0,"delta":{"reasoning_content":"确认工具范围"}}]}\n\n')
      } else last = res
    })
    try {
      await app.ask('列出目前的委托')
      const turn = page.getByRole('article')
      const trace = turn.locator('.cognitive-trajectory')
      if (thinking) await expect(trace.getByText('确认工具范围')).toBeVisible()
      await expect.poll(() => !!first).toBeTruthy()
      const transitions = await turn.evaluateHandle((root, thinking) => {
        const seen = { answer: false, collapsed: false, preview: false, quote: false }
        const slot = thinking ? '.cognitive-trajectory .provisional-draft' : '.assistant-bubble > .provisional-draft'
        const observer = new MutationObserver(() => {
          seen.answer ||= !!root.querySelector('.answer-markdown')
          seen.collapsed ||= !!root.querySelector('.cognitive-trajectory:not([open])')
          seen.preview ||= !!root.querySelector(slot)
          seen.quote ||= !!document.querySelector('.selection-quote')
        })
        observer.observe(document.body, {
          subtree: true, childList: true, characterData: true, attributeFilter: ['open', 'class'],
        })
        return () => { observer.disconnect(); return seen }
      }, thinking)
      chunk(first, narration)
      const draft = turn.locator('.provisional-draft')
      const fragment = draft.getByText(selected, { exact: true })
      await expect(fragment).toBeVisible()
      if (markdown) await expect(draft.locator('strong')).toHaveText(selected)
      await fragment.selectText()
      // Hold the tool marker until the 120 ms selection debounce has elapsed.
      await page.waitForTimeout(360)
      expect(await page.evaluate(() => document.getSelection()?.toString().trim())).toBe(selected)
      toolRound(first, 'list_delegations', {})
      await expect(trace.getByText('✓ 查看我的委托')).toBeVisible()
      expect(await transitions.evaluate(read => read())).toEqual({ answer: !!markdown, collapsed: false, preview: true, quote: false })
      await expect(trace.locator('.trajectory-intent')).toHaveText(narration)
      await expect.poll(() => !!last).toBeTruthy()
      chunk(last, '还没有')
      await expect(trace.locator('.provisional-draft')).toHaveText('还没有')
      await expect(turn.locator('.answer-markdown')).toHaveCount(0)
      await expect(trace).toHaveAttribute('open', '')
      if (thinking) {
        await trace.locator('summary').click()
        await expect(trace).not.toHaveAttribute('open', '')
        await trace.locator('summary').click()
        await expect(trace.getByText('确认工具范围')).toBeVisible()
      }
      chunk(last, '委托。', true)
      const copy = turn.getByRole('button', { name: '复制回答' })
      await expect(copy).toBeVisible()
      await expect(turn.locator('.answer-markdown')).toHaveText('还没有委托。')
      if (thinking) await expect(trace.getByText('确认工具范围')).toBeVisible()
      else await expect(trace).not.toHaveAttribute('open', '')
      await copy.click()
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('还没有委托。')
      await turn.locator('.answer-markdown p').selectText()
      await expect(page.getByRole('button', { name: '引用所选内容' })).toBeVisible()
    } finally {
      await app.close()
    }
  })
}

test('重发相同请求只生成一次，冲突请求被拒绝，访客无法查看消息', async ({
  page,
  request,
}) => {
  const app = await chat(page, (res) => chunk(res, '答复', true))
  try {
    const path = app.address + '/api/private/chat'
    expect((await request.get(path)).status()).toBe(401)
    const id = crypto.randomUUID()
    const send = (question: string) =>
      page.request.post(path, {
        headers: { origin: app.address },
        data: { id, question },
      })
    expect((await send('原文')).status()).toBe(202)
    expect((await send('原文')).ok()).toBeTruthy()
    expect((await send('改写')).status()).toBe(409)
    await page.reload()
    await expect(page.getByText('答复')).toHaveCount(1)
    expect(app.calls).toHaveLength(1)
  } finally {
    await app.close()
  }
})

test('模型断流后刷新保留未完成片段，手动重试不重复用户提问', async ({
  page,
}) => {
  const app = await chat(page, (res, n) => {
    if (n === 1) {
      chunk(res, '一半')
      res.end()
    } else chunk(res, '完整答案', true)
  })
  try {
    await app.ask('断流问题')
    await expect(page.getByText('回答未完成')).toBeVisible({ timeout: 2000 })
    await page.reload()
    await expect(page.getByText('一半')).toBeVisible()
    await page.getByRole('button', { exact: true, name: '重试' }).click()
    await expect(page.getByText('完整答案')).toBeVisible()
    await expect(page.getByText('断流问题')).toHaveCount(1)
    expect(app.calls[1]).toEqual([{ role: 'user', content: '断流问题' }])
  } finally {
    await app.close()
  }
})

test('侧栏提供「新话题」按钮，第一轮上方写日期与时刻，同一段对话带上文，搜索可回到原消息', async ({ page }) => {
  const app = await chat(page, (res, n) => chunk(res, '回答' + n, true))
  try {
    await app.ask('老话题的松鼠')
    await expect(page.getByText('回答1')).toBeVisible()
    await app.ask('请继续')
    await expect(page.getByText('回答2')).toBeVisible()
    expect(app.calls[1]?.map((m) => m.content)).toEqual([
      expect.stringMatching(/^\[sourceChannel=web\]\n会话日期：\d{4}-\d{2}-\d{2}（Asia\/Shanghai）。\n\n老话题的松鼠$/),
      '回答1',
      '请继续',
    ])
    await expect(page.getByRole('button', { name: '新话题', exact: true })).toBeVisible()
    await expect(page.locator('.topic-divider')).toHaveCount(1)
    await expect(page.locator('.topic-divider')).toHaveText(/^\d{1,2}月\d{1,2}日 \d{2}:\d{2}$/)
    await page.getByLabel('搜索记录', { exact: true }).fill('松鼠')
    await page.getByRole('button', { exact: true, name: '定位消息' }).click()
    await expect(page.locator('article:focus')).toContainText('老话题的松鼠')
  } finally {
    await app.close()
  }
})

test('超长回答在后续模型窗口逐字节保留，网页仍能定位中间原文', async ({ page }) => {
  const original = '开头依据' + '甲'.repeat(55000) + '中间凭证松塔七号' + '乙'.repeat(55000) + '结尾限制'
  const app = await chat(page, (res, n) => chunk(res, n === 1 ? original : '已核对近期内容', true))
  try {
    const first = '只整理资料，未经确认不要发送'
    await app.ask(first)
    await expect(page.getByRole('article').last()).toContainText('结尾限制')
    const current = '保留原来的限制，再核对一次'
    await app.ask(current)
    await expect(page.getByText('已核对近期内容')).toBeVisible()
    const messages = app.calls[1]!
    expect(messages).toHaveLength(3)
    expect(messages[0]!.content).toMatch(/只整理资料，未经确认不要发送$/)
    expect(Buffer.compare(Buffer.from(messages[1]!.content), Buffer.from(original))).toBe(0)
    expect(messages[2]).toEqual({ role: 'user', content: current })
    await page.reload()
    await page.getByLabel('搜索记录', { exact: true }).fill('中间凭证松塔七号')
    await page.getByRole('button', { exact: true, name: '定位消息' }).click()
    await expect(page.locator('article:focus')).toContainText('中间凭证松塔七号')
    const timeline = await (await page.request.get(app.address + '/api/private/chat/page')).json()
    expect(timeline.entries[0].turn.answer === original).toBe(true)
  } finally {
    await app.close()
  }
})

test('未达压缩阈值时带齐二十二轮问答，早期消息仍可从搜索定位', async ({ page }) => {
  const app = await chat(page, (res) => chunk(res, '窗口检查完成', true))
  try {
    for (let n = 1; n <= 22; n++) {
      const response = await page.request.post(app.address + '/api/private/chat', {
        headers: { origin: app.address }, data: { id: crypto.randomUUID(), question: `合成对话第${n}轮` },
      })
      expect(response.status()).toBe(202)
    }
    await expect.poll(async () => {
      const rows = await (await page.request.get(app.address + '/api/private/chat')).json()
      return rows.filter((r: { state: string }) => r.state === 'done').length
    }).toBe(22)
    await page.reload()
    await app.ask('核对近期窗口')
    await expect.poll(() => app.calls.length).toBe(23)
    const messages = app.calls.at(-1)!
    expect(messages).toHaveLength(45)
    for (let n = 0; n < 22; n++) {
      expect(messages[n * 2]!.content).toMatch(new RegExp(`合成对话第${n + 1}轮$`))
      expect(messages[n * 2 + 1]).toEqual({ role: 'assistant', content: '窗口检查完成' })
    }
    expect(messages.at(-1)).toEqual({ role: 'user', content: '核对近期窗口' })
    await page.getByLabel('搜索记录', { exact: true }).fill('合成对话第1轮')
    await page.getByRole('button', { exact: true, name: '定位消息' }).click()
    await expect(page.locator('article:focus')).toContainText('合成对话第1轮')
  } finally {
    await app.close()
  }
})

test('发送成功但浏览器丢失响应时，再次发送仍沿用原请求标识', async ({
  page,
}) => {
  const app = await chat(page, (res) => chunk(res, '只回答一次', true))
  try {
    let dropped = false
    await page.route('**/api/private/chat', async (route) => {
      if (!dropped && route.request().method() === 'POST') {
        dropped = true
        await route.fetch()
        await route.abort()
      } else await route.continue()
    })
    await app.ask('同一个问题')
    await expect(page.getByText('发送结果未知，请重试')).toBeVisible({
      timeout: 2000,
    })
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByText('只回答一次')).toHaveCount(1)
    expect(app.calls).toHaveLength(1)
  } finally {
    await app.close()
  }
})

test('回答中刷新，后续片段无需反复下载完整历史', async ({ page }) => {
  let finish!: () => void
  const app = await chat(page, (res) => {
    chunk(res, '先读')
    finish = () => chunk(res, '后答', true)
  })
  try {
    await app.ask('第二次打开')
    await expect(page.getByText('先读', { exact: true })).toBeVisible()
    await page.reload()
    await expect(page.getByText('先读', { exact: true })).toBeVisible()
    await page.route('**/api/private/chat/page*', (route) => route.abort())
    finish()
    await expect(page.getByText('先读后答')).toBeVisible({ timeout: 2000 })
    expect(app.calls).toHaveLength(1)
  } finally {
    await app.close()
  }
})

test('回答写完后可以一键复制原文，按钮短暂显示“已复制”', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const text = '王老师您好：\n\n孩子明天上午要去看牙，**请假半天**，下午正常到校。'
  const app = await chat(page, (res) => chunk(res, text, true))
  try {
    await app.ask('帮我写一段请假消息')
    await expect(page.getByText('请假半天')).toBeVisible()
    await page.getByRole('button', { exact: true, name: '复制回答' }).click()
    await expect(page.getByRole('button', { exact: true, name: '复制回答' })).toHaveText('已复制')
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(text)
    await expect(page.getByRole('button', { exact: true, name: '复制回答' })).toHaveText('复制', { timeout: 4000 })
  } finally {
    await app.close()
  }
})

test('回答下方的操作是浅色小按钮：最新一轮一直显示，更早的几轮鼠标移上去才出现', async ({ page }) => {
  const app = await chat(page, (res, n) => chunk(res, '第' + n + '轮的回答', true))
  try {
    await page.setViewportSize({ width: 1280, height: 900 })
    await app.ask('第一个问题')
    await expect(page.getByText('第1轮的回答')).toBeVisible()
    await app.ask('第二个问题')
    await expect(page.getByText('第2轮的回答')).toBeVisible()
    const [older, latest] = [page.getByRole('article').nth(0), page.getByRole('article').nth(1)]
    const copy = latest.getByRole('button', { exact: true, name: '复制回答' })
    // 没有底色和边框，不比正文抢眼
    expect(await copy.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgba(0, 0, 0, 0)')
    expect(await copy.evaluate((el) => getComputedStyle(el).borderTopColor)).toBe('rgba(0, 0, 0, 0)')
    const opacity = (turn: typeof older) => turn.locator('.answer-actions').evaluate((el) => Number(getComputedStyle(el).opacity))
    expect(await opacity(latest)).toBe(1)
    await page.mouse.move(5, 5)
    await expect.poll(() => opacity(older)).toBe(0)
    await older.hover()
    await expect.poll(() => opacity(older)).toBe(1)
    await older.getByRole('button', { exact: true, name: '重新生成' }).click()
    await expect(older.getByText('第3轮的回答')).toBeVisible()
    await expect(page.getByText('第一个问题')).toHaveCount(1)
  } finally {
    await app.close()
  }
})

test('已完成轮次支持重新生成与编辑提问重发，原地更新回答而不产生重复轮次', async ({ page }) => {
  const app = await chat(page, (res, n) => chunk(res, `生成结果#${n}`, true))
  try {
    await app.ask('初始提问：解释事件循环')
    const turn = page.getByRole('article').first()
    await expect(turn.getByText('生成结果#1')).toBeVisible()

    await turn.getByRole('button', { exact: true, name: '重新生成' }).click()
    await expect(turn.getByText('生成结果#2')).toBeVisible()
    await expect(page.getByRole('article')).toHaveCount(1)
    expect(app.calls[1]).toEqual([{ role: 'user', content: '初始提问：解释事件循环' }])

    await turn.getByRole('button', { exact: true, name: '编辑提问' }).click()
    const editor = turn.getByLabel('编辑提问内容', { exact: true })
    await expect(editor).toHaveValue('初始提问：解释事件循环')
    await editor.fill('修改后提问：解释微任务队列')
    await turn.getByRole('button', { exact: true, name: '发送修改' }).click()

    await expect(turn.getByText('修改后提问：解释微任务队列')).toBeVisible()
    await expect(turn.getByText('生成结果#3')).toBeVisible()
    await expect(page.getByRole('article')).toHaveCount(1)
    expect(app.calls[2]).toEqual([{ role: 'user', content: '修改后提问：解释微任务队列' }])

    await page.reload()
    await expect(page.getByRole('article')).toHaveCount(1)
    await expect(page.getByText('修改后提问：解释微任务队列')).toBeVisible()
    await expect(page.getByText('生成结果#3')).toBeVisible()
  } finally {
    await app.close()
  }
})

test('选中回答里的一段文字可以只引用这一段：浮出「引用」，点了放进输入框，发出的问题带着引文', async ({ page }) => {
  const app = await chat(page, (res, n) => chunk(res, n === 1 ? '第一段说明。\n\n关键结论：选用方案乙。' : '因为乙更省事。', true))
  try {
    await app.ask('给我个结论')
    const para = page.getByRole('article').first().locator('.answer-markdown p').nth(1)
    await expect(para).toHaveText('关键结论：选用方案乙。')
    const box = (await para.boundingBox())!
    await page.mouse.move(box.x + 1, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width + 4, box.y + box.height / 2, { steps: 8 })
    await page.mouse.up()
    const quote = page.getByRole('button', { exact: true, name: '引用所选内容' })
    await expect(quote).toBeVisible()
    const at = (await quote.boundingBox())!
    expect(at.y + at.height).toBeLessThanOrEqual(box.y + 2)
    await quote.click()
    const input = page.getByLabel('输入消息', { exact: true })
    await expect(input).toBeFocused()
    await expect(input).toHaveValue('> 关键结论：选用方案乙。\n\n')
    await expect(quote).toHaveCount(0)
    await input.press('End')
    await input.pressSequentially('为什么选乙？')
    await input.press('Enter')
    await expect(page.getByText('因为乙更省事。')).toBeVisible()
    expect(app.calls[1]!.at(-1)!.content).toBe('> 关键结论：选用方案乙。\n\n为什么选乙？')
    const bubble = page.getByRole('article').nth(1).locator('.question')
    await expect(bubble.locator('blockquote')).toHaveText('关键结论：选用方案乙。')
    await expect(bubble).not.toContainText('>')
    // 选中自己发出的问题不浮出「引用」
    await bubble.locator('blockquote').selectText()
    await page.mouse.up()
    await expect(quote).toHaveCount(0)
  } finally {
    await app.close()
  }
})

test('搜索对话：最新的排在前面并显示时间，点开后滚到匹配的那句并高亮', async ({ page }) => {
  const filler = '这是一段与关键词无关的说明文字。'.repeat(120)
  const answers = ['第一轮提到松鼠。', filler + '这里藏着松鼠的线索。' + filler, '第三轮没有。', '第四轮也说到松鼠。']
  const app = await chat(page, (res, n) => chunk(res, answers[n - 1] ?? '默认', true))
  try {
    for (const q of ['问题一', '问题二', '问题三', '问题四']) {
      await app.ask(q)
      const turn = page.getByRole('article').filter({ hasText: q })
      await expect(turn.getByRole('button', { exact: true, name: '复制回答' })).toBeVisible()
    }
    await page.getByLabel('搜索记录', { exact: true }).fill('松鼠')
    const hits = page.getByRole('button', { exact: true, name: '定位消息' })
    await expect(hits).toHaveCount(3)
    await expect(hits.nth(0)).toContainText('问题四')
    await expect(hits.nth(1)).toContainText('问题二')
    await expect(hits.nth(2)).toContainText('问题一')
    await expect(hits.nth(0)).toContainText(/\d{2}:\d{2}/)
    await expect(page.getByText('3 条匹配')).toBeVisible()
    await hits.nth(1).click()
    await expect(page.locator('article:focus')).toContainText('问题二')
    await expect
      .poll(() =>
        page.evaluate(() => {
          const range = CSS.highlights.get('search-hit')?.values().next().value as Range | undefined
          if (!range) return null
          const box = range.getBoundingClientRect()
          return { text: range.toString(), visible: box.top >= 0 && box.bottom <= innerHeight }
        }),
      )
      .toEqual({ text: '松鼠', visible: true })
  } finally {
    await app.close()
  }
})

test('左侧导航栏五入口切换、独立话题上下文隔离与长期记忆共享、重命名删除及 390px 零横向溢出', async ({
  page,
}) => {
  const pageErrors: string[] = []
  page.on('pageerror', (err) => pageErrors.push(err.message))
  await page.setViewportSize({ width: 1280, height: 900 })
  const app = await chat(page, (res, n) => chunk(res, `回复#${n}`, true))
  try {
    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    await page.getByLabel('记忆内容', { exact: true }).fill('偏好无糖热美式')
    await page.getByRole('button', { name: '记住', exact: true }).click()
    await expect(page.getByRole('region', { exact: true, name: '记忆 偏好无糖热美式' })).toBeVisible()

    await page.getByRole('button', { name: '委托与产物', exact: true }).click()
    await expect(page.getByText('还没有委托。在主对话里说说想交给我的事。')).toBeVisible()

    await page.getByRole('button', { name: '设置', exact: true }).click()
    await expect(page.getByLabel('服务地址', { exact: true })).toBeVisible()

    await page.getByRole('button', { exact: true, name: '折叠侧边栏' }).click()
    await expect(page.locator('.workspace-shell.sidebar-collapsed')).toBeVisible()
    await page.getByRole('button', { exact: true, name: '展开侧边栏' }).click()
    await expect(page.locator('.workspace-shell.sidebar-collapsed')).toHaveCount(0)

    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await expect(page.getByRole('button', { exact: true, name: '全局搜索历史' })).toHaveCount(0)
    const search = page.locator('.app-topbar').getByRole('searchbox', { name: '搜索记录', exact: true })
    await search.click()
    await expect(search).toBeFocused()
    await app.ask('主对话第一条：周末去西湖散步')
    await expect(page.getByText('回复#1')).toBeVisible()

    await page.getByRole('button', { name: '新话题', exact: true }).click()
    await expect(page.locator('.topbar-context-title')).toHaveText('新话题')
    await expect(page.locator('.topic-context-pill')).toContainText('独立话题 · 独立上下文')
    await expect(page.getByText('主对话第一条：周末去西湖散步')).toHaveCount(0)

    await app.ask('支线话题：讨论 SQLite WAL 锁机制')
    await expect(page.getByText('回复#2')).toBeVisible()
    expect(JSON.stringify(app.rawCalls[1]?.[0])).toContain('偏好无糖热美式')
    expect(app.calls[1]).toEqual([
      { role: 'user', content: '支线话题：讨论 SQLite WAL 锁机制' },
    ])

    const threadList = page.getByRole('region', { exact: true, name: '独立话题列表' })
    await expect(threadList).toContainText('支线话题：讨论 SQLite WAL 锁机制')
    await threadList
      .getByRole('button', { exact: true, name: '重命名话题 支线话题：讨论 SQLite WAL 锁机制' })
      .click()
    await threadList.getByLabel('重命名话题输入', { exact: true }).fill('SQLite 并发专项')
    await threadList.getByRole('button', { exact: true, name: '保存' }).click()
    await expect(threadList).toContainText('SQLite 并发专项')

    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await expect(page.getByText('主对话第一条：周末去西湖散步')).toBeVisible()
    await expect(page.getByText('支线话题：讨论 SQLite WAL 锁机制')).toHaveCount(0)
    await app.ask('主对话第二条：顺便带杯咖啡')
    await expect(page.getByText('回复#3')).toBeVisible()
    expect(app.calls[2]?.map((m) => m.content)).toEqual([
      expect.stringMatching(/主对话第一条：周末去西湖散步$/),
      '回复#1',
      '主对话第二条：顺便带杯咖啡',
    ])

    await page.setViewportSize({ width: 390, height: 844 })
    const assertZeroOverflow = async () => {
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      )
      expect(overflow).toBeLessThanOrEqual(0)
    }
    await assertZeroOverflow()
    await page.getByRole('button', { exact: true, name: '展开独立话题列表' }).click()
    await expect(threadList).toBeVisible()
    await assertZeroOverflow()
    await threadList.getByRole('button', { name: '打开话题 SQLite 并发专项', exact: true }).click()
    await expect(page.getByText('支线话题：讨论 SQLite WAL 锁机制')).toBeVisible()
    await assertZeroOverflow()

    for (const navName of ['委托与产物', '资料与记忆', '设置', '主对话'] as const) {
      await page.getByRole('button', { name: navName, exact: true }).click()
      await assertZeroOverflow()
    }

    await page.setViewportSize({ width: 1280, height: 900 })
    await threadList
      .getByRole('button', { exact: true, name: '删除话题 SQLite 并发专项' })
      .click()
    await expect(threadList).toHaveCount(0)
    expect(pageErrors).toEqual([])
  } finally {
    await app.close()
  }
})
