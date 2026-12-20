import { expect, test } from '@playwright/test'
import { createHash } from 'node:crypto'
import { createReadStream, writeFileSync, truncateSync } from 'node:fs'
import { join } from 'node:path'
import { setup, start } from './fixture.js'
import { scriptedServer } from './model-fixture.js'

async function digest(path: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

test('保存文本资料期间切换到附件，资料保存完成后附件面板保持打开', async ({ page }) => {
  const server = await start()
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '助手', exact: true }).click()
    await page.getByRole('button', { name: '资料', exact: true }).click()
    const form = page.getByRole('region', { name: '在对话中快捷上传资料' })
    await form.getByLabel('资料名称').fill('短文')
    await form.getByLabel('用途').fill('样本')
    await form.locator('textarea').fill('合成正文')
    await page.route('**/api/private/materials', async (route) => {
      if (route.request().method() === 'POST') await gate
      await route.continue()
    })
    await form.getByRole('button', { name: '保存资料版本' }).click()
    await page.getByRole('button', { name: '附件', exact: true }).click()
    release()
    await expect(page.getByText(/已保存资料「短文」/)).toBeVisible()
    await expect(page.getByRole('region', { name: '本机附件' })).toBeVisible()
  } finally {
    release()
    await server.stop()
  }
})

test('100 MiB 视频原件可取回，发送前只把文件信息插入草稿', async ({ page }) => {
  const model = await scriptedServer(() => undefined)
  const server = await start('0', { AIDE_MODEL_BASE: model.base })
  try {
    const name = '合成样本-勿外发.mp4'
    const source = join(server.dir, name)
    writeFileSync(source, 'SAMPLE_MEDIA_ONLY')
    truncateSync(source, 100 * 1024 * 1024)
    await setup(page, server.address)
    await page.getByLabel('模型名称').fill('sample')
    await page.getByLabel('API 密钥').fill('test-only')
    await page.getByText('验证并保存').click()
    await expect(page.getByText('已验证 · sample')).toBeVisible()
    await page.getByRole('button', { name: '助手', exact: true }).click()
    const toggle = page.getByRole('button', { name: '附件', exact: true })
    await expect(toggle).toBeVisible()
    await toggle.click()
    const tray = page.getByRole('region', { name: '本机附件' })
    const api = server.address + '/api/private/attachments'
    const headers = { 'content-type': 'video/mp4', 'x-aide-filename': 'sample.mp4' }
    const data = Buffer.from('sample')
    expect((await page.request.post(api, { headers, data })).status()).toBe(403)
    expect((await page.request.post(server.address + '/api/private/materials', {
      headers: { ...headers, origin: server.address }, data,
    })).status()).toBe(403)
    const tooLarge = join(server.dir, '超限.mp4')
    writeFileSync(tooLarge, '')
    truncateSync(tooLarge, 128 * 1024 * 1024 + 1)
    const picker = tray.getByLabel('选择图片或视频')
    await picker.setInputFiles(tooLarge)
    await expect(tray.getByRole('alert')).toContainText('单件最多 128 MiB')
    expect(await (await page.request.get(api)).json()).toEqual([])
    await picker.setInputFiles(source)
    await expect(tray.getByText(name)).toBeVisible({ timeout: 15000 })
    const [file] = await (await page.request.get(api)).json()
    expect(file).toMatchObject({ name, bytes: 104857600, digest: await digest(source) })
    expect((await fetch(`${api}/${file.id}`)).status).toBe(401)
    await expect(tray.getByRole('button', { name: '查看图片信息' })).toHaveCount(0)
    expect((await page.request.get(`${api}/${file.id}/image-header`)).status()).toBe(404)
    await tray.getByRole('button', { name: '查看视频信息' }).click()
    await expect(tray.getByRole('status')).toContainText('未识别出视频轨尺寸')
    expect((await page.request.get(`${api}/${file.id}/video-header`)).status()).toBe(422)
    await page.reload()
    await toggle.click()
    const pending = page.waitForEvent('download')
    await tray.getByRole('link', { name: '下载原件' }).click()
    expect(await digest(await (await pending).path())).toBe(file.digest)
    await tray.getByRole('button', { name: '引用信息' }).click()
    const draft = await page.getByLabel('输入消息').inputValue()
    expect(draft).toContain(file.id)
    expect(draft).toContain('104857600')
    expect(draft).toContain('video/mp4')
    expect(draft).not.toContain(name)
    expect(model.requests).toHaveLength(0)
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByText(model.answer)).toBeVisible()
    const request = model.requests[0]!
    expect(request).toContain(file.id)
    expect(request).not.toContain(name)
    expect(request).not.toContain(server.dir)
    expect(request).not.toContain('SAMPLE_MEDIA_ONLY')
    expect(request.length).toBeLessThan(100000)
    await toggle.click()
    await tray.getByRole('button', { name: '删除原件' }).click()
    await tray.getByRole('button', { name: '确认删除' }).click()
    await expect(tray.getByText(name)).toHaveCount(0)
    expect((await page.request.get(`${api}/${file.id}`)).status()).toBe(404)
    await page.reload()
    await expect(page.getByRole('article').filter({ hasText: file.id })).toHaveCount(1)
    await toggle.click()
    await expect(tray.getByText(name)).toHaveCount(0)
  } finally {
    await server.stop()
    model.close()
  }
})
