import { test, expect, type Page } from '@playwright/test'
import { startWithDelegationModel, setup } from './fixture.js'

async function noOverflow(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  )
  expect(overflow).toBeLessThanOrEqual(1)
}

test('移动宽度在深色与浅色主题下覆盖主对话、独立话题、委托与产物、资料与记忆和设置且无横向溢出', async ({
  page,
}) => {
  const pageErrors: string[] = []
  page.on('pageerror', (err) => pageErrors.push(err.message))
  await page.setViewportSize({ width: 390, height: 844 })
  await page.emulateMedia({ colorScheme: 'dark' })
  const server = await startWithDelegationModel()
  try {
    await setup(page, server.address)
    const darkBackground = await page.evaluate(
      () => getComputedStyle(document.body).backgroundColor,
    )
    expect(darkBackground).toBe('rgb(13, 23, 20)')
    await noOverflow(page)
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await expect(page.getByLabel('输入消息', { exact: true })).toBeVisible()
    await expect(page.locator('.composer-upload-pill')).toBeVisible()
    await expect(page.getByLabel('临时交流（禁止写入记忆）', { exact: true })).toBeVisible()
    await noOverflow(page)

    await page.getByRole('button', { name: '新话题', exact: true }).click()
    await expect(page.locator('.topic-context-pill')).toContainText('独立话题')
    await noOverflow(page)
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await noOverflow(page)

    const request = '每天早上九点整理本周末的徒步路线'
    const input = page.getByLabel('输入消息', { exact: true })
    await input.fill(request)
    await input.press('Enter')
    await expect(page.getByText('约定已生效', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: '委托与产物', exact: true }).click()
    const card = page.locator('.agreement').filter({ hasText: request })
    const pause = card.getByRole('button', { name: '暂停', exact: true })
    await pause.click()
    await expect(card.getByText('已暂停', { exact: true })).toBeVisible()
    await noOverflow(page)
    await card.getByRole('button', { name: '恢复', exact: true }).click()
    await expect(pause).toBeVisible()
    await expect(card.getByRole('button', { exact: true, name: '结束委托' })).toBeVisible()
    await expect(card.getByRole('button', { exact: true, name: '删除委托' })).toBeVisible()
    await expect(card.locator('.agreement-controls button')).toHaveCount(5)
    await card.getByRole('button', { exact: true, name: '结束委托' }).click()
    await expect(card.getByText('已结束', { exact: true })).toBeVisible()
    await expect(card.getByRole('button', { exact: true, name: '结束委托' })).toHaveCount(0)
    await noOverflow(page)

    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    await expect(page.getByLabel('记忆内容', { exact: true })).toBeVisible()
    await noOverflow(page)

    await page.getByText('站内通知', { exact: true }).click()
    await page.getByRole('button', { name: '免打扰设置', exact: true }).click()
    await expect(page.locator('.notifications-drawer')).toBeHidden()
    await expect(page.locator('#settings-notifications')).toBeFocused()
    await expect(page.locator('#settings-notifications')).toBeInViewport()
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await expect(page.getByLabel('模型名称', { exact: true })).toBeVisible()
    await noOverflow(page)

    await page.emulateMedia({ colorScheme: 'light' })
    const lightBackground = await page.evaluate(
      () => getComputedStyle(document.body).backgroundColor,
    )
    expect(lightBackground).toBe('rgb(244, 243, 238)')
    await noOverflow(page)

    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await expect(page.getByLabel('输入消息', { exact: true })).toBeVisible()
    await expect(page.locator('.composer-upload-pill')).toBeVisible()
    await expect(page.getByLabel('临时交流（禁止写入记忆）', { exact: true })).toBeVisible()
    await noOverflow(page)
    expect(pageErrors).toEqual([])
  } finally {
    await server.stop()
  }
})
