import { test, expect } from '@playwright/test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { start, setup } from './fixture.js'

type Message = { role: string; content: unknown }

async function timerModel() {
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const part of req) raw += part
    const input = JSON.parse(raw)
    if (!input.stream) {
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      return
    }
    const messages: Message[] = input.messages
    const question = String([...messages].reverse().find((m) => m.role === 'user')?.content ?? '')
    const results = messages.filter((m) => m.role === 'tool').map((m) => String(m.content))
    let calls: { id: string; name: string; args: object }[] | null = null
    let answer = '已记下两个提醒。'
    if (question.includes('两项提醒') && !results.length) {
      calls = [
        {
          id: 'call_t1',
          name: 'set_followup_timer',
          args: { title: '核对退票进度', prompt: '请查看退票是否到账', mode: 'remind', delay_minutes: 30 },
        },
        {
          id: 'call_t2',
          name: 'set_followup_timer',
          args: { title: '跟进评审结论', prompt: '确认架构评审是否补充完意见', mode: 'check', delay_minutes: 60 },
        },
      ]
    }
    const delta = calls
      ? {
          role: 'assistant',
          tool_calls: calls.map((c, index) => ({
            index,
            id: c.id,
            type: 'function',
            function: { name: c.name, arguments: JSON.stringify(c.args) },
          })),
        }
      : { role: 'assistant', content: answer }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      'data: ' +
        JSON.stringify({
          id: 'x',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'test',
          choices: [{ index: 0, delta, finish_reason: calls ? 'tool_calls' : 'stop' }],
        }) +
        '\n\ndata: [DONE]\n\n',
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error()
  return { origin: 'http://127.0.0.1:' + addr.port, close: () => (server.closeAllConnections(), server.close()) }
}

test('同一轮可建立多项轻量跟进提醒且不生成重型委托，可在委托与产物页查看并一键取消', async ({ page }) => {
  const model = await timerModel()
  const server = await start('0', { AIDE_MODEL_BASE: model.origin + '/v1' })
  try {
    await setup(page, server.address)
    await page.getByLabel('模型名称', { exact: true }).fill('sample')
    await page.getByLabel('API 密钥', { exact: true }).fill('test-secret')
    await page.getByRole('button', { name: '验证并保存', exact: true }).click()
    await expect(page.getByText('已验证 · sample')).toBeVisible()
    await page.getByRole('button', { name: '主对话', exact: true }).click()

    await page.getByLabel('输入消息', { exact: true }).fill('帮我安排两项提醒：30分钟后核对退票，60分钟后跟进评审')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByRole('article').filter({ hasText: '已记下两个提醒。' })).toBeVisible()

    const delegations = (await (await page.request.get(server.address + '/api/private/delegations')).json()) as unknown[]
    expect(delegations).toEqual([])

    await page.getByRole('button', { name: '委托与产物', exact: true }).click()
    const section = page.getByRole('region', { exact: true, name: '提醒与跟进' })
    await expect(section).toBeVisible()
    const card1 = section.locator('article.agreement').filter({ hasText: '核对退票进度' })
    const card2 = section.locator('article.agreement').filter({ hasText: '跟进评审结论' })
    await expect(card1.getByText('等待中', { exact: true })).toBeVisible()
    await expect(card2.getByText('等待中', { exact: true })).toBeVisible()

    await card1.getByRole('button', { exact: true, name: '取消跟进' }).click()
    await expect(card1.getByText('已取消', { exact: true })).toBeVisible()
    await expect(card1.getByRole('button', { exact: true, name: '取消跟进' })).toHaveCount(0)
    await expect(card2.getByText('等待中', { exact: true })).toBeVisible()

    await page.reload()
    const afterReload = page.getByRole('region', { exact: true, name: '提醒与跟进' })
    await expect(afterReload.locator('article.agreement').filter({ hasText: '核对退票进度' }).getByText('已取消', { exact: true })).toBeVisible()
    await expect(afterReload.locator('article.agreement').filter({ hasText: '跟进评审结论' }).getByText('等待中', { exact: true })).toBeVisible()
  } finally {
    await server.stop()
    model.close()
  }
})
