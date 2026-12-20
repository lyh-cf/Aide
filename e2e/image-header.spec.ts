import { expect, test } from '@playwright/test'
import { setup, start } from './fixture.js'
import { scriptedServer } from './model-fixture.js'

test('图片信息区分单帧估算、无法识别和原件不可用', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '助手', exact: true }).click()
    await page.getByRole('button', { name: '附件', exact: true }).click()
    const tray = page.getByRole('region', { name: '本机附件' })
    const picker = tray.getByLabel('选择图片或视频')
    await picker.setInputFiles({ name: '空.jpg', mimeType: 'image/jpeg', buffer: Buffer.alloc(0) })
    await expect(tray.getByRole('alert')).toContainText('非空')
    for (const width of [4096, 4097, 0]) {
      const buffer = Buffer.from('ffd8ffc0000b081000100001011100', 'hex')
      buffer.writeUInt16BE(width, 9)
      const name = `头部-${width}.jpg`
      await picker.setInputFiles({ name, mimeType: 'image/jpeg', buffer })
      await expect(page.getByRole('region', { name: '本条消息的图片' })).toContainText(name)
      await page.getByRole('button', { name: '附件', exact: true }).click()
      await expect(tray.getByText(name)).toBeVisible()
      await tray.getByRole('button', { name: '查看图片信息' }).first().click()
      const result = tray.getByRole('status')
      if (width) await expect(result).toContainText(`${width} × 4096`)
      else await expect(result).toContainText('未识别出图片尺寸')
      if (width > 4096) await expect(result).toContainText('单帧占用超过 64 MiB')
      else await expect(result).not.toContainText('单帧占用超过')
      await tray.getByRole('button', { name: '收起图片信息' }).click()
    }
    await page.route('**/image-header', (route) => route.fulfill({ status: 404 }))
    await tray.getByRole('button', { name: '查看图片信息' }).first().click()
    await expect(tray.getByRole('alert')).toContainText('无法读取图片')
  } finally {
    await server.stop()
  }
})

test('图片头按需查看，上传类型不符时说明差异，草稿和对话只含原引用', async ({ page }) => {
  const model = await scriptedServer(() => undefined)
  const server = await start('0', { AIDE_MODEL_BASE: model.base })
  try {
    await setup(page, server.address)
    await page.getByLabel('模型名称').fill('sample')
    await page.getByLabel('API 密钥').fill('test-only')
    await page.getByText('验证并保存').click()
    await expect(page.getByText('已验证 · sample')).toBeVisible()
    await page.getByRole('button', { name: '助手', exact: true }).click()
    const draft = page.getByLabel('输入消息')
    await draft.fill('保留草稿')
    const api = server.address + '/api/private/attachments'
    const reads: string[] = []
    page.on('request', (request) => {
      if (request.url().startsWith(api + '/')) reads.push(request.url())
    })
    await page.getByRole('button', { name: '附件', exact: true }).click()
    const tray = page.getByRole('region', { name: '本机附件' })
    for (const format of ['jpeg', 'webp', 'png']) {
      const url = await page.evaluate((format) => {
        const canvas = document.createElement('canvas')
        canvas.width = 317
        canvas.height = 29
        return canvas.toDataURL('image/' + format)
      }, format)
      expect(url).toContain(`data:image/${format};base64,`)
      const buffer = Buffer.from(url.split(',')[1]!, 'base64')
      const name = `仅本机-${format}.jpg`
      const mimeType = format === 'png' ? 'image/jpeg' : `image/${format}`
      await tray.getByLabel('选择图片或视频').setInputFiles({ name, mimeType, buffer })
      await expect(page.getByRole('region', { name: '本条消息的图片' })).toContainText(name)
      await page.getByRole('button', { name: '附件', exact: true }).click()
      await expect(tray.getByText(name)).toBeVisible()
      const [file] = await (await page.request.get(api)).json()
      const endpoint = `${api}/${file.id}/image-header`
      expect(reads).not.toContain(endpoint)
      await tray.getByRole('button', { name: '查看图片信息' }).first().click({ timeout: 2500 })
      const info = tray.getByRole('status')
      await expect(info).toContainText(`${format === 'webp' ? 'WebP' : format.toUpperCase()} · 317 × 29 · 9193 像素`)
      expect(reads.filter((url) => url === endpoint)).toHaveLength(1)
      expect((await fetch(endpoint)).status).toBe(401)
      expect(await (await page.request.get(endpoint)).json()).toEqual({ type: `image/${format}`, width: 317, height: 29 })
      await expect(draft).toHaveValue('保留草稿')
      if (format !== 'png') continue
      await expect(info).toContainText('与上传声明 image/jpeg 不符')
      await tray.getByRole('button', { name: '引用信息' }).first().click()
      const text = `保留草稿\n【本机附件 ${file.id}，image/jpeg，${buffer.length} 字节。仅提供文件信息，未提供原件内容。】`
      await expect(draft).toHaveValue(text)
      expect(model.requests).toHaveLength(0)
      await page.getByRole('button', { name: '发送', exact: true }).click()
      await expect(page.getByText(model.answer)).toBeVisible()
      expect(model.requests).toHaveLength(1)
      const request = model.requests[0]!
      expect(JSON.parse(request).messages.at(-1)).toEqual({ role: 'user', content: text })
      expect(request).not.toMatch(/"(?:width|height|pixels|pixelCount)"\s*:/i)
      for (const privateValue of [name, server.dir, '317 × 29', 'image/png', buffer.toString('base64')])
        expect(request).not.toContain(privateValue)
    }
  } finally {
    await server.stop()
    model.close()
  }
})
