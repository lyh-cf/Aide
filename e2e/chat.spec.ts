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
    calls.push(input.messages.filter((m: { role: string }) => m.role !== 'system'))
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
    await page.getByLabel('模型名称').fill('sample')
    await page.getByLabel('API 密钥').fill('test-secret')
    await page.getByText('验证并保存').click()
    await expect(page.getByText('已验证 · sample')).toBeVisible()
    await page
      .getByRole('button', { name: '助手', exact: true })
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
      await page.getByLabel('输入消息').fill(question)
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

    await page.getByLabel('临时交流（禁止写入记忆）').check()
    await expect(
      page.getByText('本次对话仍保存在历史记录中，附件也保留；不会形成个人记忆。'),
    ).toBeVisible()
    await app.ask('临时问题')
    await expect(page.getByText('普通答复')).toHaveCount(2)
    expect(JSON.stringify(app.rawCalls[1])).not.toContain('长期偏好：只看上海岗位')

    await page.reload()
    await expect(page.getByText('临时问题')).toBeVisible()
    const timeline = (await (
      await page.request.get(app.address + '/api/private/chat')
    ).json()) as { id: string; question: string; memoryDisabled: boolean }[]
    const temporary = timeline.find((turn) => turn.question === '临时问题')!
    expect(temporary.memoryDisabled).toBe(true)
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
    await page.getByRole('button', { name: '重试' }).click()
    await expect(page.getByText('完整答案')).toBeVisible()
    await expect(page.getByText('断流问题')).toHaveCount(1)
    expect(app.calls[1]).toEqual([{ role: 'user', content: '断流问题' }])
  } finally {
    await app.close()
  }
})

test('对话页没有「新话题」按钮，第一轮上方写日期与时刻，同一段对话带上文，搜索可回到原消息', async ({ page }) => {
  const app = await chat(page, (res, n) => chunk(res, '回答' + n, true))
  try {
    await app.ask('老话题的松鼠')
    await expect(page.getByText('回答1')).toBeVisible()
    await app.ask('请继续')
    await expect(page.getByText('回答2')).toBeVisible()
    expect(app.calls[1]?.map((m) => m.content)).toEqual([
      expect.stringMatching(/^（\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}）老话题的松鼠$/),
      '回答1',
      '请继续',
    ])
    await expect(page.getByRole('button', { name: '新话题' })).toHaveCount(0)
    await expect(page.locator('.topic-divider')).toHaveCount(1)
    await expect(page.locator('.topic-divider')).toHaveText(/^\d{1,2}月\d{1,2}日 \d{2}:\d{2}$/)
    await page.getByLabel('搜索记录').fill('松鼠')
    await page.getByRole('button', { name: '定位消息' }).click()
    await expect(page.locator('article:focus')).toContainText('老话题的松鼠')
  } finally {
    await app.close()
  }
})

test('超长回答只在后续模型窗口保留首尾，网页仍能定位中间原文', async ({ page }) => {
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
    expect(messages[0]!.content.length + messages[1]!.content.length).toBeLessThanOrEqual(96000)
    expect(messages[1]!.content.startsWith('开头依据')).toBe(true)
    expect(messages[1]!.content.endsWith('结尾限制')).toBe(true)
    expect(messages[1]!.content).toContain('中段已省略')
    expect(messages[1]!.content.includes('中间凭证松塔七号')).toBe(false)
    expect(messages[1]!.content.includes('�')).toBe(false)
    expect(messages[2]).toEqual({ role: 'user', content: current })
    await page.reload()
    await page.getByLabel('搜索记录').fill('中间凭证松塔七号')
    await page.getByRole('button', { name: '定位消息' }).click()
    await expect(page.locator('article:focus')).toContainText('中间凭证松塔七号')
    const timeline = await (await page.request.get(app.address + '/api/private/chat/page')).json()
    expect(timeline.entries[0].turn.answer === original).toBe(true)
  } finally {
    await app.close()
  }
})

test('超过二十轮后只带近期问答，早期消息仍可从搜索定位', async ({ page }) => {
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
    expect(messages).toHaveLength(41)
    for (let n = 0; n < 20; n++) {
      expect(messages[n * 2]!.content).toMatch(new RegExp(`合成对话第${n + 3}轮$`))
      expect(messages[n * 2 + 1]).toEqual({ role: 'assistant', content: '窗口检查完成' })
    }
    expect(messages.at(-1)).toEqual({ role: 'user', content: '核对近期窗口' })
    await page.getByLabel('搜索记录').fill('合成对话第1轮')
    await page.getByRole('button', { name: '定位消息' }).click()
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
    await page.getByRole('button', { name: '复制回答' }).click()
    await expect(page.getByRole('button', { name: '复制回答' })).toHaveText('已复制')
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(text)
    await expect(page.getByRole('button', { name: '复制回答' })).toHaveText('复制', { timeout: 4000 })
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
    const copy = latest.getByRole('button', { name: '复制回答' })
    // 没有底色和边框，不比正文抢眼
    expect(await copy.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgba(0, 0, 0, 0)')
    expect(await copy.evaluate((el) => getComputedStyle(el).borderTopColor)).toBe('rgba(0, 0, 0, 0)')
    const opacity = (turn: typeof older) => turn.locator('.answer-actions').evaluate((el) => Number(getComputedStyle(el).opacity))
    expect(await opacity(latest)).toBe(1)
    await page.mouse.move(5, 5)
    await expect.poll(() => opacity(older)).toBe(0)
    await older.hover()
    await expect.poll(() => opacity(older)).toBe(1)
    await older.getByRole('button', { name: '引用此消息' }).click()
    await expect(page.getByRole('combobox', { name: '引用对象' })).toBeVisible()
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
    const quote = page.getByRole('button', { name: '引用所选内容' })
    await expect(quote).toBeVisible()
    const at = (await quote.boundingBox())!
    expect(at.y + at.height).toBeLessThanOrEqual(box.y + 2)
    await quote.click()
    const input = page.getByLabel('输入消息')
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
      await expect(page.getByRole('article').last().getByRole('button', { name: '复制回答' })).toBeVisible()
    }
    await page.getByLabel('搜索记录').fill('松鼠')
    const hits = page.getByRole('button', { name: '定位消息' })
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
