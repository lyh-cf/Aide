import { expect, test } from '@playwright/test'
import { createHash } from 'node:crypto'
import { createReadStream, readFileSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setup, start } from './fixture.js'
import { scriptedServer } from './model-fixture.js'

async function digest(path: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

test('统一添加入口与拖拽流式导入文档和真实视频，向模型发送磁盘指针并通过 file_read 与 inspect_media 作答', async ({ page }) => {
  const model = await scriptedServer((results, raw): { name: string; args: Record<string, string | number> } | undefined => {
    const parsed = JSON.parse(raw) as { messages: { role: string; content: unknown }[] }
    const lastUser = [...parsed.messages].reverse().find((m) => m.role === 'user' && typeof m.content === 'string')
    const userText = String(lastUser?.content ?? '')
    if (results.length === 0) {
      const idMatch = /attachment_id=([0-9a-f-]{36})/i.exec(userText)
      if (!idMatch) return undefined
      if (userText.includes('mime=video/mp4')) {
        return { name: 'inspect_media', args: { attachment_id: idMatch[1]! } }
      }
      return { name: 'file_read', args: { attachment_id: idMatch[1]!, offset: 0, limit: 4000 } }
    }
    return undefined
  })
  model.answerFor = (raw) => {
    const parsed = JSON.parse(raw) as { messages: { role: string; content: unknown }[] }
    const toolText = parsed.messages
      .filter((m) => m.role === 'tool')
      .map((m) => String(m.content ?? ''))
      .join('\n')
    const hasContactSheet = parsed.messages.some(
      (m) =>
        m.role === 'user' &&
        Array.isArray(m.content) &&
        m.content.some((part: { type?: string }) => part?.type === 'image_url'),
    )
    if (toolText.includes('CORAL_WINDOW_77')) return '发布窗口在周四凌晨（CORAL_WINDOW_77）。'
    if (toolText.includes('MANGO_V2_991')) return '已读纪要：代号 MANGO_V2_991，采用双活网关。'
    if (toolText.includes('320×180') && hasContactSheet) {
      return '已拆解视频关键帧拼图：分辨率 320×180，时长 1.25 秒。'
    }
    return '未读到附件内容'
  }
  const server = await start('0', { AIDE_MODEL_BASE: model.base })
  try {
    await setup(page, server.address)
    await page.getByLabel('模型名称', { exact: true }).fill('sample')
    await page.getByLabel('API 密钥', { exact: true }).fill('test-only')
    await page.getByRole('button', { name: '验证并保存', exact: true }).click()
    await expect(page.getByText('已验证 · sample')).toBeVisible()
    await page.getByRole('button', { name: '主对话', exact: true }).click()

    await expect(page.getByRole('button', { name: '资料', exact: true })).toHaveCount(0)
    await expect(page.getByRole('button', { name: '附件', exact: true })).toHaveCount(0)

    await page.getByLabel('添加文件', { exact: true }).setInputFiles({
      name: '项目纪要.md',
      mimeType: 'text/markdown',
      buffer: Buffer.from('# 网关方案\n内部代号 MANGO_V2_991，采用双活网关。'),
    })
    const docChip = page.getByRole('region', { exact: true, name: '本条消息的文档' })
    await expect(docChip).toContainText('项目纪要.md')
    await expect(docChip).toContainText('Markdown')

    const input = page.getByLabel('输入消息', { exact: true })
    await input.press('Enter')
    await expect(page.getByText('已读纪要：代号 MANGO_V2_991，采用双活网关。')).toBeVisible()

    expect(model.requests[0]).toContain('[已附上文件: 项目纪要.md | attachment_id=')
    expect(model.requests[0]).toContain('沙盒只读路径=/inputs/项目纪要.md]')
    expect(model.requests[0]).not.toContain('MANGO_V2_991')

    const firstTurn = page.getByRole('article').first()
    await expect(firstTurn.locator('.question')).toContainText('文档 · 项目纪要.md')
    await expect(firstTurn.locator('.question')).not.toContainText('attachment_id=')

    await page.locator('.chat-workspace').evaluate((el) => {
      const dt = new DataTransfer()
      dt.items.add(new File(['region,window\nhz,CORAL_WINDOW_77\n'], '发布窗口.csv', { type: 'text/csv' }))
      el.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }))
    })
    await expect(docChip).toContainText('发布窗口.csv')
    await input.fill('发布窗口在什么时候？')
    await input.press('Enter')
    await expect(page.getByText('发布窗口在周四凌晨（CORAL_WINDOW_77）。')).toBeVisible()

    const videoBuffer = readFileSync('experiments/attachments/blue.mp4')
    await page.getByLabel('添加文件', { exact: true }).setInputFiles({
      name: '现场片段.mp4',
      mimeType: 'video/mp4',
      buffer: videoBuffer,
    })
    const mediaChip = page.getByRole('region', { exact: true, name: '本条消息的附件' })
    await expect(mediaChip).toContainText('现场片段.mp4')
    await input.fill('这段视频的画面尺寸和时长是多少？')
    await input.press('Enter')
    await expect(page.getByText('已拆解视频关键帧拼图：分辨率 320×180，时长 1.25 秒。')).toBeVisible({ timeout: 15000 })
    const latestTurn = page.getByRole('article').last()
    await expect(latestTurn.locator('.question')).toContainText('视频 · 现场片段.mp4')
  } finally {
    await server.stop()
    model.close()
  }
})

