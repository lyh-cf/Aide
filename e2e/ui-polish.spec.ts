import { test, expect } from '@playwright/test'
import { setup, start } from './fixture.js'

const request = '睡前我把一个开源项目交给你。请读源码，解释 Agent Loop 怎样调用工具，给我一份 Markdown 报告。'

test('委托草稿里并排的两个输入框上沿对齐、高度相同；资料引用的委托下拉按委托名称列出', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '助手', exact: true }).click()
    await page.getByLabel('输入消息').fill(request)
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByText('委托草稿')).toBeVisible({ timeout: 2000 })

    const source = page.getByLabel('项目与版本')
    const budget = page.getByLabel('费用上限（美元）')
    const [a, b] = [await source.boundingBox(), await budget.boundingBox()]
    expect(Math.abs(a!.y - b!.y)).toBeLessThanOrEqual(1)
    expect(Math.abs(a!.height - b!.height)).toBeLessThanOrEqual(1)

    await source.fill('aide@v1.0')
    await page.getByRole('button', { name: '保存草稿' }).click()
    await expect(page.getByText('草稿已保存').or(page.getByText('已保存'))).toBeVisible()
    const created = await page.request.post(server.address + '/api/private/materials', {
      headers: { origin: server.address },
      data: { name: '笔记', text: '一些笔记', source: '手动粘贴', purpose: '参考', allowModel: false },
    })
    expect(created.status()).toBe(201)
    await page.getByRole('button', { name: '设置', exact: true }).click()
    const option = page.getByLabel('引用到委托').locator('option').first()
    await expect(option).toHaveText(/^睡前我把一个开源项目交给你。.*· aide@v1\.0$/)
  } finally {
    await server.stop()
  }
})

test('深色模式下设置页的输入框和多行输入框都是深色底，文字看得清', async ({ page }) => {
  const server = await start()
  try {
    await page.emulateMedia({ colorScheme: 'dark' })
    await setup(page, server.address)
    await page.getByRole('button', { name: '设置', exact: true }).click()
    const instructions = page.getByLabel('回答要求')
    await instructions.fill('先给结论')
    const luminance = (rgb: string) => {
      const [r, g, b] = rgb.match(/\d+/g)!.slice(0, 3).map(Number)
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
    }
    const style = await instructions.evaluate((el) => {
      const s = getComputedStyle(el)
      return { bg: s.backgroundColor, color: s.color }
    })
    expect(luminance(style.bg)).toBeLessThan(80)
    expect(luminance(style.color) - luminance(style.bg)).toBeGreaterThan(100)
    const input = await page.getByLabel('助手名称').evaluate((el) => getComputedStyle(el).backgroundColor)
    expect(style.bg).toBe(input)
  } finally {
    await server.stop()
  }
})

test('英文浏览器里，每轮旁边的时间也是 24 小时制', async ({ browser }) => {
  const context = await browser.newContext({ locale: 'en-US', timezoneId: 'Asia/Shanghai' })
  const page = await context.newPage()
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '助手', exact: true }).click()
    // 没有连接模型时，研究请求也会生成草稿，这一轮会出现在时间线里
    await page.getByLabel('输入消息').fill(request)
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByText('委托草稿')).toBeVisible({ timeout: 2000 })
    const time = page.locator('.turn-time').last()
    await expect(time).toHaveText(/^\d{2}:\d{2}$/)
  } finally {
    await server.stop()
    await context.close()
  }
})

test('没有执行中、待决定或新结果时对话页顶部不显示状态胶囊；点一轮对话里的文字选中时这一轮没有描边', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '助手', exact: true }).click()
    await expect(page.getByLabel('搜索记录')).toBeVisible()
    await expect(page.locator('.activity-pulse-pill')).toHaveCount(0)
    await expect(page.getByText('持续在线')).toHaveCount(0)

    await page.getByLabel('输入消息').fill(request)
    await page.getByRole('button', { name: '发送', exact: true }).click()
    const turn = page.getByRole('article').first()
    await expect(turn.getByText('委托草稿')).toBeVisible({ timeout: 2000 })
    // 鼠标点进来会让这一轮获得焦点（跳转定位要用），但不画描边；键盘焦点才描边
    await turn.locator('.question').click()
    expect(await turn.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('none')
  } finally {
    await server.stop()
  }
})
