import { expect, test, type Page } from '@playwright/test'
import { createServer } from 'node:http'
import { once } from 'node:events'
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
  return { name: '仅在本机的截图.png', mimeType: 'image/png', dataUrl: url, buffer: Buffer.from(url.split(',')[1]!, 'base64') }
}

async function boot(page: Page) {
  const model = await scriptedServer(() => undefined)
  const server = await start('0', { AIDE_MODEL_BASE: model.base })
  model.answerFor = (raw) => {
    const last = JSON.parse(raw).messages.at(-1)
    if (Array.isArray(last.content) && last.content.some((part: any) => part.type === 'image_url')) {
      return '已直接读取原图画面'
    }
    return '收到纯文字消息'
  }
  await setup(page, server.address)
  await page.getByLabel('模型名称', { exact: true }).fill('sample')
  await page.getByLabel('API 密钥', { exact: true }).fill('test-only')
  await page.getByRole('button', { name: '验证并保存', exact: true }).click()
  await expect(page.getByText('已验证 · sample')).toBeVisible()
  await page.getByRole('button', { name: '主对话', exact: true }).click()
  const picker = page.getByLabel('添加文件', { exact: true })
  async function select(file: Awaited<ReturnType<typeof screenshot>>) {
    await picker.setInputFiles(file)
    await expect(page.getByRole('region', { exact: true, name: '本条消息的图片' }).getByText(file.name, { exact: true })).toBeVisible()
  }
  async function ask(text: string) {
    await page.getByLabel('输入消息', { exact: true }).fill(text)
    await page.getByRole('button', { name: '发送', exact: true }).click()
  }
  return { server, model, picker, select, ask, close: async () => { await server.stop(); model.close() } }
}

