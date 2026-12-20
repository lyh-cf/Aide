import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { setup, start } from './fixture.js'
import { scriptedServer } from './model-fixture.js'

test('缺失时长仍显示视频轨尺寸，删除后不可查看', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '助手', exact: true }).click()
    await page.getByRole('button', { name: '附件', exact: true }).click()
    const tray = page.getByRole('region', { name: '本机附件' })
    const buffer = readFileSync('experiments/attachments/green.webm')
    const at = buffer.indexOf(Buffer.from('448988', 'hex'))
    expect(at).toBeGreaterThan(0)
    buffer.set([0xec, 0x89], at)
    await tray.getByLabel('选择图片或视频').setInputFiles({ name: '未知.webm', mimeType: 'video/webm', buffer })
    await tray.getByRole('button', { name: '查看视频信息' }).click()
    await expect(tray.getByRole('status')).toContainText('WebM · 192 × 108 · 时长未知')
    const api = server.address + '/api/private/attachments'
    const [file] = await (await page.request.get(api)).json()
    await tray.getByRole('button', { name: '删除原件' }).click()
    await tray.getByRole('button', { name: '确认删除' }).click()
    await expect(tray.getByText('未知.webm')).toHaveCount(0)
    expect((await page.request.get(`${api}/${file.id}/video-header`)).status()).toBe(404)
  } finally {
    await server.stop()
  }
})

test('视频按需读容器，查看不发送，引用只保留声明类型、编号和字节数', async ({ page }) => {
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
    await draft.fill('核对文件')
    const api = server.address + '/api/private/attachments'
    const requests: string[] = []
    page.on('request', (r) => { if (r.url().startsWith(api + '/')) requests.push(r.url()) })
    await page.getByRole('button', { name: '附件', exact: true }).click()
    const tray = page.getByRole('region', { name: '本机附件' })
    for (const [sample, type, width, height, durationMs] of [
      ['blue.mp4', 'video/mp4', 320, 180, 1250],
      ['green.webm', 'video/webm', 192, 108, 1600],
    ] as const) {
      const buffer = readFileSync(`experiments/attachments/${sample}`)
      const name = `仅本机-${sample}.mp4`
      await tray.getByLabel('选择图片或视频').setInputFiles({ name, mimeType: 'video/mp4', buffer })
      await expect(tray.getByText(name)).toBeVisible()
      const [file] = await (await page.request.get(api)).json()
      const endpoint = `${api}/${file.id}/video-header`
      expect(requests).not.toContain(endpoint)
      await tray.getByRole('button', { name: '查看视频信息' }).first().click({ timeout: 3000 })
      const info = tray.getByRole('status')
      await expect(info).toContainText(`${width} × ${height} · ${durationMs / 1000} 秒`)
      expect(requests.filter((url) => url === endpoint)).toHaveLength(1)
      expect((await fetch(endpoint)).status).toBe(401)
      expect(await (await page.request.get(endpoint)).json()).toEqual({ type, width, height, durationMs })
      await expect(draft).toHaveValue('核对文件')
      if (type === 'video/mp4') continue
      await expect(info).toContainText('与上传声明 video/mp4 不符')
      await tray.getByRole('button', { name: '引用信息' }).first().click()
      const text = `核对文件\n【本机附件 ${file.id}，video/mp4，${buffer.length} 字节。仅提供文件信息，未提供原件内容。】`
      await expect(draft).toHaveValue(text)
      expect(model.requests).toHaveLength(0)
      await page.getByRole('button', { name: '发送', exact: true }).click()
      await expect(page.getByText(model.answer)).toBeVisible()
      expect(model.requests).toHaveLength(1)
      const request = model.requests[0]!
      expect(JSON.parse(request).messages.at(-1)).toEqual({ role: 'user', content: text })
      expect(request).not.toMatch(/"(?:width|height|durationMs|duration)"\s*:/i)
      for (const value of [name, server.dir, 'video/webm', buffer.toString('base64')]) expect(request).not.toContain(value)
    }
  } finally {
    await server.stop()
    model.close()
  }
})
