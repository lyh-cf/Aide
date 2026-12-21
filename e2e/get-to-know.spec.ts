import { test, expect, type Page } from '@playwright/test'
import { start, startWithDelegationModel, setup } from './fixture.js'

// 卡片要等记忆列表读回后才能判断显不显示，断言“不显示”前先等这次请求
const memoriesLoaded = (page: Page) =>
  page.waitForResponse((r) => r.url().endsWith('/api/private/memories/all'))

async function noOverflow(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  )
  expect(overflow).toBeLessThanOrEqual(1)
}

test('还没有长期记忆时，对话里的卡片一次问一个问题，身份和近况分层保存，第三个写进回答要求', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    const card = page.getByRole('region', { exact: true, name: '了解你' })
    await expect(card).toContainText('我还不太了解你')
    await expect(card).toBeInViewport()
    await noOverflow(page)
    // 卡片不挡输入框：点击会检查输入框没有被别的元素盖住
    await page.getByLabel('输入消息', { exact: true }).click()

    await card.getByRole('button', { exact: true, name: '开始' }).click()
    await expect(card).toContainText('第 1/3 个')
    await expect(card).toContainText('你平时主要做什么？')
    const answer = card.getByRole('textbox')
    const next = card.getByRole('button', { exact: true, name: '保存并继续' })
    await expect(next).toBeDisabled()
    await answer.fill('独立开发一个私人助手')
    await noOverflow(page)
    await next.click()

    await expect(card).toContainText('第 2/3 个')
    const feedback = card.getByRole('status')
    await expect(feedback).toContainText(
      '已记住「我平时主要做：独立开发一个私人助手」',
    )
    await expect(feedback).toBeInViewport()
    await answer.fill('整理本月旅行计划')
    await next.click()

    await expect(card).toContainText('第 3/3 个')
    await expect(answer).toHaveValue('')
    await answer.fill('先给结论')
    await next.click()
    await expect(feedback).toContainText('已记住 2 条，回答要求已更新')
    await expect(feedback).toBeInViewport()
    await card.getByRole('button', { exact: true, name: '好的' }).click()
    await expect(card).toHaveCount(0)

    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    const core = page.getByRole('region', { exact: true, name: '核心画像' })
    const recent = page.getByRole('region', { exact: true, name: '情景与外部线索' })
    await expect(core.getByRole('region', { exact: true, name: '记忆 我平时主要做：独立开发一个私人助手' })).toContainText('你手动添加')
    await expect(recent.getByRole('region', { exact: true, name: '记忆 我最近最关心：整理本月旅行计划' })).toBeVisible()
    const stored = await (await page.request.get(server.address + '/api/private/memories/all')).json()
    expect(stored).toEqual(expect.arrayContaining([
      expect.objectContaining({ text: '我平时主要做：独立开发一个私人助手', tier: 'core' }),
      expect.objectContaining({ text: '我最近最关心：整理本月旅行计划', tier: 'episodic' }),
    ]))
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await expect(page.getByLabel('回答要求', { exact: true })).toHaveValue('先给结论')

    await page.getByRole('button', { name: '主对话', exact: true }).click()
    const loaded = memoriesLoaded(page)
    await page.reload()
    await loaded
    await expect(page.getByRole('button', { exact: true, name: '示例：直接问我' })).toBeVisible()
    await expect(card).toHaveCount(0)
  } finally {
    await server.stop()
  }
})

test('点「以后再说」后卡片收起，刷新后在这个浏览器里也不再出现', async ({
  page,
}) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    const card = page.getByRole('region', { exact: true, name: '了解你' })
    await card.getByRole('button', { exact: true, name: '以后再说' }).click()
    await expect(card).toHaveCount(0)
    const loaded = memoriesLoaded(page)
    await page.reload()
    await loaded
    await expect(page.getByRole('button', { exact: true, name: '示例：直接问我' })).toBeVisible()
    await expect(card).toHaveCount(0)
  } finally {
    await server.stop()
  }
})

test('在设置里记住一条长期记忆后，对话里不再显示卡片', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    const card = page.getByRole('region', { exact: true, name: '了解你' })
    await expect(card).toBeVisible()

    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    await page.getByLabel('记忆内容', { exact: true }).fill('我住在杭州')
    await page.getByRole('button', { name: '记住', exact: true }).click()
    await expect(
      page.getByRole('status').filter({ hasText: '已记住' }),
    ).toBeVisible()
    const loaded = memoriesLoaded(page)
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await loaded
    await expect(page.getByRole('button', { exact: true, name: '示例：直接问我' })).toBeVisible()
    await expect(card).toHaveCount(0)
  } finally {
    await server.stop()
  }
})