test('粘贴与拖拽上传不打开抽屉不劫持发送按钮，回车一步直发视觉，气泡内联渲染缩略图', async ({ page }) => {
  const app = await boot(page)
  try {
    const file = await screenshot(page, '核对编号  873462')
    const input = page.getByLabel('输入消息', { exact: true })
    const chip = page.getByRole('region', { exact: true, name: '本条消息的图片' })

    await input.fill('粘贴图片直接回车发送')
    await input.evaluate(async (el, { dataUrl, name }) => {
      const blob = await (await fetch(dataUrl)).blob()
      const dt = new DataTransfer()
      dt.items.add(new File([blob], name, { type: blob.type }))
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    }, { dataUrl: file.dataUrl, name: file.name })

    await expect(chip.getByText(file.name, { exact: true })).toBeVisible()
    await expect(page.getByRole('region', { exact: true, name: '本机附件' })).toHaveCount(0)
    await expect(page.getByRole('button', { exact: true, name: '查看附图' })).toHaveCount(0)
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled()
    await expect(chip.getByRole('button', { exact: true, name: '预览文字' })).toHaveCount(0)
    await expect(chip.getByLabel('图片发送方式', { exact: true })).toHaveCount(0)

    await chip.getByRole('button', { exact: true, name: '从消息移除图片' }).click()
    await expect(chip).toHaveCount(0)
    await app.ask('只发提问')
    await expect(page.getByText('收到纯文字消息')).toBeVisible()

    await page.locator('.chat-workspace').evaluate(async (el, { dataUrl, name }) => {
      const blob = await (await fetch(dataUrl)).blob()
      const dt = new DataTransfer()
      dt.items.add(new File([blob], name, { type: blob.type }))
      el.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }))
    }, { dataUrl: file.dataUrl, name: '拖拽截图.png' })

    await expect(chip.getByText('拖拽截图.png', { exact: true })).toBeVisible()
    await expect(page.getByRole('region', { exact: true, name: '本机附件' })).toHaveCount(0)
    await input.fill('请描述拖拽进来的截图')
    await input.press('Enter')
    await expect(page.getByText('已直接读取原图画面')).toBeVisible()

    const latestArticle = page.getByRole('article').last()
    await expect(latestArticle.getByRole('button', { name: '再次附上', exact: true })).toHaveCount(0)
    const inlineThumb = latestArticle.locator('.question img.turn-image-thumb')
    await expect(inlineThumb).toBeVisible()
    await expect.poll(() => inlineThumb.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0)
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
    const api = app.server.address + '/api/private/attachments'
    const [first] = await (await page.request.get(api)).json()
    await page.route('**/attachments/*/delete', async (route) => {
      const response = await route.fetch()
      await gate
      await route.fulfill({ response })
    })
    const deleting = page.waitForRequest('**/attachments/*/delete')
    const deleteJob = page.evaluate((id) =>
      fetch(`/api/private/attachments/${id}/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }),
    first.id as string)
    await deleting
    const next = { ...await screenshot(page, '第二张  385192'), name: '新图.png' }
    await app.select(next)
    const response = page.waitForResponse('**/attachments/*/delete')
    release()
    await response
    await deleteJob
    await expect(page.getByRole('region', { exact: true, name: '本条消息的图片' })).toContainText('新图.png')
    const items = await (await page.request.get(api)).json()
    expect(items.map((item: { name: string }) => item.name)).toEqual(['新图.png'])
  } finally {
    release()
    await app.close()
  }
})

test('附图轮次完整保留工具与个人记忆，无视觉模型返回 400 时自动回退本机识字完成回答', async ({ page }) => {
  test.skip(process.platform !== 'darwin', '本机中文识字回退需要 macOS Vision')
  const requests: any[] = []
  let rejectVision = false
  const mockServer = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const input = JSON.parse(raw)
    if (!input.stream) {
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      return
    }
    requests.push(input)
    const hasImageUrl = JSON.stringify(input.messages).includes('"image_url"')
    if (rejectVision && hasImageUrl) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Invalid value: image_url is not supported by this text model' } }))
      return
    }
    const toolResults = input.messages.filter((m: any) => m.role === 'tool')
    const lastUser = [...input.messages].reverse().find((m: any) => m.role === 'user')
    const userText = typeof lastUser.content === 'string'
      ? lastUser.content
      : lastUser.content.map((c: any) => c.text ?? '').join('')
    if (toolResults.length === 0 && userText.includes('记住我在测试多模态')) {
      const delta = {
        role: 'assistant',
        tool_calls: [{
          index: 0,
          id: 'call_mem_1',
          type: 'function',
          function: {
            name: 'remember',
            arguments: JSON.stringify({ text: '用户在测试多模态', quote: '记住我在测试多模态', scope: 'global' }),
          },
        }],
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`)
      return
    }
    // Memory ids in the context prefix can also contain six consecutive digits.
    const code = userText.match(/会议编号\s*(\d{6})/)?.[1]
    const reply = code ? `回退识字编号 ${code}` : '视觉与工具联合完成'
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
  })
  mockServer.listen(0, '127.0.0.1')
  await once(mockServer, 'listening')
  const port = (mockServer.address() as { port: number }).port
  const server = await start('0', { AIDE_MODEL_BASE: `http://127.0.0.1:${port}/v1` })

  try {
    await setup(page, server.address)
    await page.getByLabel('模型名称', { exact: true }).fill('vision-capable')
    await page.getByLabel('API 密钥', { exact: true }).fill('test-only')
    await page.getByRole('button', { name: '验证并保存', exact: true }).click()
    await expect(page.getByText('已验证 · vision-capable')).toBeVisible()

    await page.request.post(server.address + '/api/private/memories/consider', {
      headers: { origin: server.address },
      data: { text: '用户所在城市：杭州', quote: '我在杭州', source: 'user', scope: 'global' },
    })

    await page.getByRole('button', { name: '主对话', exact: true }).click()
    const value = String(Math.floor(100000 + Math.random() * 900000))
    const file = await screenshot(page, `会议编号  ${value}`)
    const input = page.getByLabel('输入消息', { exact: true })

    await input.evaluate(async (el, { dataUrl, name }) => {
      const blob = await (await fetch(dataUrl)).blob()
      const dt = new DataTransfer()
      dt.items.add(new File([blob], name, { type: blob.type }))
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    }, { dataUrl: file.dataUrl, name: file.name })
    await expect(page.getByRole('region', { exact: true, name: '本条消息的图片' })).toBeVisible()

    await input.fill('看看杭州这张截图，记住我在测试多模态')
    await input.press('Enter')
    await expect(page.getByText('视觉与工具联合完成', { exact: true })).toBeVisible({ timeout: 10000 })

    expect((requests[0].tools ?? []).map((t: any) => t.function.name)).toContain('remember')
    expect(requests[0].messages[0].content).toContain('用户所在城市：杭州')

    rejectVision = true
    await page.request.post(server.address + '/api/private/model', {
      headers: { origin: server.address },
      data: { model: 'pure-text-model', key: 'test-only' },
    })

    await input.evaluate(async (el, { dataUrl, name }) => {
      const blob = await (await fetch(dataUrl)).blob()
      const dt = new DataTransfer()
      dt.items.add(new File([blob], name, { type: blob.type }))
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    }, { dataUrl: file.dataUrl, name: '识字回退.png' })
    await expect(page.getByRole('region', { exact: true, name: '本条消息的图片' })).toBeVisible()
    await input.fill('图里的会议编号是多少？')
    await input.press('Enter')
    await expect(page.getByText(`回退识字编号 ${value}`, { exact: true })).toBeVisible({ timeout: 12000 })
    const lastReq = requests.at(-1)!
    expect((lastReq.tools ?? []).length).toBeGreaterThan(0)
  } finally {
    await server.stop()
    mockServer.close()
  }
})
