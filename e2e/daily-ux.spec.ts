import { test, expect } from '@playwright/test'
import { start, setup } from './fixture.js'
import { scriptedServer } from './model-fixture.js'

test('多轮检索显示命中内容，引用可见，对比提问由历史记录作答、不调用模型', async ({
  page,
}) => {
  const provider = await scriptedServer(() => undefined)
  const server = await start('0', { AIDE_MODEL_BASE: provider.base })
  try {
    await page.setViewportSize({ width: 390, height: 730 })
    await setup(page, server.address)
    await page.getByLabel('模型名称').fill('daily')
    await page.getByLabel('API 密钥').fill('fixture')
    await page.getByText('验证并保存').click()
    await expect(page.getByText('已验证 · daily')).toBeVisible()
    await page.getByRole('button', { name: '助手', exact: true }).click()
    const input = page.getByLabel('输入消息')
    const articles = page.getByRole('article')
    for (let i = 1; i <= 4; i++) {
      provider.answer =
        '这是第' + i + '轮答复。'.repeat(50) + (i === 2 ? '湖心亭' : '')
      await input.fill('第' + i + '天的安排')
      await input.press('Enter')
      await expect(
        articles.nth(i - 1).getByRole('button', { name: '引用此消息' }),
      ).toBeVisible()
    }
    await page.getByLabel('搜索记录').fill('湖心亭')
    const hit = page.getByRole('button', { name: '定位消息' })
    await expect(hit).toContainText('湖心亭')
    await hit.click()
    await expect(articles.nth(1)).toBeFocused()
    await articles.nth(1).getByRole('button', { name: '引用此消息' }).click()
    await expect(input).toBeFocused()
    const reference = page.getByRole('button', { name: /第2天的安排/ })
    await expect(reference).toBeInViewport()
    await reference.click()
    await expect(page.getByRole('combobox', { name: '引用对象' })).toBeFocused()
    await page.getByLabel('时间范围').selectOption('compare')
    await expect(reference).toContainText('对比当时与现在')
    await input.fill('下周如何安排')
    await input.press('Enter')
    await expect(articles.nth(4)).toContainText('当时（')
    expect(provider.requests).toHaveLength(4)
  } finally {
    provider.close()
    await server.stop()
  }
})
