import { test, expect, type Page } from '@playwright/test'
import { setup, start, startWithDelegationModel } from './fixture.js'

const request = '请研究开源 Agent Loop 的最新架构演进并每天早上整理报告'

async function send(page: Page, text: string) {
  await page.getByLabel('输入消息').fill(text)
  await page.getByRole('button', { name: '发送', exact: true }).click()
}

test('对话委托直接生效，可修改约定并回到原消息', async ({ page }) => {
  const server = await startWithDelegationModel()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await send(page, request)
    await expect(page.getByText('约定已生效')).toBeVisible({ timeout: 2000 })
    await expect(page.getByText('委托草稿')).toHaveCount(0)
    await expect(page.getByLabel('费用上限（美元）')).toHaveCount(0)
    await expect(page.getByLabel('项目与版本')).toHaveCount(0)

    await page.getByRole('button', { name: '委托与产物', exact: true }).click()
    await expect(page.getByRole('button', { name: /草稿|历史未确认/ })).toHaveCount(0)
    const card = page.locator('.agreement').first()
    await expect(card).toContainText('开源 Agent Loop')
    await card.locator('summary', { hasText: '历史版本' }).click()
    await expect(card.getByText(/上限 \$/)).toHaveCount(0)

    await card.getByRole('button', { name: '修改', exact: true }).click()
    await card.getByLabel('名称').fill('Agent Loop 架构每日简报')
    await card.getByRole('button', { name: '保存', exact: true }).click()
    await expect(card.getByText('已保存，下次执行按新的要求')).toBeVisible()
    await expect(card.getByRole('heading', { name: 'Agent Loop 架构每日简报' })).toBeVisible()

    await card.getByText('查看原消息').click()
    await expect(page.locator('article:focus')).toContainText(request)
  } finally {
    await server.stop()
  }
})

test('委托接口不再接收草稿操作，报告返工拒绝分叉成待确认草稿', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    const id = crypto.randomUUID()
    const version = crypto.randomUUID()
    const headers = { origin: server.address }
    for (const action of ['confirm', 'save', 'discard', 'revisions', `revisions/${version}/confirm`, `revisions/${version}/discard`]) {
      const response = await page.request.post(`${server.address}/api/private/delegations/${id}/${action}`, {
        headers, data: {},
      })
      expect(response.status(), action).toBe(404)
    }
    const response = await page.request.post(`${server.address}/api/private/research/${id}/report/${version}/followup`, {
      headers, data: { version, action: 'rework', question: '另起一项', target: 'new' },
    })
    expect(response.status()).toBe(400)
  } finally {
    await server.stop()
  }
})
