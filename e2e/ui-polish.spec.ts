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
