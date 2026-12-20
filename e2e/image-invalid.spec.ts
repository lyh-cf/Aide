import { expect, test } from '@playwright/test'
import { setup, start } from './fixture.js'

test('随机二进制和截断图片不能伪装成已识别的截图，后续合法图片仍然可用', async ({ page }) => {
  test.skip(process.platform !== 'darwin', '本机中文识字需要 macOS Vision')
  const server = await start()
  try {
    await setup(page, server.address)
    const api = server.address + '/api/private/attachments'
    const format = ['image/jpeg', 'image/png', 'image/webp']
    let state = 20261220
    const draw = (limit: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      return Math.floor(state / 4294967296 * limit)
    }
    const valid = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 900
      canvas.height = 300
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = 'white'
      ctx.fillRect(0, 0, 900, 300)
      ctx.fillStyle = 'black'
      ctx.font = 'bold 60px sans-serif'
      ctx.fillText('项目编号  738246', 45, 140)
      return canvas.toDataURL()
    })
    const png = Buffer.from(valid.split(',')[1]!, 'base64')
    const headers = { origin: server.address }
    for (let i = 0; i <= 64; i++) {
      const data = i === 64 ? png : i % 2 ? png.subarray(0, 1 + draw(32))
        : Buffer.from(Array.from({ length: 1 + draw(4096) }, () => draw(256)))
      const response = await page.request.post(api, {
        headers: { ...headers, 'content-type': i === 64 ? 'image/png' : format[draw(format.length)]!, 'x-aide-filename': `${i}.png` }, data,
      })
      expect(response.status()).toBe(201)
      const file = await response.json()
      const result = await page.request.post(`${api}/${file.id}/text`, { headers, data: {} })
      if (i < 64) {
        expect(result.status()).toBe(422)
        expect(await result.json()).not.toHaveProperty('text')
      } else {
        expect(result.status()).toBe(200)
        expect((await result.json()).text).toContain('738246')
      }
    }
    expect(await (await page.request.get(server.address + '/api/private/chat')).json()).toEqual([])
  } finally {
    await server.stop()
  }
})
