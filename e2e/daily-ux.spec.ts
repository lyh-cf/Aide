import { test, expect } from '@playwright/test'
import { start, setup } from './fixture.js'
import { scriptedServer } from './model-fixture.js'

test('多轮检索显示命中内容，引用可见，新话题不会继续发送历史提问', async ({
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
    const newTopic = page.getByRole('button', { name: '新话题' })
    await page.route('**/chat/topic', (route) => route.abort(), { times: 1 })
    await newTopic.click()
    await expect(page.getByText('切换失败，请检查连接后重试')).toBeVisible()
    await expect(reference).toBeInViewport()
    await expect(input).toHaveValue('下周如何安排')
    await newTopic.click()
    await expect(page.getByText('已开始新话题')).toBeVisible()
    await expect(page.getByLabel('启用历史提问')).not.toBeChecked()
    await expect(input).toHaveValue('下周如何安排')
    await input.press('Enter')
    await expect(articles.nth(4)).toBeVisible()
    await expect.poll(() => provider.requests.length).toBe(5)
    expect(
      JSON.parse(provider.requests.at(-1)!).messages.filter(
        (m: { role: string }) => m.role !== 'system',
      ),
    ).toEqual([
      { role: 'user', content: '下周如何安排' },
    ])
  } finally {
    provider.close()
    await server.stop()
  }
})
