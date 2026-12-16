import { test, expect } from '@playwright/test'
import { start, setup } from './fixture.js'

test('确认委托时一并保存持续运行计划并显示下一次执行', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '助手', exact: true }).click()
    await page.getByLabel('输入消息').fill('请研究项目 schedule 的源码')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await page.getByLabel('项目与版本').fill('schedule@1')
    await page.locator('summary').filter({ hasText: '持续运行计划' }).click()
    await page.getByLabel('执行方式').selectOption('fixed_interval')
    await page.getByLabel('间隔（分钟）', { exact: true }).fill('5')
    await page.getByLabel('首次检查').selectOption('notify')
    await page.getByText('确认委托').click()
    await expect(page.getByText('约定已生效')).toBeVisible()
    await expect(page.getByLabel('下一次执行')).toContainText('下次执行：')
    await expect(page.getByLabel('下一次执行')).not.toContainText('下次执行：无')
    const list = await (await page.request.get(server.address + '/api/private/delegations')).json()
    expect(list[0]).toMatchObject({
      state: 'Active',
      revision: 1,
      terms: { source: 'schedule@1' },
      schedule: {
        kind: 'fixed_interval',
        everyMs: 300000,
        status: 'active',
        firstBehavior: 'notify',
      },
    })
    expect(list[0].schedule.nextRun).toBeGreaterThan(Date.now())

    const schedulePanel = page.getByRole('region', { name: '持续运行计划' })
    await schedulePanel.getByText('设置持续运行计划').click()
    await schedulePanel.getByLabel('运行用途').selectOption('observe')
    await schedulePanel.getByLabel('执行方式').selectOption('at')
    await schedulePanel.getByLabel('时区', { exact: true }).fill('America/New_York')
    await schedulePanel.getByLabel('指定时间', { exact: true }).fill('2030-12-20T09:00')
    await schedulePanel.getByRole('button', { name: '保存计划' }).click()
    await expect(schedulePanel.getByText('计划已保存')).toBeVisible()
    const saved = await (await page.request.get(server.address + '/api/private/delegations')).json()
    expect(saved[0].schedule).toMatchObject({
      purpose: 'observe',
      kind: 'at',
      timezone: 'America/New_York',
      at: Date.parse('2030-12-20T14:00:00Z'),
      nextRun: Date.parse('2030-12-20T14:00:00Z'),
    })
  } finally {
    await server.stop()
  }
})
