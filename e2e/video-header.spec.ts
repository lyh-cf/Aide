import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import { setup, start } from './fixture.js'
import { scriptedServer } from './model-fixture.js'

test('缺失时长仍可解析视频轨尺寸，删除原件后不可读取且界面无文件头调试按钮', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    const buffer = readFileSync('experiments/attachments/green.webm')
    const at = buffer.indexOf(Buffer.from('448988', 'hex'))
    expect(at).toBeGreaterThan(0)
    buffer.set([0xec, 0x89], at)
    await page.getByLabel('添加文件').setInputFiles({ name: '未知.webm', mimeType: 'video/webm', buffer })
    const chip = page.getByRole('region', { name: '本条消息的附件' })
    await expect(chip.getByText('未知.webm')).toBeVisible()
    await expect(page.getByRole('button', { name: '查看视频信息' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: '只引用信息' })).toHaveCount(0)
    const api = server.address + '/api/private/attachments'
    const [file] = await (await page.request.get(api)).json()
    expect(await (await page.request.get(`${api}/${file.id}/video-header`)).json()).toEqual({
      type: 'video/webm',
      width: 192,
      height: 108,
      durationMs: null,
    })
    expect(
      (await page.request.post(`${api}/${file.id}/delete`, {
        headers: { origin: server.address },
        data: {},
      })).status(),
    ).toBe(204)
    expect((await page.request.get(`${api}/${file.id}/video-header`)).status()).toBe(404)
  } finally {
    await server.stop()
  }
})

test('视频头按需读取容器元数据，上传视频不自动调用模型且保留草稿', async ({ page }) => {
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
    await draft.fill('核对文件')
    const api = server.address + '/api/private/attachments'
    const requests: string[] = []
    page.on('request', (r) => { if (r.url().startsWith(api + '/')) requests.push(r.url()) })
    const picker = page.getByLabel('添加文件')
    for (const [sample, type, width, height, durationMs] of [
      ['blue.mp4', 'video/mp4', 320, 180, 1250],
      ['green.webm', 'video/webm', 192, 108, 1600],
    ] as const) {
      const buffer = readFileSync(`experiments/attachments/${sample}`)
      const name = `仅本机-${sample}.mp4`
      await picker.setInputFiles({ name, mimeType: 'video/mp4', buffer })
      await expect(page.getByRole('region', { name: '本条消息的附件' }).getByText(name)).toBeVisible()
      const [file] = await (await page.request.get(api)).json()
      const endpoint = `${api}/${file.id}/video-header`
      expect(requests).not.toContain(endpoint)
      expect((await fetch(endpoint)).status).toBe(401)
      expect(await (await page.request.get(endpoint)).json()).toEqual({ type, width, height, durationMs })
      await expect(draft).toHaveValue('核对文件')
      expect(model.requests).toHaveLength(0)
    }
  } finally {
    await server.stop()
    model.close()
  }
})
