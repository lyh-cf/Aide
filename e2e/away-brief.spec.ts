import { test, expect, type Page } from '@playwright/test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { start, setup } from './fixture.js'

type Message = { role: string; content: unknown }

/** 可控模型：对话里建立每天的简报，到点执行时按期数交付。 */
async function scriptedModel() {
  let issue = 0
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const part of req) raw += part
    const input = JSON.parse(raw)
    if (!input.stream) {
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      return
    }
    const messages: Message[] = input.messages
    const tools = (input.tools ?? []).map((t: { function: { name: string } }) => t.function.name)
    const question = String([...messages].reverse().find((m) => m.role === 'user')?.content ?? '')
    const results = messages.filter((m) => m.role === 'tool').map((m) => String(m.content))
    let call: { name: string; args: object } | null = null
    let answer = '普通答复'
    if (question.includes('现在执行委托「开源模型简报」')) answer = `简报第 ${++issue} 期：一、二、三。`
    else if (tools.includes('create_delegation') && question.includes('简报')) {
      if (results.length) answer = '好的。' + results[0]
      else call = { name: 'create_delegation', args: { title: '开源模型简报', instruction: '列出过去一天开源大模型的重要动态，每条一句话', schedule: 'daily', time_of_day: '09:00' } }
    }
    const delta = call
      ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + results.length, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
      : { role: 'assistant', content: answer }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      'data: ' + JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'test', choices: [{ index: 0, delta, finish_reason: call ? 'tool_calls' : 'stop' }] }) +
        '\n\ndata: [DONE]\n\n',
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error()
  return { origin: 'http://127.0.0.1:' + addr.port, close: () => (server.closeAllConnections(), server.close()) }
}

async function boot(page: Page) {
  const model = await scriptedModel()
  const server = await start('0', { AIDE_MODEL_BASE: model.origin + '/v1' })
  await setup(page, server.address)
  await page.getByLabel('模型名称', { exact: true }).fill('sample')
  await page.getByLabel('API 密钥', { exact: true }).fill('test-secret')
  await page.getByRole('button', { name: '验证并保存', exact: true }).click()
  await expect(page.getByText('已验证 · sample')).toBeVisible()
  await page.getByRole('button', { name: '主对话', exact: true }).click()
  await page.getByLabel('输入消息', { exact: true }).fill('每天早上 9 点给我一份开源模型简报')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(page.getByRole('article').filter({ hasText: '好的。已建立并生效：开源模型简报' })).toBeVisible()
  const list = (await (await page.request.get(server.address + '/api/private/delegations')).json()) as { id: string; terms: { goal: string } }[]
  const id = list.find((d) => d.terms.goal === '开源模型简报')!.id
  return {
    server,
    /** 让每天的简报一秒后执行一次，等这一期交付出现在时间线里。 */
    async deliver(issue: number) {
      const res = await page.request.put(server.address + '/api/private/schedules/' + id, {
        headers: { origin: server.address },
        data: { plan: { purpose: 'agent', kind: 'fixed_interval', timezone: 'Asia/Shanghai', everyMs: 86400000, at: Date.now() + 1000, firstBehavior: 'notify' } },
      })
      expect(res.status()).toBe(204)
      await expect(page.getByRole('article').filter({ hasText: `简报第 ${issue} 期` })).toBeVisible({ timeout: 10000 })
    },
    async close() {
      await server.stop()
      model.close()
    },
  }
}

const stamp = /\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}/

