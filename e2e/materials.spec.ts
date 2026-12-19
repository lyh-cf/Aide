import { test, expect } from '@playwright/test'
import { start, setup } from './fixture.js'

test('个人资料上传保留原始版本，更新生成新版本并可撤权', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByLabel('资料名称').fill('脱敏简历')
    await page.getByLabel('来源').fill('粘贴')
    await page.getByLabel('用途').fill('求职匹配')
    await page.getByLabel('内容', { exact: true }).fill('脱敏简历 v1')
    await page.getByLabel('允许已授权模型处理').check()
    await page.getByRole('button', { name: '保存个人资料' }).click()
    const card = page.getByRole('region', { name: '资料 脱敏简历' })
    await expect(card).toBeVisible()
    await expect(card).toContainText('当前版本 v1')
    await expect(card).toContainText('允许模型处理')
    await page.getByText('更新为新版本').click()
    const update = card.locator('details form')
    await update.getByLabel('新内容').fill('脱敏简历 v2')
    await update.getByLabel('来源').fill('resume-v2.txt')
    await update.getByLabel('用途').fill('求职匹配')
    await update.getByLabel('允许已授权模型处理').check()
    await update.getByRole('button', { name: '创建新版本' }).click()
    await expect(card).toContainText('当前版本 v2')
    await expect(card).toContainText('v1')
    await expect(card).toContainText('v2')
    await card.getByRole('button', { name: '撤权此版本' }).first().click()
    await expect(card).toContainText('已撤权')
  } finally {
    await server.stop()
  }
})

test('登录后直接提交超限的个人资料请求，服务拒绝写入并继续接受正常请求', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    const url = server.address + '/api/private/materials'
    const headers = { origin: server.address }
    const data = { name: '样本', text: '正文', source: '合成', purpose: '核对', allowModel: false }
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

test('正文过长时三个入口都保留输入，不发送资料，缩短后能保存', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    const writes: string[] = []
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().includes('/api/private/materials'))
        writes.push(request.url())
    })
    const long = ('a'.repeat(511) + '\n').repeat(1024) + '末'
    const warning = '资料正文过长，请分段保存'
    await page.getByLabel('资料名称').fill('长度样本')
    await page.getByLabel('来源').fill('粘贴')
    await page.getByLabel('用途').fill('核对长度')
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
    await card.getByLabel('来源').fill('粘贴')
    await card.getByLabel('用途').fill('核对长度')
    const create = card.getByRole('button', { name: '创建新版本' })
    await create.click()
    await expect(card.getByRole('alert')).toHaveText(warning)
    await expect(card.getByRole('alert')).toBeInViewport()
    expect(writes).toHaveLength(1)
    expect(await update.inputValue()).toBe(long)
    await update.fill('第二版')
    await create.click()
    await expect(card).toContainText('当前版本 v2')
    await page.getByRole('button', { name: '助手', exact: true }).click()
    await page.getByRole('button', { name: '资料', exact: true }).click()
    const tray = page.getByRole('region', { name: '在对话中快捷上传资料' })
    await tray.getByLabel('资料名称').fill('对话样本')
    await tray.getByLabel('用途').fill('核对长度')
    const quick = tray.locator('textarea')
    await quick.fill(long)
    const submit = tray.getByRole('button', { name: '保存资料版本' })
    await submit.click()
    await expect(page.getByText(warning)).toBeInViewport()
    expect(writes).toHaveLength(2)
    expect(await quick.inputValue()).toBe(long)
    await quick.fill('短正文')
    await submit.click()
    await expect(page.getByText(/已保存资料「对话样本」/)).toBeVisible()
    expect(writes).toHaveLength(3)
  } finally {
    await server.stop()
  }
})

test('资料卡片上一键允许或停止模型处理，不用重新粘贴正文', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByLabel('资料名称').fill('我的简历')
    await page.getByLabel('来源').fill('手动粘贴')
    await page.getByLabel('用途').fill('了解我的工作经历')
    await page.getByLabel('内容', { exact: true }).fill('八年后端经验')
    await page.getByRole('button', { name: '保存个人资料' }).click()
    const card = page.getByRole('region', { name: '资料 我的简历' })
    await expect(card).toContainText('当前版本 v1 · 仅本地')
    await card.getByRole('button', { name: '允许模型处理' }).click()
    await expect(card).toContainText('当前版本 v2 · 允许模型处理')
    await expect(card.getByRole('status')).toHaveText('已生成 v2，助手可以按用途读取这份资料')
    await expect(card.locator('.version-item')).toHaveCount(2)
    await card.getByRole('button', { name: '改为仅本地' }).click()
    await expect(card).toContainText('当前版本 v3 · 仅本地')
  } finally {
    await server.stop()
  }
})
