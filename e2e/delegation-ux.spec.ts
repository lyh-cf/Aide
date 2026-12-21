import { test, expect } from '@playwright/test'
import { setup, startWithDelegationModel } from './fixture.js'

test('多项委托可按名称或内容定位，切换时保留未提交的编辑', async ({ page }) => {
  const server = await startWithDelegationModel()
  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await setup(page, server.address)
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    const message = page.getByLabel('输入消息', { exact: true })
    await message.fill('请研究青松项目的最新动态')
    await message.press('Enter')
    await expect(page.getByText('约定已生效').first()).toBeVisible()
    await message.fill('请研究红杉项目的最新动态')
    await message.press('Enter')
    await expect(page.getByText('约定已生效')).toHaveCount(2)

    await page.getByRole('button', { name: '委托与产物', exact: true }).click()
    const search = page.getByRole('searchbox', { exact: true, name: '搜索委托' })
    await expect(search).toBeInViewport({ timeout: 1500 })
    await expect(page.getByText('查看原消息').first()).toBeInViewport()

    await search.fill('红杉')
    await page.getByRole('button', { exact: true, name: '打开委托 请研究红杉项目的最新动态' }).click()
    const firCard = page.locator('.agreement').filter({ hasText: '红杉' })
    await firCard.getByRole('button', { name: '修改', exact: true }).click()
    await firCard.getByLabel('名称', { exact: true }).fill('红杉二期动态追踪')

    await search.fill('青松')
    await page.getByRole('button', { exact: true, name: '打开委托 请研究青松项目的最新动态' }).click()
    const pineCard = page.locator('.agreement').filter({ hasText: '青松' })
    await expect(pineCard.getByRole('button', { name: '暂停', exact: true })).toBeInViewport()

    await page.setViewportSize({ width: 320, height: 640 })
    await search.fill('无匹配')
    await expect(page.getByText('没有匹配的委托')).toBeVisible()
    await search.fill('红杉')
    await page.getByRole('button', { exact: true, name: '打开委托 请研究红杉项目的最新动态' }).click()
    await expect(firCard.getByLabel('名称', { exact: true })).toHaveValue('红杉二期动态追踪')
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
  } finally {
    await server.stop()
  }
})

test('「委托与产物」里每个「查看原消息」都在它所属的卡片里，不夹在卡片之间', async ({ page }) => {
  const server = await startWithDelegationModel()
  try {
    await page.setViewportSize({ width: 390, height: 844 })
    await setup(page, server.address)
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    const message = page.getByLabel('输入消息', { exact: true })
    for (const project of ['青松', '红杉']) {
      await message.fill(`请研究${project}项目的动态，每天整理摘要`)
      await message.press('Enter')
      await expect(page.getByText('约定已生效').last()).toBeVisible()
    }
    await page.getByRole('button', { name: '委托与产物', exact: true }).click()
    const origins = page.getByRole('button', { exact: true, name: '查看原消息' })
    await expect(origins).toHaveCount(2)
    for (const button of await origins.all()) {
      expect(await button.evaluate((el) => !!el.closest('.agreement'))).toBe(true)
    }
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await expect(page.getByRole('button', { exact: true, name: '查看原消息' })).toHaveCount(0)
  } finally {
    await server.stop()
  }
})
