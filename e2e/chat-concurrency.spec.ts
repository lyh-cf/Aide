import { test, expect, type Page } from '@playwright/test'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { start, setup } from './fixture.js'

type Message = { role: string; content: unknown }

function chunk(delta: object, finish: string | null) {
  return 'data: ' + JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'test', choices: [{ index: 0, delta, finish_reason: finish }] }) + '\n\n'
}

/** 可控模型：后台委托执行会一直挂起直到放行；“长问题”先输出一段再挂起，用来测试停止。 */
async function controlledModel() {
  let releaseTask!: () => void
  const taskGate = new Promise<void>((resolve) => (releaseTask = resolve))
  const aborted: string[] = []
  const requests: Message[][] = []
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    let raw = ''
    for await (const part of req) raw += part
    const input = JSON.parse(raw)
    if (!input.stream) {
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      return
    }
    const messages: Message[] = input.messages
    requests.push(messages)
    const question = String([...messages].reverse().find((m) => m.role === 'user')?.content ?? '')
    const results = messages.filter((m) => m.role === 'tool').map((m) => String(m.content))
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (question.includes('现在执行委托')) {
      await taskGate
      res.end(chunk({ role: 'assistant', content: '后台整理完成。' }, 'stop') + 'data: [DONE]\n\n')
      return
    }
    if (question.includes('睡前') && !results.length) {
      res.end(
        chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'c0', type: 'function', function: { name: 'create_delegation', arguments: JSON.stringify({ title: '夜间整理', instruction: '整理三条要点', schedule: 'now' }) } }] }, 'tool_calls') +
          'data: [DONE]\n\n',
      )
      return
    }
    if (question.includes('长问题')) {
      res.write(chunk({ role: 'assistant', content: '第一段已经写出。' }, null))
      res.on('close', () => aborted.push(question))
      return
    }
    res.end(chunk({ role: 'assistant', content: results[0] ?? '在的，随时可以聊。' }, 'stop') + 'data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error()
  return {
    base: `http://127.0.0.1:${address.port}/v1`,
    releaseTask,
    aborted,
    requests,
    close: () => (server.closeAllConnections(), server.close()),
  }
}

async function boot(page: Page) {
  const model = await controlledModel()
  const server = await start('0', { AIDE_MODEL_BASE: model.base })
  await setup(page, server.address)
  await page.getByLabel('模型名称', { exact: true }).fill('sample')
  await page.getByLabel('API 密钥', { exact: true }).fill('test-secret')
  await page.getByRole('button', { name: '验证并保存', exact: true }).click()
  await expect(page.getByText('已验证 · sample')).toBeVisible()
  // 默认免打扰为 22:00 至 07:00，关掉它，让通知立即可见，结果不随运行时刻变化
  const off = await page.request.put(server.address + '/api/private/notifications/preferences', {
    headers: { origin: server.address },
    data: { timezone: 'Asia/Shanghai', dndStart: '00:00', dndEnd: '00:00', digestMinutes: 0 },
  })
  expect(off.status()).toBe(204)
  await page.getByRole('button', { name: '主对话', exact: true }).click()
  return { model, server }
}

async function send(page: Page, text: string) {
  await page.getByLabel('输入消息', { exact: true }).fill(text)
  await page.getByRole('button', { name: '发送', exact: true }).click()
}

test('后台委托执行期间主对话仍可用：可以继续发消息并得到回答，后台结果之后照常出现', async ({ page }) => {
  const app = await boot(page)
  try {
    await send(page, '睡前把今天的要点交给你整理')
    await expect(page.getByRole('button', { exact: true, name: '1 项委托后台执行中' })).toBeVisible({ timeout: 10000 })
    await expect(page.getByRole('heading', { exact: true, name: '夜间整理' })).toBeVisible()
    await expect(page.getByText(/已建立并开始在后台执行：夜间整理/)).toBeVisible()
    await send(page, '在吗')
    await expect(page.getByText('在的，随时可以聊。')).toBeVisible()
    const delivery = page.getByRole('article').filter({ hasText: '委托「夜间整理」 · 后台执行' })
    await expect(delivery).toHaveCount(0)
    app.model.releaseTask()
    await expect(delivery.getByText('后台整理完成。')).toBeVisible({ timeout: 10000 })
  } finally {
    app.model.releaseTask()
    await app.server.stop()
    app.model.close()
  }
})

test('通知抽屉打开期间新到的通知保留未读状态，点击全部标为已读后关闭与刷新不再显示未读', async ({ page }) => {
  const app = await boot(page)
  try {
    await send(page, '睡前把今天的要点交给你整理')
    await expect(page.getByRole('button', { exact: true, name: '1 项委托后台执行中' })).toBeVisible({ timeout: 10000 })
    await expect(page.getByRole('heading', { exact: true, name: '夜间整理' })).toBeVisible()
    await page.getByText('站内通知', { exact: true }).click()
    await expect(page.getByText('暂无站内通知。', { exact: false })).toBeVisible()
    app.model.releaseTask()
    const notice = page.getByRole('region', { exact: true, name: '站内通知项' }).filter({ hasText: '夜间整理 已完成' })
    await expect(notice).toBeVisible({ timeout: 10000 })
    await expect(notice.getByText('新', { exact: true })).toBeVisible()
    await expect
      .poll(async () => ((await (await page.request.get(app.server.address + '/api/private/notifications')).json()) as { unread: number }).unread)
      .toBe(1)
    await page.getByRole('button', { exact: true, name: '全部标为已读' }).click()
    await expect
      .poll(async () => ((await (await page.request.get(app.server.address + '/api/private/notifications')).json()) as { unread: number }).unread)
      .toBe(0)
    await page.getByRole('button', { exact: true, name: '收起' }).click()
    await expect(page.locator('.notif-badge')).toBeHidden()
    await page.reload()
    await expect(page.getByText('站内通知', { exact: true })).toBeVisible()
    await page.waitForTimeout(1000)
    await expect(page.locator('.notif-badge')).toBeHidden()
  } finally {
    app.model.releaseTask()
    await app.server.stop()
    app.model.close()
  }
})

test('回答过程中可以停止：保留已写出的部分并标为未完成，模型请求被中止，输入框恢复可用', async ({ page }) => {
  const app = await boot(page)
  try {
    await send(page, '这是一个长问题')
    await expect(page.getByText('第一段已经写出。')).toBeVisible()
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled()
    await page.getByRole('button', { exact: true, name: '停止回答' }).click()
    await expect(page.getByText('已停止，以下为停止前写出的部分')).toBeVisible()
    await expect(page.getByText('第一段已经写出。')).toBeVisible()
    await expect.poll(() => app.model.aborted.length).toBe(1)
    const turns = await (await page.request.get(app.server.address + '/api/private/chat')).json()
    expect(turns.at(-1)).toMatchObject({ state: 'interrupted', answer: '', draft: null, partial: '第一段已经写出。' })
    await expect(page.getByRole('button', { name: '复制回答' })).toHaveCount(0)
    await page.reload()
    await expect(page.getByText('第一段已经写出。')).toBeVisible()
    await send(page, '在吗')
    await expect(page.getByText('在的，随时可以聊。')).toBeVisible()
    expect(app.model.requests.at(-1)).toContainEqual({
      role: 'assistant',
      content: '第一段已经写出。\n（这次回答被用户停止，以上是停止前写出的部分）',
    })
  } finally {
    app.model.releaseTask()
    await app.server.stop()
    app.model.close()
  }
})
