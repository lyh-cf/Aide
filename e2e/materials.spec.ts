import { test, expect } from '@playwright/test'
import { start, setup } from './fixture.js'

test('个人资料上传保留原始版本，更新生成新版本并可撤权', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByLabel('资料名称').fill('脱敏简历')
    await page.getByLabel('来源').fill('粘贴')
    await page.getByLabel('用途').fill('求职匹配')
    await page.getByLabel('内容', { exact: true }).fill('脱敏简历 v1')
    await page.getByLabel('允许已授权模型处理').check()
    await page.getByRole('button', { name: '保存个人资料' }).click()
    const card = page.getByRole('region', { name: '资料 脱敏简历' })
    await expect(card).toBeVisible()
    await expect(card).toContainText('当前版本 v1')
    await expect(card).toContainText('允许模型处理')
    await page.getByText('更新为新版本').click()
    const update = card.locator('details form')
    await update.getByLabel('新内容').fill('脱敏简历 v2')
    await update.getByLabel('来源').fill('resume-v2.txt')
    await update.getByLabel('用途').fill('求职匹配')
    await update.getByLabel('允许已授权模型处理').check()
    await update.getByRole('button', { name: '创建新版本' }).click()
    await expect(card).toContainText('当前版本 v2')
    await expect(card).toContainText('v1')
    await expect(card).toContainText('v2')
    await card.getByRole('button', { name: '撤权此版本' }).first().click()
    await expect(card).toContainText('已撤权')
  } finally {
    await server.stop()
  }
})

test('资料卡片上一键允许或停止模型处理，不用重新粘贴正文', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByLabel('资料名称').fill('我的简历')
    await page.getByLabel('来源').fill('手动粘贴')
    await page.getByLabel('用途').fill('了解我的工作经历')
    await page.getByLabel('内容', { exact: true }).fill('八年后端经验')
    await page.getByRole('button', { name: '保存个人资料' }).click()
    const card = page.getByRole('region', { name: '资料 我的简历' })
    await expect(card).toContainText('当前版本 v1 · 仅本地')
    await card.getByRole('button', { name: '允许模型处理' }).click()
    await expect(card).toContainText('当前版本 v2 · 允许模型处理')
    await expect(card.getByRole('status')).toHaveText('已生成 v2，助手可以按用途读取这份资料')
    await expect(card.locator('.version-item')).toHaveCount(2)
    await card.getByRole('button', { name: '改为仅本地' }).click()
    await expect(card).toContainText('当前版本 v3 · 仅本地')
  } finally {
    await server.stop()
  }
})
