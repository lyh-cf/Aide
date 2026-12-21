import { test, expect } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { Attachment } from '@aide/contracts'
import { start, setup } from './fixture.js'

test('资料库并行上传与拖放，展示缩略图，移出后仍可下载并可重新加入', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    const api = server.address + '/api/private/attachments'
    const library = async () => Attachment.array().parse(await (await page.request.get(api + '?library=1')).json())
    const region = page.getByRole('region', { name: '个人资料库', exact: true })
    const raw = Buffer.from('第一列,第二列\n旅行,课本')
    await region.getByLabel('选择资料文件', { exact: true }).setInputFiles([
      { name: '出行.csv', mimeType: 'text/csv', buffer: raw },
      { name: '样本.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([0, 1, 254, 255]) },
      { name: '行程.txt', mimeType: 'text/plain', buffer: Buffer.from('周末行程') },
      { name: '像素.gif', mimeType: 'image/gif', buffer: Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64') },
    ])
    await expect.poll(async () => (await library()).length).toBe(4)
    const binary = (await library()).find((item) => item.name === '样本.bin')!
    expect(binary).toMatchObject({ type: 'application/octet-stream', inLibrary: true })
    expect(await (await page.request.get(api + '/' + binary.id)).body()).toEqual(Buffer.from([0, 1, 254, 255]))
    await expect(region.locator('img.library-thumb')).toBeVisible()
    await expect.poll(() => region.locator('img.library-thumb').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1)
    await region.evaluate((target) => {
      const transfer = new DataTransfer()
      transfer.items.add(new File(['# 书单'], '书单.md', { type: 'text/markdown' }))
      target.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }))
    })
    await expect(region.getByRole('region', { exact: true, name: '资料 书单.md' })).toBeVisible()
    const file = (await library()).find((item) => item.name === '出行.csv')!
    expect(file.inLibrary).toBe(true)
    const card = region.getByRole('region', { exact: true, name: '资料 出行.csv' })
    await card.getByRole('button', { name: '移出资料库', exact: true }).click()
    await expect(card.getByRole('button', { name: '加入资料库', exact: true })).toBeVisible()
    expect((await library()).map((item) => item.id)).not.toContain(file.id)
    const download = page.waitForEvent('download')
    await card.getByRole('link', { name: '下载', exact: true }).click()
    expect(readFileSync(await (await download).path())).toEqual(raw)
    await card.getByRole('button', { name: '加入资料库', exact: true }).click()
    await expect(card.getByRole('button', { name: '移出资料库', exact: true })).toBeVisible()
    expect((await library()).map((item) => item.id)).toContain(file.id)
    page.once('dialog', (dialog) => dialog.accept())
    await card.getByRole('button', { name: '删除', exact: true }).click()
    await expect(card).toHaveCount(0)
    expect((await page.request.get(api + '/' + file.id)).status()).toBe(404)
  } finally {
    await server.stop()
  }
})

test('窄屏保存 Markdown 笔记后可预览、修改标题与备注，刷新保留原件', async ({ page }) => {
  const server = await start()
  try {
    await page.setViewportSize({ width: 390, height: 844 })
    await setup(page, server.address)
    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    await page.getByRole('button', { exact: true, name: '新建笔记' }).click()
    await page.getByLabel('笔记标题', { exact: true }).fill('出发')
    const body = '# 旅行\n周六八点在车站集合'
    await page.getByLabel('笔记正文', { exact: true }).fill(body)
    await page.getByRole('button', { exact: true, name: '保存笔记' }).click()
    const card = page.getByRole('region', { name: '资料 出发', exact: true })
    await card.getByRole('button', { name: '预览', exact: true }).click()
    await expect(card.locator('pre')).toHaveText(body)
    await card.getByRole('button', { name: '编辑', exact: true }).click()
    await card.getByLabel('显示名称', { exact: true }).fill('出发时间')
    await card.getByLabel('备注', { exact: true }).fill('  留意天气  ')
    await card.getByRole('button', { name: '保存修改', exact: true }).click()
    const updated = page.getByRole('region', { name: '资料 出发时间', exact: true })
    await expect(updated).toBeVisible()
    await page.reload()
    await expect(updated).toContainText('留意天气')
    await expect(updated).toContainText('出发.md')
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0)
    const path = await updated.getByText('下载').getAttribute('href')
    expect(await (await page.request.get(server.address + path)).text()).toBe(body)
  } finally {
    await server.stop()
  }
})

test('笔记和元数据写入拒绝超限内容、非法字段与跨站请求，原有资料保持不变', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    const api = server.address + '/api/private/attachments'
    const headers = { origin: server.address }
    const payload = { title: '周记', content: '甲'.repeat(2 * 1024 * 1024 + 1) }
    expect((await page.request.post(api + '/note', { data: payload, headers })).status()).toBe(400)
    const data = { title: '周记', content: '下午去书店' }
    expect((await page.request.post(api + '/note', { data })).status()).toBe(403)
    const response = await page.request.post(api + '/note', { data, headers })
    expect(response.status()).toBe(201)
    const file = Attachment.parse(await response.json())
    const url = api + '/' + file.id
    expect((await page.request.patch(url, { data: { inLibrary: 'false' }, headers })).status()).toBe(400)
    expect((await page.request.patch(url, { data: { note: 'x'.repeat(501) }, headers })).status()).toBe(400)
    expect((await page.request.patch(url, { data: { title: 'hello' } })).status()).toBe(403)
    expect(await (await page.request.get(api + '?library=1')).json()).toEqual([file])
  } finally {
    await server.stop()
  }
})
