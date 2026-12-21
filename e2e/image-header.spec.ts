import { expect, test } from '@playwright/test'
import { setup, start } from './fixture.js'
import { scriptedServer } from './model-fixture.js'

test('图片头接口区分有效尺寸、无法识别和已删除状态，界面隐藏文件头调试按钮', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    const picker = page.getByLabel('添加文件')
    await picker.setInputFiles({ name: '空.jpg', mimeType: 'image/jpeg', buffer: Buffer.alloc(0) })
    await expect(page.getByRole('alert')).toContainText('非空')
    const api = server.address + '/api/private/attachments'
    for (const width of [4096, 4097, 0]) {
      const buffer = Buffer.from('ffd8ffc0000b081000100001011100', 'hex')
      buffer.writeUInt16BE(width, 9)
      const name = `头部-${width}.jpg`
      await picker.setInputFiles({ name, mimeType: 'image/jpeg', buffer })
      await expect(page.getByRole('region', { name: '本条消息的图片' })).toContainText(name)
      await expect(page.getByRole('button', { name: '查看图片信息' })).toHaveCount(0)
      await expect(page.getByRole('button', { name: '只引用信息' })).toHaveCount(0)
      const [file] = await (await page.request.get(api)).json()
      const headerRes = await page.request.get(`${api}/${file.id}/image-header`)
      if (width) {
        expect(headerRes.status()).toBe(200)
        expect(await headerRes.json()).toEqual({ type: 'image/jpeg', width, height: 4096 })
      } else {
        expect(headerRes.status()).toBe(422)
      }
    }
  } finally {
    await server.stop()
  }
})

test('图片头按需读取真实格式而不主动轮询，草稿文字在上传期间保持不变', async ({ page }) => {
  const model = await scriptedServer(() => undefined)
  const server = await start('0', { AIDE_MODEL_BASE: model.base })
  try {
    await setup(page, server.address)
    await page.getByLabel('模型名称').fill('sample')
    await page.getByLabel('API 密钥').fill('test-only')
    await page.getByText('验证并保存').click()
    await expect(page.getByText('已验证 · sample')).toBeVisible()
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    const draft = page.getByLabel('输入消息')
    await draft.fill('保留草稿')
    const api = server.address + '/api/private/attachments'
    const reads: string[] = []
    page.on('request', (request) => {
      if (request.url().startsWith(api + '/')) reads.push(request.url())
    })
    const picker = page.getByLabel('添加文件')
    for (const format of ['jpeg', 'webp', 'png'] as const) {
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
      await picker.setInputFiles({ name, mimeType, buffer })
      await expect(page.getByRole('region', { name: '本条消息的图片' })).toContainText(name)
      const [file] = await (await page.request.get(api)).json()
      const endpoint = `${api}/${file.id}/image-header`
      expect(reads).not.toContain(endpoint)
      expect((await fetch(endpoint)).status).toBe(401)
      expect(await (await page.request.get(endpoint)).json()).toEqual({ type: `image/${format}`, width: 317, height: 29 })
      await expect(draft).toHaveValue('保留草稿')
    }
  } finally {
    await server.stop()
    model.close()
  }
})