test('100 MiB 视频原件可取回，拦截 >256 MiB 超限文件，发送时只向模型传递磁盘指针且不内联原始字节', async ({ page }) => {
  const model = await scriptedServer(() => undefined)
  const server = await start('0', { AIDE_MODEL_BASE: model.base })
  try {
    const name = '合成样本-勿外发.mp4'
    const source = join(server.dir, name)
    writeFileSync(source, 'SAMPLE_MEDIA_ONLY')
    truncateSync(source, 100 * 1024 * 1024)
    await setup(page, server.address)
    await page.getByLabel('模型名称', { exact: true }).fill('sample')
    await page.getByLabel('API 密钥', { exact: true }).fill('test-only')
    await page.getByRole('button', { name: '验证并保存', exact: true }).click()
    await expect(page.getByText('已验证 · sample')).toBeVisible()
    await page.getByRole('button', { name: '主对话', exact: true }).click()

    const api = server.address + '/api/private/attachments'
    const headers = { 'content-type': 'video/mp4', 'x-aide-filename': 'sample.mp4' }
    const data = Buffer.from('sample')
    expect((await page.request.post(api, { headers, data })).status()).toBe(403)
    expect(
      (
        await page.request.post(server.address + '/api/private/attachments/note', {
          headers: { ...headers, origin: server.address },
          data,
        })
      ).status(),
    ).toBe(403)

    const tooLarge = join(server.dir, '超限.mp4')
    writeFileSync(tooLarge, '')
    truncateSync(tooLarge, 256 * 1024 * 1024 + 1)
    const picker = page.getByLabel('添加文件', { exact: true })
    await picker.setInputFiles(tooLarge)
    await expect(page.getByRole('alert')).toContainText('单件最多 256 MiB')
    expect(await (await page.request.get(api)).json()).toEqual([])

    await picker.setInputFiles(source)
    const chip = page.getByRole('region', { exact: true, name: '本条消息的附件' })
    await expect(chip.getByText(name)).toBeVisible({ timeout: 15000 })
    const [file] = await (await page.request.get(api)).json()
    expect(file).toMatchObject({ name, bytes: 104857600, digest: await digest(source) })
    expect((await fetch(`${api}/${file.id}`)).status).toBe(401)
    expect((await page.request.get(`${api}/${file.id}/image-header`)).status()).toBe(404)
    expect((await page.request.get(`${api}/${file.id}/video-header`)).status()).toBe(422)

    const pending = page.waitForEvent('download')
    await chip.getByRole('link', { exact: true, name: '下载原件' }).click()
    expect(await digest(await (await pending).path())).toBe(file.digest)

    await page.getByLabel('输入消息', { exact: true }).fill('记录这段大视频')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByText(model.answer)).toBeVisible()
    const request = model.requests[0]!
    expect(request).toContain(`[已附上文件: ${name} | attachment_id=${file.id}`)
    expect(request).not.toContain(server.dir)
    expect(request).not.toContain('SAMPLE_MEDIA_ONLY')
    expect(request.length).toBeLessThan(100000)

    expect(
      (
        await page.request.post(`${api}/${file.id}/delete`, {
          headers: { origin: server.address },
          data: {},
        })
      ).status(),
    ).toBe(204)
    expect((await page.request.get(`${api}/${file.id}`)).status()).toBe(404)

    await page.getByRole('button', { name: '设置', exact: true }).click()
    await expect(page.getByRole('region', { exact: true, name: '容器沙盒状态' })).toBeVisible()
  } finally {
    await server.stop()
    model.close()
  }
})