test('回来简报列出离开期间的每一项交付：一句话概括、时间与「查看」；查看后定位到那一轮，都看过了刷新后不再出现', async ({ page }) => {
  const app = await boot(page)
  try {
    const brief = page.getByRole('region', { exact: true, name: '委托进展简报' })
    await expect(brief).toHaveCount(0)
    await app.deliver(1)
    await app.deliver(2)

    const items = brief.getByRole('listitem')
    await expect(items).toHaveCount(2)
    await expect(items.nth(0)).toContainText('开源模型简报 已完成')
    await expect(items.nth(0)).toContainText('简报第 2 期：一、二、三。')
    await expect(items.nth(0)).toContainText(stamp)
    await expect(items.nth(1)).toContainText('简报第 1 期：一、二、三。')
    await expect(brief).toContainText(/就这些。\s*下一次：开源模型简报 \d{4}\/\d{2}\/\d{2} \d{2}:\d{2}/)
    await expect(brief).toBeInViewport()
    for (const kicker of ['交付了什么', '我凭什么相信', '收起简报']) await expect(brief).not.toContainText(kicker)
    // 顶部状态与简报数的是同一批未读结果
    await page.getByRole('button', { exact: true, name: '2 条新结果' }).click()
    await expect(brief).toBeFocused()
    await expect(page.getByText('已就绪可验收')).toHaveCount(0)

    await items.nth(1).getByRole('button', { exact: true, name: '查看' }).click()
    const first = page.getByRole('article').filter({ hasText: '简报第 1 期' })
    await expect(first).toBeFocused()
    await expect(first).toBeInViewport()
    await expect(items).toHaveCount(1)
    await expect(items.nth(0)).toContainText('简报第 2 期')
    await expect(page.getByRole('button', { exact: true, name: '1 条新结果' })).toBeVisible()

    await brief.getByRole('button', { exact: true, name: '都看过了' }).click()
    await expect(brief).toHaveCount(0)
    await expect(page.locator('.activity-pulse-pill')).toHaveCount(0)
    await page.reload()
    await expect(page.getByRole('article').filter({ hasText: '简报第 2 期' })).toBeVisible()
    await expect(brief).toHaveCount(0)
    const overview = (await (await page.request.get(app.server.address + '/api/private/notifications')).json()) as { unread: number }
    expect(overview.unread).toBe(0)
  } finally {
    await app.close()
  }
})

test('回来简报最多列出最新 5 条，其余写明条数；390 宽不横向溢出，输入框与最新一轮仍在首屏', async ({ page }) => {
  const app = await boot(page)
  try {
    for (let issue = 1; issue <= 6; issue++) await app.deliver(issue)
    const brief = page.getByRole('region', { exact: true, name: '委托进展简报' })
    const items = brief.getByRole('listitem')
    await expect(items).toHaveCount(5)
    await expect(items.first()).toContainText('简报第 6 期')
    await expect(items.last()).toContainText('简报第 2 期')
    await expect(brief).toContainText('还有 1 条，在站内通知里查看')

    // 「了解你」卡片首次出现时会把自己滚进视口，先收起，单看简报占的位置
    await page.getByRole('region', { exact: true, name: '了解你' }).getByRole('button', { exact: true, name: '以后再说' }).click()
    const viewport = { width: 390, height: 844 }
    await page.setViewportSize(viewport)
    await page.reload()
    await expect(items).toHaveCount(5)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)
    await expect(page.getByLabel('输入消息', { exact: true })).toBeInViewport()
    await expect(page.getByRole('article').filter({ hasText: '简报第 6 期' })).toBeInViewport()
    await expect(brief.getByRole('button', { exact: true, name: '都看过了' })).toBeInViewport()
    expect((await brief.boundingBox())!.height).toBeLessThanOrEqual(viewport.height * 0.45)

    // 矮屏（320×568）：简报收成一行，不把对话区挤没；展开后能看到各条，收起后回到一行
    const short = { width: 320, height: 568 }
    await page.setViewportSize(short)
    await expect(brief.getByText('你不在时 · 6 条新结果')).toBeVisible()
    await expect(items).toHaveCount(0)
    const area = await page.locator('.conversation-scroll').boundingBox()
    // 这一屏原本（没有简报时）对话区约 157 像素，简报收起后最多占去一行
    expect(area!.height).toBeGreaterThanOrEqual(100)
    expect((await brief.boundingBox())!.height).toBeLessThanOrEqual(60)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)
    await brief.getByRole('button', { exact: true, name: '展开' }).click()
    await expect(items).toHaveCount(5)
    await expect(items.first().getByRole('button', { exact: true, name: '查看' })).toBeInViewport()
    await brief.getByRole('button', { exact: true, name: '收起' }).click()
    await expect(items).toHaveCount(0)
    await page.setViewportSize(viewport)
    await expect(items).toHaveCount(5)

    // 窄屏上一轮交付比对话区还高：「查看」后要从这一轮的开头读起
    await items.filter({ hasText: '简报第 3 期' }).getByRole('button', { exact: true, name: '查看' }).click()
    const third = page.getByRole('article').filter({ hasText: '简报第 3 期' })
    await expect(third).toBeFocused()
    await expect
      .poll(() =>
        third.evaluate((el) => {
          const area = el.closest('.conversation-scroll')!.getBoundingClientRect()
          return Math.round(el.getBoundingClientRect().top - area.top)
        }),
      )
      .toBeGreaterThanOrEqual(0)
  } finally {
    await app.close()
  }
})

