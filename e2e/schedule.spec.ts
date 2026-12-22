import { test, expect } from '@playwright/test'
import { startWithDelegationModel, setup } from './fixture.js'

test('后台委托显示持续运行计划且支持改期，不暴露旧版观察来源用途枚举', async ({ page }) => {
  const server = await startWithDelegationModel()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await page.getByLabel('输入消息', { exact: true }).fill('请研究项目 schedule 的最新进展')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByText('约定已生效')).toBeVisible()
    const receipt = page.locator('.chat-turn .agreement-summary')
    await expect(receipt.getByLabel('执行规律', { exact: true })).toHaveText('每天 09:00')
    await expect(receipt.locator('.schedule-panel, .schedule-fields, .agreement-disclosures')).toHaveCount(0)
    await expect(receipt.getByRole('button')).toHaveCount(1)
    await receipt.getByRole('button', { exact: true, name: '管理委托' }).click()
    await expect(page.locator('.delegations-page .agreement')).toBeFocused()
    await expect(page.getByLabel('下一次执行', { exact: true })).toContainText('下次执行：')

    const schedulePanel = page.getByRole('region', { exact: true, name: '持续运行计划' })
    await schedulePanel.getByText('设置持续运行计划', { exact: true }).click()
    await expect(schedulePanel.getByLabel('运行用途', { exact: true })).toHaveCount(0)
    await schedulePanel.getByRole('combobox', { name: '执行方式', exact: true }).selectOption('at')
    await schedulePanel.getByLabel('时区', { exact: true }).fill('America/New_York')
    await schedulePanel.getByLabel('指定时间', { exact: true }).fill('2030-12-20T09:00')
    await schedulePanel.getByRole('button', { exact: true, name: '保存计划' }).click()
    await expect(schedulePanel.getByText('计划已保存')).toBeVisible()

    const saved = await (await page.request.get(server.address + '/api/private/delegations')).json()
    expect(saved[0].schedule).toMatchObject({
      purpose: 'agent',
      kind: 'at',
      timezone: 'America/New_York',
      at: Date.parse('2030-12-20T14:00:00Z'),
      nextRun: Date.parse('2030-12-20T14:00:00Z'),
    })
  } finally {
    await server.stop()
  }
})
