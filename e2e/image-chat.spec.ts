import { expect, test, type Page } from '@playwright/test'
import { setup, start } from './fixture.js'
import { scriptedServer } from './model-fixture.js'

async function screenshot(page: Page, value: string, width = 1418, height = 402) {
  const url = await page.evaluate(({ value, width, height }) => {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, width, height)
    ctx.fillStyle = '#192f29'
    ctx.font = 'bold 54px sans-serif'
    ctx.fillText(value, 54, 140)
    return canvas.toDataURL('image/png')
  }, { value, width, height })
  return { name: '仅在本机的截图.png', mimeType: 'image/png', buffer: Buffer.from(url.split(',')[1]!, 'base64') }
}

async function boot(page: Page) {
  const model = await scriptedServer(() => undefined)
  const server = await start('0', { AIDE_MODEL_BASE: model.base })
  model.answerFor = (raw) => {
    const message = JSON.parse(raw).messages.at(-1)
    const code = String(message.content).match(/\d{6}/)?.[0]
    return code ? `图中编号为 ${code}` : '没有收到可核对的图片文字'
  }
  await setup(page, server.address)
  await page.getByLabel('模型名称').fill('sample')
  await page.getByLabel('API 密钥').fill('test-only')
  await page.getByText('验证并保存').click()
  await expect(page.getByText('已验证 · sample')).toBeVisible()
  await page.getByRole('button', { name: '助手', exact: true }).click()
  const toggle = page.getByRole('button', { name: '附件', exact: true })
  const tray = page.getByRole('region', { name: '本机附件' })
  async function select(file: Awaited<ReturnType<typeof screenshot>>) {
    if (!(await tray.isVisible())) await toggle.click()
    await tray.getByLabel('选择图片或视频').setInputFiles(file)
    await expect(page.getByRole('region', { name: '本条消息的图片' }).getByText(file.name, { exact: true })).toBeVisible()
  }
  async function ask(text: string) {
    await page.getByLabel('输入消息').fill(text)
    await page.getByRole('button', { name: '发送', exact: true }).click()
  }
  return { server, model, toggle, tray, select, ask, close: async () => { await server.stop(); model.close() } }
}

test('预览不调用模型，移除后发送纯文字，刷新后可再次选用已有截图', async ({ page }) => {
  test.skip(process.platform !== 'darwin', '本机中文识字需要 macOS Vision')
  const app = await boot(page)
  try {
    const file = await screenshot(page, '核对编号  873462')
    await app.select(file)
    const chip = page.getByRole('region', { name: '本条消息的图片' })
    await chip.getByRole('button', { name: '预览文字' }).click()
    await expect(chip).toContainText('873462')
    expect(app.model.requests).toHaveLength(0)
    await chip.getByRole('button', { name: '从消息移除图片' }).click()
    await app.ask('只发提问')
    await expect(page.getByText('没有收到可核对的图片文字')).toBeVisible()
    expect(app.model.requests[0]).not.toContain('873462')
    await page.reload()
    await app.toggle.click()
    await app.tray.getByRole('button', { name: '附到消息' }).click()
    await app.ask('请研究源码里的这条提示')
    await expect(page.getByText('图中编号为 873462')).toBeVisible()
    expect(app.model.requests).toHaveLength(2)
    expect(await (await page.request.get(app.server.address + '/api/private/delegations')).json()).toEqual([])
  } finally {
    await app.close()
  }
})

test('预览文字时立刻发送，不与本轮识字抢占同一个处理名额', async ({ page }) => {
  test.skip(process.platform !== 'darwin', '本机中文识字需要 macOS Vision')
  const app = await boot(page)
  try {
    const file = await screenshot(page, '会议编号  512768')
    await app.select(file)
    await page.getByLabel('输入消息').fill('图里是什么？')
    const preview = page.waitForRequest('**/attachments/*/text')
    await page.getByRole('button', { name: '预览文字' }).click()
    await preview
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByText('图中编号为 512768', { exact: true })).toBeVisible()
    expect(app.model.requests).toHaveLength(1)
  } finally {
    await app.close()
  }
})

test('删除旧图响应迟到，期间新上传的图片不会被撤下', async ({ page }) => {
  const app = await boot(page)
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  try {
    await app.select(await screenshot(page, '第一张  123456'))
    await app.toggle.click()
    await page.route('**/attachments/*/delete', async (route) => {
      const response = await route.fetch()
      await gate
      await route.fulfill({ response })
    })
    const deleting = page.waitForRequest('**/attachments/*/delete')
    await app.tray.getByRole('button', { name: '删除原件' }).click()
    await app.tray.getByRole('button', { name: '确认删除' }).click()
    await deleting
    const next = { ...await screenshot(page, '第二张  385192'), name: '新图.png' }
    await app.select(next)
    const response = page.waitForResponse('**/attachments/*/delete')
    release()
    await response
    await app.toggle.click()
    await expect(app.tray.getByText('新图.png')).toBeVisible()
    await app.toggle.click()
    await expect(page.getByRole('region', { name: '本条消息的图片' })).toContainText('新图.png')
  } finally {
    release()
    await app.close()
  }
})

test('上传截图直接提问，答案必须来自随机像素文字', async ({ page }) => {
  test.skip(process.platform !== 'darwin', '本机中文识字需要 macOS Vision')
  const app = await boot(page)
  try {
    const value = String(Math.floor(100000 + Math.random() * 900000))
    const file = await screenshot(page, `会议编号  ${value}`)
    await app.select(file)
    expect(app.model.requests).toHaveLength(0)
    const question = '我上传了这个附件，你看不到吗？图里写的编号是多少？'
    await app.ask(question)
    await expect(page.getByText(`图中编号为 ${value}`, { exact: true })).toBeVisible({ timeout: 10000 })
    const input = JSON.parse(app.model.requests[0]!)
    const message = input.messages.at(-1)
    expect(message.content).toContain(question)
    expect(message.content).toContain('会议编号')
    expect(message.content).toContain(value)
    expect(input.tools ?? []).toEqual([])
    for (const hidden of [file.name, app.server.dir, 'data:image/', file.buffer.toString('base64')])
      expect(app.model.requests[0]!.includes(hidden)).toBe(false)
    const [turn] = await (await page.request.get(app.server.address + '/api/private/chat')).json()
    expect(turn.question).toBe(question)
    expect(turn.image.mode).toBe('text')
    await app.ask('下一条不附图')
    await expect.poll(() => app.model.requests.length).toBe(2)
    expect(app.model.requests[1]).not.toContain('会议编号')
  } finally {
    await app.close()
  }
})
