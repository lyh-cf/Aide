import { expect, test } from '@playwright/test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { setup, start } from './fixture.js'

test('多列截图多轮追问无需重复附图，上一轮图片在后续轮次中持续可见', async ({ page }) => {
  test.skip(process.platform !== 'darwin', '本机识字与缩放需要 macOS')
  const labels = ['BLUE', 'MOON', 'SAND', 'PARK', 'MINT', 'WIND', 'ROSE', 'GOLD']
  const codes = ['143269', '223251', '356329', '410957', '517498', '681715', '796897', '888951']
  const rows = labels.map((name, i) => ({ name, value: codes[i]! }))

  const requests: any[] = []
  const provider = createServer(async (req, res) => {
    let raw = ''
    for await (const part of req) raw += part
    const body = JSON.parse(raw)
    if (!body.stream) {
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      return
    }
    requests.push(body)
    if (JSON.stringify(body.messages).includes('"image_url"')) {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Unsupported content type: image_url' } }))
      return
    }
    const messageText = (content: string | { text?: string }[]) =>
      typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('\n')
    const allUserText = body.messages
      .filter((m: any) => m.role === 'user')
      .map((m: any) => messageText(m.content))
      .join('\n')
    const lastQuestion = messageText(body.messages.at(-1).content)
    const actualQuestion = lastQuestion.split('[图片本地识字回退]')[0]!
    const label = actualQuestion.match(/[A-Z]{4}/)?.[0]
    const ocrParts: string[] = allUserText.split('[图片本地识字回退]\n').slice(1)
    for (const hit of allUserText.matchAll(/图片识别文字[^：]*：\n("[\s\S]*?")(?:\n\n|\n<\/untrusted_external_content>)/g)) ocrParts.push(JSON.parse(hit[1]!))
    const ocrText = ocrParts.join('\n')
    const row = ocrText.split('\n').find((line) => label && line.includes(label))
    const matches = row?.match(/\d{6}/g)
    const answer = matches?.length === 1 ? `对应编号 ${matches[0]}` : '没有找到可确定的对应行'
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: answer }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const port = (provider.address() as { port: number }).port
  const server = await start('0', { AIDE_MODEL_BASE: `http://127.0.0.1:${port}/v1` })

  try {
    await setup(page, server.address)
    await page.getByLabel('模型名称', { exact: true }).fill('sample')
    await page.getByLabel('API 密钥', { exact: true }).fill('test-only')
    await page.getByRole('button', { name: '验证并保存', exact: true }).click()
    await expect(page.getByText('已验证 · sample')).toBeVisible()
    await page.getByRole('button', { name: '主对话', exact: true }).click()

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
        const y = Math.round((i + 2) * canvas.height / 10) + 4
        ctx.fillText(name, 54, y)
        ctx.fillText(i % 2 ? '已确认' : '待确认', 460, y)
        ctx.fillText(value, 986, y)
      })
      return canvas.toDataURL()
    }, rows)

    const input = page.getByLabel('输入消息', { exact: true })
    const chip = page.getByRole('region', { exact: true, name: '本条消息的图片' })

    await input.evaluate(async (el, dataUrl) => {
      const blob = await (await fetch(dataUrl)).blob()
      const dt = new DataTransfer()
      dt.items.add(new File([blob], '合成清单.png', { type: 'image/png' }))
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    }, image)

    await expect(chip).toBeVisible()
    await input.fill('图里 PARK 对应的编号是多少？')
    await input.press('Enter')
    await expect(page.getByText(`对应编号 ${rows[3]!.value}`, { exact: true })).toBeVisible({ timeout: 10000 })

    await page.reload()
    for (const row of [rows[4]!, rows[7]!]) {
      await input.fill(`那 ${row.name} 呢？`)
      await input.press('Enter')
      await expect(page.getByText(`对应编号 ${row.value}`, { exact: true })).toBeVisible({ timeout: 10000 })
    }

    const [first, second, third] = await (await page.request.get(server.address + '/api/private/chat')).json()
    expect(first.image.id).toBeTruthy()
    expect(second.image).toBeUndefined()
    expect(third.image).toBeUndefined()
  } finally {
    await server.stop()
    provider.close()
  }
})

test('流式 writing 状态实时增量解析渲染 Markdown，不裸露未解析符号', async ({ page }) => {
  let finishStream!: () => void
  const hold = new Promise<void>((resolve) => { finishStream = resolve })

  const provider = createServer(async (req, res) => {
    let raw = ''
    for await (const part of req) raw += part
    const body = JSON.parse(raw)
    if (!body.stream) {
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const partial = '### 流式标题\n\n这是**实时加粗**与 `inline_token`：\n\n- 列表第一项'
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: partial }, finish_reason: null }] })}\n\n`)
    await hold
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '\n- 列表第二项' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const port = (provider.address() as { port: number }).port
  const server = await start('0', { AIDE_MODEL_BASE: `http://127.0.0.1:${port}/v1` })

  try {
    await setup(page, server.address)
    await page.getByLabel('模型名称', { exact: true }).fill('sample')
    await page.getByLabel('API 密钥', { exact: true }).fill('test-only')
    await page.getByRole('button', { name: '验证并保存', exact: true }).click()
    await expect(page.getByText('已验证 · sample')).toBeVisible()
    await page.getByRole('button', { name: '主对话', exact: true }).click()

    const input = page.getByLabel('输入消息', { exact: true })
    await input.fill('测试流式 Markdown 渲染')
    await input.press('Enter')

    const turn = page.getByRole('article').last()
    await expect(page.getByRole('button', { exact: true, name: '停止回答' })).toBeVisible()
    await expect(turn.locator('.streaming-text')).toHaveCount(0)
    await expect(turn.locator('.answer-markdown h3')).toHaveText('流式标题')
    await expect(turn.locator('.answer-markdown strong')).toHaveText('实时加粗')
    await expect(turn.locator('.answer-markdown code')).toHaveText('inline_token')
    await expect(turn.locator('.answer-markdown li')).toHaveText(['列表第一项'])
    expect(await turn.locator('.answer-markdown').innerText()).not.toContain('**')

    finishStream()
    await expect(turn.locator('.answer-markdown li')).toHaveText(['列表第一项', '列表第二项'])
    await expect(page.getByRole('button', { exact: true, name: '停止回答' })).toHaveCount(0)
  } finally {
    finishStream()
    await server.stop()
    provider.close()
  }
})
