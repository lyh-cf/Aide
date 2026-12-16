import { test, expect, type Page } from '@playwright/test'
import { start, setup } from './fixture.js'

async function noOverflow(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  )
  expect(overflow).toBeLessThanOrEqual(1)
}

test('移动宽度在深色与浅色主题下覆盖对话、控制、待办和设置且无横向溢出', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.emulateMedia({ colorScheme: 'dark' })
  const server = await start()
  try {
    await setup(page, server.address)
    const darkBackground = await page.evaluate(
      () => getComputedStyle(document.body).backgroundColor,
    )
    expect(darkBackground).not.toBe('rgb(246, 247, 243)')
    await noOverflow(page)
    await page.getByRole('button', { name: '助手', exact: true }).click()
    await expect(page.getByLabel('输入消息')).toBeVisible()
    await expect(page.getByLabel('启用历史提问')).toBeVisible()
    await noOverflow(page)

    const origin = crypto.randomUUID()
    await page.request.post(server.address + '/api/private/chat', {
      headers: { origin: server.address },
      data: { id: origin, question: '请研究项目 mobile 的源码' },
    })
    const list = await (await page.request.get(server.address + '/api/private/delegations')).json()
    const draft = list.find((item: any) => item.origin === origin)
    await page.request.post(
      server.address + '/api/private/delegations/' + draft.id + '/confirm',
      {
        headers: { origin: server.address },
        data: { ...draft.terms, source: 'mobile@1', budget: 1 },
      },
    )
    await expect
      .poll(
        async () => {
          const status = await (
            await page.request.get(server.address + '/api/private/research/' + draft.id)
          ).json()
          return status.decision?.reason ?? null
        },
        { timeout: 5000 },
      )
      .not.toBeNull()

    await page.getByRole('button', { name: '我的委托', exact: true }).click()
    await expect(page.getByRole('region', { name: '待决定' })).toBeVisible()
    await expect(page.getByRole('button', { name: '取消委托' })).toBeVisible()
    await expect(page.getByRole('button', { name: '删除委托' })).toBeVisible()
    await noOverflow(page)

    await page.getByRole('button', { name: '设置', exact: true }).click()
    await expect(page.getByLabel('模型名称')).toBeVisible()
    await expect(page.getByLabel('记忆内容')).toBeVisible()
    await noOverflow(page)

    await page.emulateMedia({ colorScheme: 'light' })
    const lightBackground = await page.evaluate(
      () => getComputedStyle(document.body).backgroundColor,
    )
    expect(lightBackground).toBe('rgb(246, 247, 243)')
    await noOverflow(page)

    await page.getByRole('button', { name: '助手', exact: true }).click()
    await expect(page.getByLabel('输入消息')).toBeVisible()
    await expect(page.getByLabel('启用历史提问')).toBeVisible()
    await noOverflow(page)
  } finally {
    await server.stop()
  }
})
