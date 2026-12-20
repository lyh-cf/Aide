import { test, expect, type Page } from '@playwright/test'
import { setup, start } from './fixture.js'
import { scriptedServer } from './model-fixture.js'

async function session(page: Page) {
  const model = await scriptedServer(() => undefined)
  const server = await start('0', { AIDE_MODEL_BASE: model.base })
  await setup(page, server.address)
  await page.getByLabel('模型名称').fill('sample')
  await page.getByLabel('API 密钥').fill('test-only')
  await page.getByText('验证并保存').click()
  await expect(page.getByText('已验证 · sample')).toBeVisible()
  await page.getByRole('button', { name: '助手', exact: true }).click()
  const toggle = page.getByRole('button', { name: '附件', exact: true })
  const chip = page.getByRole('region', { name: '本条消息的图片' })
  const send = page.getByRole('button', { name: '发送', exact: true })
  const api = server.address + '/api/private/attachments'
  async function upload(buffer: Buffer) {
    await toggle.click()
    await page.getByLabel('选择图片或视频').setInputFiles({ name: '未发送的文件名.png', mimeType: 'image/png', buffer })
    await expect(chip).toBeVisible()
    return (await (await page.request.get(api)).json())[0].id as string
  }
  return { model, server, chip, send, api, toggle, upload, close: async () => { await server.stop(); model.close() } }
}

async function blank(page: Page) {
  const data = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 3000
    canvas.height = 750
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = '#e31535'
    ctx.fillRect(0, 0, 1500, 750)
    ctx.fillStyle = '#1248dd'
    ctx.fillRect(1500, 0, 1500, 750)
    return canvas.toDataURL()
  })
  return Buffer.from(data.split(',')[1]!, 'base64')
}

test('无字图片不盲发，显式切换视觉后实际收到正确的红蓝像素与缩放尺寸', async ({ page }) => {
  test.skip(process.platform !== 'darwin', '本机图片转换需要 macOS')
  const app = await session(page)
  try {
    const original = await blank(page)
    const id = await app.upload(original)
    expect((await fetch(`${app.api}/${id}/thumbnail`)).status).toBe(401)
    await app.send.click()
    await expect(page.getByText(/没有识别到文字/)).toBeVisible({ timeout: 10000 })
    expect(app.model.requests).toHaveLength(0)
    await page.getByRole('button', { name: /再次附上/ }).click()
    await app.chip.getByLabel('图片发送方式').selectOption('vision')
    await page.getByLabel('输入消息').fill('左右各是什么颜色？')
    await app.send.click()
    await expect(page.getByText(app.model.answer)).toBeVisible({ timeout: 10000 })
    const request = app.model.requests[0]!
    const last = JSON.parse(request).messages.at(-1)
    expect(last.content[0]).toEqual({ type: 'text', text: '左右各是什么颜色？' })
    expect(last.content[1].type).toBe('image_url')
    const url = last.content[1].image_url.url
    expect(url.startsWith('data:image/jpeg;base64,')).toBe(true)
    expect(Buffer.from(url.split(',')[1], 'base64').length).toBeLessThanOrEqual(2 * 1024 * 1024)
    expect(request.includes(original.toString('base64'))).toBe(false)
    expect(request.includes('未发送的文件名')).toBe(false)
    const pixels = await page.evaluate(async (url: string) => {
      const img = new Image()
      img.src = url
      await img.decode()
      const canvas = document.createElement('canvas')
      canvas.width = img.width
      canvas.height = img.height
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(img, 0, 0)
      return [img.width, img.height, ctx.getImageData(256, 256, 1, 1).data[0], ctx.getImageData(1792, 256, 1, 1).data[2]]
    }, url)
    expect(pixels.slice(0, 2)).toEqual([2048, 512])
    expect(pixels[2]).toBeGreaterThan(200)
    expect(pixels[3]).toBeGreaterThan(200)
  } finally {
    await app.close()
  }
})

test('发送结果未知期间不能误附下一张图，跨标签页切换模型后需重新确认发送', async ({ page }) => {
  const app = await session(page)
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  try {
    await app.upload(await blank(page))
    await app.chip.getByRole('button', { name: '从消息移除图片' }).click()
    await app.toggle.click()
    await page.route('**/api/private/chat', async (route) => {
      const response = await route.fetch()
      await gate
      await route.fulfill({ response })
    }, { times: 1 })
    await page.getByLabel('输入消息').fill('先发送文字')
    const pending = page.waitForRequest('**/api/private/chat')
    await app.send.click()
    await pending
    await expect(page.getByRole('button', { name: '附到消息' })).toBeDisabled({ timeout: 1500 })
    release()
    await expect(page.getByText(app.model.answer)).toBeVisible()
    await app.toggle.click()
    await page.getByRole('button', { name: '附到消息' }).click()
    await app.chip.getByLabel('图片发送方式').selectOption('vision')
    const changed = await page.request.post(app.server.address + '/api/private/model', {
      headers: { origin: app.server.address }, data: { model: 'next-model', key: 'test-only' },
    })
    expect(changed.status()).toBe(204)
    await page.getByLabel('输入消息').fill('看一下这张图')
    await app.send.click()
    await expect(page.getByText(/接收模型已变化/)).toBeVisible()
    await expect(app.chip).toContainText('next-model')
    await expect(page.getByLabel('输入消息')).toHaveValue('看一下这张图')
    expect(app.model.requests).toHaveLength(1)
  } finally {
    release()
    await app.close()
  }
})

test('损坏原件和删除后重试都不发模型，复用消息编号换图会冲突', async ({ page }) => {
  test.skip(process.platform !== 'darwin', '本机图片转换需要 macOS')
  const app = await session(page)
  try {
    const id = await app.upload(Buffer.from('不是图片'))
    await app.send.click()
    await expect(page.getByText(/图片已损坏/)).toBeVisible()
    const api = app.server.address + '/api/private/chat'
    const [turn] = await (await page.request.get(api)).json()
    const headers = { origin: app.server.address }
    const data = { id: turn.id, question: turn.question, image: turn.image }
    expect((await page.request.post(api, { headers, data })).status()).toBe(204)
    expect((await page.request.post(api, { headers, data: { ...data, image: { ...turn.image, mode: 'vision' } } })).status()).toBe(409)
    expect((await page.request.post(api, { headers, data: { ...data, history: { auto: true } } })).status()).toBe(400)
    expect((await page.request.post(`${app.api}/${id}/delete`, { headers, data: {} })).status()).toBe(204)
    await page.reload()
    await page.getByRole('button', { name: '重试', exact: true }).click()
    await expect(page.getByText(/图片已删除或不可用/)).toBeVisible()
    expect(app.model.requests).toHaveLength(0)
  } finally {
    await app.close()
  }
})
