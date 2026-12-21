import { test, expect } from '@playwright/test'
import { start, setup } from './fixture.js'
import { scriptedServer } from './model-fixture.js'

test('个人资料默认允许模型处理且来源与用途选填，更新生成新版本并可撤权，助手可立即读取', async ({ page }) => {
  const mock = await scriptedServer((results) =>
    results.length ? undefined : { name: 'list_materials', args: {} },
  )
  mock.answerFor = (raw) =>
    raw.includes('脱敏简历') ? '已读到你的资料：脱敏简历' : '未读到资料'
  const server = await start('0', { AIDE_MODEL_BASE: mock.base })
  try {
    await setup(page, server.address)
    await page.getByLabel('模型名称').fill('test')
    await page.getByLabel('API 密钥').fill('test-secret')
    await page.getByText('验证并保存').click()
    await expect(page.getByText('已验证 · test')).toBeVisible()
    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()

    await expect(page.getByLabel('允许已授权模型处理')).toBeChecked()
    await expect(page.getByLabel('引用到委托')).toHaveCount(0)
    await page.getByLabel('资料名称').fill('脱敏简历')
    await page.getByLabel('内容', { exact: true }).fill('脱敏简历 v1：熟悉 TypeScript 与 SQLite')
    await page.getByRole('button', { name: '保存个人资料' }).click()

    const card = page.getByRole('region', { name: '资料 脱敏简历' })
    await expect(card).toBeVisible()
    await expect(card).toContainText('当前版本 v1 · 允许模型处理')

    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await page.getByLabel('输入消息').fill('看看我有哪些资料')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByText('已读到你的资料：脱敏简历')).toBeVisible()

    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    await card.getByText('更新为新版本').click()
    const update = card.locator('details form')
    await expect(update.getByLabel('允许已授权模型处理')).toBeChecked()
    await update.getByLabel('新内容').fill('脱敏简历 v2')
    await update.getByRole('button', { name: '创建新版本' }).click()
    await expect(card).toContainText('当前版本 v2 · 允许模型处理')
    await expect(card).toContainText('v1')
    await expect(card).toContainText('v2')
    await card.getByRole('button', { name: '撤权此版本' }).first().click()
    await expect(card).toContainText('已撤权')
  } finally {
    await server.stop()
    mock.close()
  }
})

test('登录后直接提交超限的个人资料请求，服务拒绝写入并继续接受正常请求', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    const url = server.address + '/api/private/materials'
    const headers = { origin: server.address }
    const data = { name: '样本', text: '正文', allowModel: false }
    const postLarge = (path: string) => page.evaluate(async (target) => {
      const response = await fetch(target, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'x'.repeat(4 * 1024 * 1024) }),
      })
      return response.status
    }, path)
    expect(await postLarge(url)).toBe(413)
    const saved = await page.request.post(url, { headers, data })
    expect(saved.status()).toBe(201)
    const { id } = await saved.json()
    const versions = `${url}/${id}/versions`
    expect(await postLarge(versions)).toBe(413)
    const items = await (await page.request.get(url)).json()
    expect(items).toHaveLength(1)
    expect(items[0].versions).toHaveLength(1)
  } finally {
    await server.stop()
  }
})

test('正文过长时设置页新建、更新与对话统一上传均拦截超限内容，缩短后可正常保存', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    const writes: string[] = []
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().includes('/api/private/materials'))
        writes.push(request.url())
    })
    const long = ('a'.repeat(511) + '\n').repeat(1024) + '末'
    const warning = '资料正文过长，请分段保存'
    await page.getByLabel('资料名称').fill('长度样本')
    const text = page.getByPlaceholder('粘贴资料正文…')
    await text.fill(long)
    const save = page.getByRole('button', { name: '保存个人资料' })
    await save.click()
    await expect(page.getByRole('alert')).toHaveText(warning)
    await expect(page.getByRole('alert')).toBeInViewport()
    expect(writes).toHaveLength(0)
    expect(await text.inputValue()).toBe(long)
    await text.fill('第一版')
    await save.click()

    const card = page.getByRole('region', { name: '资料 长度样本' })
    await card.getByText('更新为新版本').click()
    const update = card.getByLabel('新内容')
    await update.fill(long)
    const create = card.getByRole('button', { name: '创建新版本' })
    await create.click()
    await expect(card.getByRole('alert')).toHaveText(warning)
    await expect(card.getByRole('alert')).toBeInViewport()
    expect(writes).toHaveLength(1)
    expect(await update.inputValue()).toBe(long)
    await update.fill('第二版')
    await create.click()
    await expect(card).toContainText('当前版本 v2')
    expect(writes).toHaveLength(2)

    await page.locator('#settings-materials input[type="file"]').setInputFiles({
      name: '超长资料样本.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from(long),
    })
    await expect(page.getByRole('alert')).toContainText('512 KiB')
    expect(writes).toHaveLength(2)

    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await page.getByLabel('添加文件').setInputFiles({
      name: '超长对话样本.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from(long),
    })
    await expect(page.getByRole('region', { name: '本条消息的文档' })).toContainText('超长对话样本.md')
    expect(writes).toHaveLength(2)
  } finally {
    await server.stop()
  }
})

test('资料卡片默认允许模型处理，支持一键改为仅本地或恢复允许模型处理', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    await page.getByLabel('资料名称').fill('我的简历')
    await page.getByLabel('内容', { exact: true }).fill('八年后端经验')
    await page.getByRole('button', { name: '保存个人资料' }).click()
    const card = page.getByRole('region', { name: '资料 我的简历' })
    await expect(card).toContainText('当前版本 v1 · 允许模型处理')
    await card.getByRole('button', { name: '改为仅本地' }).click()
    await expect(card).toContainText('当前版本 v2 · 仅本地')
    await card.getByRole('button', { name: '允许模型处理' }).click()
    await expect(card).toContainText('当前版本 v3 · 允许模型处理')
    await expect(card.getByRole('status')).toHaveText('已生成 v3，助手可以读取这份资料')
    await expect(card.locator('.version-item')).toHaveCount(3)
  } finally {
    await server.stop()
  }
})