test('到了结束时间的后台委托在「我的委托」列表里写「已结束」，归到已暂停、取消或完成，不显示固定的来源文字', async ({ page }) => {
  const app = await boot(page)
  try {
    await app.deliver(1)
    // 「已结束」通知遵守免打扰（默认 22:00～07:00），先关掉，断言与本机时刻无关
    const quiet = await page.request.put(app.server.address + '/api/private/notifications/preferences', {
      headers: { origin: app.server.address },
      data: { timezone: 'Asia/Shanghai', dndStart: '00:00', dndEnd: '00:00', digestMinutes: 0 },
    })
    expect(quiet.status()).toBe(204)
    const list = (await (await page.request.get(app.server.address + '/api/private/delegations')).json()) as { id: string; terms: { goal: string } }[]
    const id = list.find((d) => d.terms.goal === '开源模型简报')!.id
    const res = await page.request.put(app.server.address + '/api/private/schedules/' + id, {
      headers: { origin: app.server.address },
      data: { plan: { purpose: 'agent', kind: 'fixed_interval', timezone: 'Asia/Shanghai', everyMs: 86400000, at: Date.now() + 86400000, expiresAt: Date.now() + 1500, firstBehavior: 'notify' } },
    })
    expect(res.status()).toBe(204)
    await expect(page.getByRole('region', { exact: true, name: '委托进展简报' }).getByText('开源模型简报 已结束')).toBeVisible({ timeout: 10000 })

    // 目录在有两项及以上委托时出现：再建一项每天的简报
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await page.getByLabel('输入消息', { exact: true }).fill('再给我一份每天的开源模型简报')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByRole('article').filter({ hasText: '再给我一份' }).filter({ hasText: '已建立并生效' })).toBeVisible()
    await page.getByRole('button', { name: '委托与产物', exact: true }).click()
    const entries = page.getByRole('button', { exact: true, name: '打开委托 开源模型简报' })
    await expect(entries).toHaveCount(2)
    await expect(entries.filter({ hasText: '已结束' })).toHaveCount(1)
    await expect(entries.filter({ hasText: '联网搜索与已授权资料' })).toHaveCount(0)
    await expect(page.getByRole('button', { exact: true, name: '执行与待处理 (1)' })).toBeVisible()
    await page.getByRole('button', { exact: true, name: '已暂停、取消或完成 (1)' }).click()
    await expect(entries).toHaveCount(1)
    await expect(entries).toContainText('已结束')
    await expect(page.locator('.agreement').filter({ hasText: '已结束' }).first()).toBeVisible()

    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await expect(page.getByRole('region', { exact: true, name: '委托进展简报' })).toBeVisible()
    await page.getByText('站内通知', { exact: true }).click()
    const drawer = page.locator('.drawer-header')
    await expect(drawer).toContainText('最近通知')
    await expect(drawer).not.toContainText('打开即算已读')
    await expect(drawer.getByRole('button', { exact: true, name: '全部标为已读' })).toBeVisible()
    for (const jargon of ['站内消息中心', '低打扰异步反馈']) await expect(drawer).not.toContainText(jargon)
    await page.setViewportSize({ width: 390, height: 844 })
    const item = page.getByRole('region', { exact: true, name: '站内通知项' }).first()
    const open = item.getByRole('button', { exact: true, name: '查看结果' })
    const [itemBox, openBox] = [await item.boundingBox(), await open.boundingBox()]
    expect(openBox!.width).toBeLessThan(itemBox!.width / 2)
    expect(await open.getAttribute('class')).toContain('quiet')
    await page.setViewportSize({ width: 1280, height: 800 })
    await drawer.getByRole('button', { exact: true, name: '收起' }).click()
    await expect(page.getByRole('region', { exact: true, name: '委托进展简报' })).toBeVisible()
    await page.getByText('站内通知', { exact: true }).click()
    await drawer.getByRole('button', { exact: true, name: '全部标为已读' }).click()
    await drawer.getByRole('button', { exact: true, name: '收起' }).click()
    await expect(page.getByRole('region', { exact: true, name: '委托进展简报' })).toHaveCount(0)
  } finally {
    await app.close()
  }
})