test('最后一轮很长时，打开对话页也能直接看到卡片', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const server = await startWithDelegationModel()
  try {
    await setup(page, server.address)
    const origin = crypto.randomUUID()
    await page.request.post(server.address + '/api/private/chat', {
      headers: { origin: server.address },
      data: { id: origin, question: '请研究项目 mobile 的源码' },
    })
    await expect
      .poll(async () => {
        const list = await (await page.request.get(server.address + '/api/private/delegations')).json()
        return list.some((item: any) => item.origin === origin)
      })
      .toBe(true)
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await expect(page.getByText('约定已生效')).toBeVisible()
    const card = page.getByRole('region', { exact: true, name: '了解你' })
    await expect(card.getByRole('button', { exact: true, name: '开始' })).toBeInViewport()
    await noOverflow(page)
  } finally {
    await server.stop()
  }
})

test('答案保存不了时在卡片里写明原因并停在这一步', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    const existing = 'a'.repeat(2995)
    await page.getByLabel('回答要求', { exact: true }).fill(existing)
    await page.getByRole('button', { name: '保存资料', exact: true }).click()
    await expect(page.getByText('资料已保存')).toBeVisible()

    await page.getByRole('button', { name: '主对话', exact: true }).click()
    const card = page.getByRole('region', { exact: true, name: '了解你' })
    await card.getByRole('button', { exact: true, name: '开始' }).click()
    const answer = card.getByRole('textbox')
    const next = card.getByRole('button', { exact: true, name: '保存并继续' })
    await page.route('**/api/private/memories/consider', (route) => route.abort(), { times: 1 })
    await answer.fill('我不喜欢加班')
    await next.click()
    const error = card.getByRole('alert')
    await expect(error).toContainText('保存失败，请检查连接后重试')
    await expect(error).toBeInViewport()
    await expect(card).toContainText('第 1/3 个')
    await expect(answer).toHaveValue('我不喜欢加班')

    await card.getByRole('button', { exact: true, name: '跳过' }).click()
    await card.getByRole('button', { exact: true, name: '跳过' }).click()
    await expect(card).toContainText('第 3/3 个')
    await answer.fill('先给结论再展开')
    await next.click()
    await expect(error).toContainText('3000')
    await expect(error).toBeInViewport()
    await expect(card).toContainText('第 3/3 个')

    await page.getByRole('button', { name: '设置', exact: true }).click()
    await expect(page.getByLabel('回答要求', { exact: true })).toHaveValue(existing)
    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    await expect(page.getByRole('textbox', { name: '记忆内容', exact: true })).toBeVisible()
    expect(await (await page.request.get(server.address + '/api/private/memories/all')).json()).toEqual([])
  } finally {
    await server.stop()
  }
})

test('答了最近最关心的事后，可以让助手提议一项后台委托：只把请求填进输入框，不替用户发送', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    const card = page.getByRole('region', { exact: true, name: '了解你' })
    await card.getByRole('button', { exact: true, name: '开始' }).click()
    await card.getByRole('button', { exact: true, name: '跳过' }).click()
    await card.getByRole('textbox').fill('准备下个月的面试')
    await card.getByRole('button', { exact: true, name: '保存并继续' }).click()
    await card.getByRole('button', { exact: true, name: '跳过' }).click()
    await expect(card.getByRole('status')).toContainText('已记住 1 条')
    const propose = card.getByRole('button', { exact: true, name: '让 Aide 提议一项' })
    await expect(propose).toBeInViewport()
    await propose.click()
    await expect(card).toHaveCount(0)
    const input = page.getByLabel('输入消息', { exact: true })
    await expect(input).toBeFocused()
    await expect(input).toHaveValue(/^我最近最关心：准备下个月的面试。.*先提议一项具体的.*我同意后再建立。$/)
    await expect(page.getByRole('article')).toHaveCount(0)
  } finally {
    await server.stop()
  }
})

test('没答最近最关心的事时，结束页不出现提议按钮', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    const card = page.getByRole('region', { exact: true, name: '了解你' })
    await card.getByRole('button', { exact: true, name: '开始' }).click()
    await card.getByRole('textbox').fill('做后端开发')
    await card.getByRole('button', { exact: true, name: '保存并继续' }).click()
    await card.getByRole('button', { exact: true, name: '跳过' }).click()
    await card.getByRole('button', { exact: true, name: '跳过' }).click()
    await expect(card.getByRole('status')).toContainText('已记住 1 条')
    await expect(card.getByRole('button', { exact: true, name: '让 Aide 提议一项' })).toHaveCount(0)
  } finally {
    await server.stop()
  }
})
