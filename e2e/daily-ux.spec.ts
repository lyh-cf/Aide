import { test, expect } from '@playwright/test'
import { start, setup } from './fixture.js'
import { scriptedServer } from './model-fixture.js'

test('移动视口下多轮对话支持检索定位、原地重新生成与编辑提问重发', async ({
  page,
}) => {
  const provider = await scriptedServer(() => undefined)
  const server = await start('0', { AIDE_MODEL_BASE: provider.base })
  try {
    await page.setViewportSize({ width: 390, height: 730 })
    await setup(page, server.address)
    await page.getByLabel('模型名称', { exact: true }).fill('daily')
    await page.getByLabel('API 密钥', { exact: true }).fill('fixture')
    await page.getByRole('button', { name: '验证并保存', exact: true }).click()
    await expect(page.getByText('已验证 · daily')).toBeVisible()
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    const input = page.getByLabel('输入消息', { exact: true })
    const articles = page.getByRole('article')
    for (let i = 1; i <= 4; i++) {
      provider.answer =
        '这是第' + i + '轮答复。'.repeat(50) + (i === 2 ? '湖心亭' : '')
      await input.fill('第' + i + '天的安排')
      await input.press('Enter')
      await expect(
        articles.nth(i - 1).getByRole('button', { exact: true, name: '重新生成' }),
      ).toBeVisible()
    }
    await page.getByLabel('搜索记录', { exact: true }).fill('湖心亭')
    const hit = page.getByRole('button', { exact: true, name: '定位消息' })
    await expect(hit).toContainText('湖心亭')
    await hit.click()
    await expect(articles.nth(1)).toBeFocused()

    provider.answer = '更新后的第2天西湖行程'
    await articles.nth(1).getByRole('button', { exact: true, name: '编辑提问' }).click()
    const editor = articles.nth(1).getByLabel('编辑提问内容', { exact: true })
    await expect(editor).toHaveValue('第2天的安排')
    await editor.fill('第2天改去西湖边')
    await articles.nth(1).getByRole('button', { exact: true, name: '发送修改' }).click()
    await expect(articles.nth(1)).toContainText('更新后的第2天西湖行程')
    expect(provider.requests).toHaveLength(5)
  } finally {
    provider.close()
    await server.stop()
  }
})
