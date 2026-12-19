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
    await expect(card).toContainText('你手动添加')
    await expect(card).not.toContainText('原话')
    await card.getByRole('button', { name: '纠正' }).click()
    await expect(page.getByLabel('纠正依据的用户原话')).toHaveCount(0)
    await page.getByLabel('纠正后的记忆内容').fill('偏好上海和杭州的 Agent 岗位')
    await page.getByRole('button', { name: '保存纠正' }).click()
    const history = page.getByRole('group', { name: '记忆历史' })
    await expect(history.locator('summary')).toHaveText('历史：1 条已取代或已遗忘')
    await expect(card).toBeHidden()
    await history.locator('summary').click()
    await expect(card).toContainText('已取代')
    await expect(card).toContainText('已被「偏好上海和杭州的 Agent 岗位」取代')
    await expect(card).toContainText('至')
    const corrected = page.getByRole('region', { name: '记忆 偏好上海和杭州的 Agent 岗位' })
    await expect(corrected).toBeVisible()
    await expect(corrected).toContainText('更正自「偏好上海的 Agent 岗位」')
    await expect(corrected).toContainText('你手动更正')
    for (const text of [await card.innerText(), await corrected.innerText()]) {
      expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-|global|superseded|active|来源 user/)
    }

    await corrected.getByRole('button', { name: '遗忘' }).click()
    await expect(history.locator('summary')).toHaveText('历史：2 条已取代或已遗忘')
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

test('在设置里遗忘后底部提示可以撤销；记忆历史里已遗忘的可以恢复，已取代的可以改回；又更正过的旧记录不能越过', async ({ page }) => {
  const server = await start()
  const status = async (text: string) =>
    ((await (await page.request.get(server.address + '/api/private/memories/all')).json()) as { text: string; status: string }[]).find(
      (m) => m.text === text,
    )?.status
  try {
    await setup(page, server.address)
    await page.getByLabel('记忆内容').fill('我住在杭州')
    await page.getByRole('button', { name: '记住', exact: true }).click()
    const hangzhou = page.getByRole('region', { name: '记忆 我住在杭州' })
    await expect(hangzhou).toContainText('长期 · 生效中')

    // 遗忘后底部出现提示，可以当场撤销
    await hangzhou.getByRole('button', { name: '遗忘' }).click()
    const toast = page.getByRole('status', { name: '操作提示' })
    await expect(toast).toContainText('已遗忘「我住在杭州」')
    await expect(toast.getByRole('button', { name: '撤销' })).toBeInViewport()
    await toast.getByRole('button', { name: '撤销' }).click()
    await expect(toast).toContainText('已恢复「我住在杭州」')
    await expect(toast.getByRole('button', { name: '撤销' })).toHaveCount(0)
    await expect(hangzhou).toContainText('长期 · 生效中')
    expect(await status('我住在杭州')).toBe('active')

    // 提示过一会儿收起后，在记忆历史里恢复
    await hangzhou.getByRole('button', { name: '遗忘' }).click()
    await expect(toast).toContainText('已遗忘「我住在杭州」')
    const history = page.getByRole('group', { name: '记忆历史' })
    await history.locator('summary').click()
    await hangzhou.getByRole('button', { name: '恢复' }).click()
    await expect(hangzhou).toContainText('长期 · 生效中')
    expect(await status('我住在杭州')).toBe('active')

    // 纠正后，旧的那条可以改回；改回后新的一条归档
    await hangzhou.getByRole('button', { name: '纠正' }).click()
    await page.getByLabel('纠正后的记忆内容').fill('我住在上海')
    await page.getByRole('button', { name: '保存纠正' }).click()
    const shanghai = page.getByRole('region', { name: '记忆 我住在上海' })
    await expect(shanghai).toContainText('长期 · 生效中')
    await expect(page.getByRole('status').filter({ hasText: '已纠正' })).toBeVisible()
    // 历史清空后折叠组会收起，这里再展开一次
    await history.locator('summary').click()
    await hangzhou.getByRole('button', { name: '改回这条' }).click()
    await expect(hangzhou).toContainText('长期 · 生效中')
    // 同一次操作只在底部提示里反馈，顶部上一次纠正的结果不再留着
    await expect(page.getByRole('status', { name: '操作提示' })).toContainText('已恢复「我住在杭州」')
    await expect(page.getByRole('status').filter({ hasText: '已纠正' })).toHaveCount(0)
    expect(await status('我住在上海')).toBe('forgotten')
    await expect(shanghai.getByRole('button', { name: '恢复' })).toBeVisible()

    // 恢复更正后的那条：旧的重新标为已取代；再更正一次后，最早那条不能越过中间那条
    await shanghai.getByRole('button', { name: '恢复' }).click()
    await expect(shanghai).toContainText('长期 · 生效中')
    expect(await status('我住在杭州')).toBe('superseded')
    await shanghai.getByRole('button', { name: '纠正' }).click()
    await page.getByLabel('纠正后的记忆内容').fill('我住在深圳')
    await page.getByRole('button', { name: '保存纠正' }).click()
    await expect(page.getByRole('region', { name: '记忆 我住在深圳' })).toContainText('长期 · 生效中')
    await expect(shanghai.getByRole('button', { name: '改回这条' })).toBeVisible()
    await expect(hangzhou.getByRole('button', { name: /改回这条|恢复/ })).toHaveCount(0)
  } finally {
    await server.stop()
  }
})
