import { test, expect } from '@playwright/test'
import { password, setup, start } from './fixture.js'

test('回到首页直接对话，跨页保留临时草稿，随机视口检查发送按钮', async ({
  page,
}) => {
  const server = await start()
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  try {
    await setup(page, server.address)
    await page.goto(server.address)
    const input = page.getByLabel('输入消息', { exact: true })
    await expect(input).toBeInViewport({ timeout: 2000 })
    const temp = page.getByLabel('临时交流（禁止写入记忆）', { exact: true })
    await temp.check()
    await input.fill('草稿🌱')
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await expect(input).toHaveValue('草稿🌱')
    await expect(temp).toBeChecked()
    let seed = 1216
    const rand = (n: number) => (seed = (seed * 16807) % 2147483647) % n
    for (let i = 0; i < 32; i++) {
      const width = i ? 320 + rand(1150) : 320
      await page.setViewportSize({ width, height: 568 + rand(410) })
      await page.emulateMedia({ colorScheme: i % 2 ? 'light' : 'dark' })
      const size = [0, 1, 15999, 16000, 16001, rand(17000)][i % 6]!
      await input.fill('字'.repeat(size))
      const send = page.getByRole('button', { name: '发送', exact: true })
      await expect(send).toBeEnabled({ enabled: size > 0 && size <= 16000 })
      await expect(send).toBeInViewport({ ratio: 1, timeout: 1000 })
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width)
    }
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByRole('button', { exact: true, name: '退出登录' }).click()
    await page.getByLabel('密码', { exact: true }).fill(password)
    await page.getByRole('button', { exact: true, name: '登录' }).click()
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await expect(input).toHaveValue('')
    await expect(temp).not.toBeChecked()
    expect(errors).toEqual([])
  } finally {
    await server.stop()
  }
})
