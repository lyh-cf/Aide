import { test, expect } from '@playwright/test'
import { setup, start } from './fixture.js'

test('多项委托可按目标或项目定位，切换时保留未提交的编辑', async ({ page }) => {
  const server = await start()
  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await setup(page, server.address)
    await page.getByRole('button', { name: '助手', exact: true }).click()
    const message = page.getByLabel('输入消息')
    await message.fill('请研究青松项目的源码')
    await message.press('Enter')
    await page.getByLabel('项目与版本').fill('Pine@1')
    await page.getByRole('button', { name: '确认委托' }).click()
    await expect(page.getByText('约定已生效')).toBeVisible()
    await message.fill('请研究红杉项目的源码')
    await message.press('Enter')
    await expect(page.getByText('委托草稿')).toBeVisible()
    await page.getByRole('button', { name: '我的委托', exact: true }).click()
    await expect(page.getByText('委托草稿')).toBeVisible()
    const search = page.getByRole('searchbox', { name: '搜索委托' })
    await expect(search).toBeInViewport({ timeout: 1500 })
    await expect(page.getByRole('region', { name: '待决定' })).toBeInViewport()
    await expect(page.getByText('查看原消息').first()).toBeInViewport()
    await search.fill('红杉')
    await page.getByRole('button', { name: /打开.*红杉/ }).click()
    await expect(page.getByLabel('项目与版本')).toBeInViewport()
    await page.getByLabel('项目与版本').fill('Fir@2')
    await search.fill('pine')
    await page.getByRole('button', { name: /打开.*青松/ }).click()
    await expect(
      page.getByRole('button', { name: '暂停', exact: true }),
    ).toBeInViewport()
    await page.setViewportSize({ width: 320, height: 640 })
    await search.fill('无匹配')
    await expect(page.getByText('没有匹配的委托')).toBeVisible()
    await search.fill('红杉')
    await page.getByRole('button', { name: /打开.*红杉/ }).click()
    await expect(page.getByLabel('项目与版本')).toHaveValue('Fir@2')
    await expect(page.getByText('委托草稿')).toBeInViewport()
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(320)
  } finally {
    await server.stop()
  }
})
