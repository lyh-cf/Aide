import { test, expect } from '@playwright/test'
import { start, setup } from './fixture.js'

test('在设置里只填一句话就能记住，默认长期；可纠正、遗忘并按范围删除', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await expect(page.getByLabel('用户原话')).toHaveCount(0)
    await expect(page.getByLabel('作用范围')).toHaveCount(0)
    await page.getByLabel('记忆内容').fill('偏好上海的 Agent 岗位')
    await page.getByRole('button', { name: '记住', exact: true }).click()
    await expect(page.getByRole('status').filter({ hasText: '已记住' })).toBeVisible()
    await expect(page.getByLabel('记忆内容')).toHaveValue('')
    const card = page.getByRole('region', { name: '记忆 偏好上海的 Agent 岗位' })
    await expect(card).toBeVisible()
    await expect(card).toContainText('长期 · 生效中')
    await expect(card).toContainText('在设置中添加')
    await expect(card).not.toContainText('原话')
    await card.getByRole('button', { name: '纠正' }).click()
    await expect(page.getByLabel('纠正依据的用户原话')).toHaveCount(0)
    await page.getByLabel('纠正后的记忆内容').fill('偏好上海和杭州的 Agent 岗位')
    await page.getByRole('button', { name: '保存纠正' }).click()
    await expect(card).toContainText('已取代')
    await expect(card).toContainText('已被「偏好上海和杭州的 Agent 岗位」取代')
    await expect(card).toContainText('至')
    const corrected = page.getByRole('region', { name: '记忆 偏好上海和杭州的 Agent 岗位' })
    await expect(corrected).toBeVisible()
    await expect(corrected).toContainText('更正自「偏好上海的 Agent 岗位」')
    for (const text of [await card.innerText(), await corrected.innerText()]) {
      expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-|global|superseded|active|来源 user/)
    }

    await corrected.getByRole('button', { name: '遗忘' }).click()
    await expect(corrected).toContainText('已遗忘')
    await corrected.getByRole('button', { name: '彻底删除此范围' }).click()
    const dialog = page.getByRole('dialog', { name: '删除记忆范围确认' })
    await expect(dialog).toContainText('永久删除 2 条长期记忆')
    await expect(dialog).toContainText('原话')
    await expect(dialog).toContainText('备份')
    await expect(dialog).toContainText('对话')
    await dialog.getByRole('button', { name: '保留' }).click()
    await expect(dialog).not.toBeVisible()
    await expect(corrected).toBeVisible()

    await corrected.getByRole('button', { name: '彻底删除此范围' }).click()
    await dialog.getByRole('button', { name: '确认删除范围' }).click()
    await expect(page.getByRole('status').filter({ hasText: '已永久删除 2 条长期记忆' })).toBeVisible()
    await expect(page.getByRole('region', { name: '记忆 偏好上海和杭州的 Agent 岗位' })).toHaveCount(0)
    await expect(card).toHaveCount(0)
    await page.getByLabel('记忆内容').fill('偏好上海和杭州的 Agent 岗位')
    await page.getByRole('button', { name: '记住', exact: true }).click()
    await expect(page.getByRole('region', { name: '记忆 偏好上海和杭州的 Agent 岗位' })).toContainText('长期 · 生效中')
  } finally {
    await server.stop()
  }
})
