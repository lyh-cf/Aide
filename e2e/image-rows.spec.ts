import { expect, test } from '@playwright/test'
import { setup, start } from './fixture.js'
import { scriptedServer } from './model-fixture.js'

function reply(raw: string) {
  const message = JSON.parse(raw).messages.at(-1).content as string
  const [body, question] = message.split('\n\n用户问题：')
  if (!body || !question) return '本条未附图'
  const label = question.match(/[A-Z]{4}/)?.[0]
  const text = JSON.parse(body.slice(body.indexOf('\n') + 1)) as string
  const row = text.split('\n').find((line) => label && line.includes(label))
  const matches = row?.match(/\d{6}/g)
  return matches?.length === 1 ? `对应编号 ${matches[0]}` : '没有找到可确定的对应行'
}

test('同一张多列截图先问中间一行再问另一行，重新附图前不自动重发', async ({ page }) => {
  test.skip(process.platform !== 'darwin', '本机识字需要 macOS Vision')
  const provider = await scriptedServer(() => undefined)
  const server = await start('0', { AIDE_MODEL_BASE: provider.base })
  provider.answerFor = reply
  try {
    await setup(page, server.address)
    await page.getByLabel('模型名称').fill('sample')
    await page.getByLabel('API 密钥').fill('test-only')
    await page.getByText('验证并保存').click()
    await expect(page.getByText('已验证 · sample')).toBeVisible()
    await page.getByRole('button', { name: '助手', exact: true }).click()
    const labels = ['BLUE', 'MOON', 'SAND', 'PARK', 'MINT', 'WIND', 'ROSE', 'GOLD']
    const codes = ['143269', '223251', '356329', '410957', '517498', '681715', '796897', '888951']
    const rows = labels.map((name, i) => ({ name, value: codes[i]! }))
    const image = await page.evaluate((rows) => {
      const canvas = document.createElement('canvas')
      canvas.width = 1418
      canvas.height = 402
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.fillStyle = '#122f27'
      ctx.font = '22px sans-serif'
      ctx.fillText('项目代号', 54, 44)
      ctx.fillText('处理状态', 460, 44)
      ctx.fillText('核对编号', 986, 44)
      rows.forEach(({ name, value }, i) => {
        const y = 84 + i * 40
        ctx.fillText(name, 54, y)
        ctx.fillText(i % 2 ? '已确认' : '待确认', 460, y + 1)
        ctx.fillText(value, 986, y - 1)
      })
      return canvas.toDataURL()
    }, rows)
    await page.getByRole('button', { name: '附件', exact: true }).click()
    await page.getByLabel('选择图片或视频').setInputFiles({
      name: '合成清单.png', mimeType: 'image/png', buffer: Buffer.from(image.split(',')[1]!, 'base64'),
    })
    const chip = page.getByRole('region', { name: '本条消息的图片' })
    const input = page.getByLabel('输入消息')
    await expect(chip).toBeVisible()
    await chip.getByRole('button', { name: '预览文字' }).click()
    await expect(chip).toContainText('PARK', { timeout: 10000 })
    const preview = await chip.locator('.attached-text').innerText()
    const lines = preview.split('\n').map((line) => line.replace(/\s/g, ''))
    expect(lines.slice(1)).toEqual(rows.map(({ name, value }, i) => name + (i % 2 ? '已确认' : '待确认') + value))
    expect(provider.requests).toHaveLength(0)
    await page.setViewportSize({ width: 320, height: 568 })
    const previewBox = chip.locator('.attached-text')
    await previewBox.evaluate((el) => { el.scrollTop = el.scrollHeight })
    for (const item of [previewBox, input]) {
      const visible = await item.evaluate((el) => {
        const box = el.getBoundingClientRect()
        return [box.top + 4, box.bottom - 4].every((y) => el.contains(document.elementFromPoint(box.left + 12, y)))
      })
      expect(visible, `${item} 的上下边缘须可操作`).toBe(true)
    }
    await input.fill('图里 PARK 对应的编号是多少？')
    await input.press('Enter')
    await expect(page.getByText(`对应编号 ${rows[3]!.value}`, { exact: true })).toBeVisible({ timeout: 10000 })
    await page.reload()
    await input.fill('那 GOLD 呢？')
    await page.getByRole('button', { name: /再次附上/ }).click()
    await expect(input).toHaveValue('那 GOLD 呢？')
    await expect(chip.getByLabel('图片发送方式')).toHaveValue('text')
    await input.press('Enter')
    await expect(page.getByText(`对应编号 ${rows[7]!.value}`, { exact: true })).toBeVisible({ timeout: 10000 })
    await input.fill('下一条不带图片')
    await input.press('Enter')
    await expect(page.getByText('本条未附图', { exact: true })).toBeVisible()
    expect(provider.requests).toHaveLength(3)
    for (const raw of provider.requests.slice(0, 2)) {
      const request = JSON.parse(raw)
      expect(request.tools ?? []).toEqual([])
      const message = request.messages.at(-1).content as string
      expect(message).toContain(JSON.stringify(preview))
    }
    const [first, next, last] = await (await page.request.get(server.address + '/api/private/chat')).json()
    expect(first.image.id).toBeTruthy()
    expect(next.image).toEqual(first.image)
    expect(last.image).toBeUndefined()
    expect(provider.requests[2]).not.toContain(rows[0]!.value)
  } finally {
    await server.stop()
    provider.close()
  }
})
