import { test, expect, type Page } from '@playwright/test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { start, setup } from './fixture.js'

type Message = { role: string; content: unknown }

/** 可控模型：对话里建立每天的简报或立即执行的整理，到点执行时按期数交付。 */
async function scriptedModel() {
  const prompts: string[] = []
  let issue = 0
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const part of req) raw += part
    const input = JSON.parse(raw)
    if (!input.stream) {
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      return
    }
    const messages: Message[] = input.messages
    const tools = (input.tools ?? []).map((t: { function: { name: string } }) => t.function.name)
    const question = String([...messages].reverse().find((m) => m.role === 'user')?.content ?? '')
    const results = messages.filter((m) => m.role === 'tool').map((m) => String(m.content))
    let call: { name: string; args: object } | null = null
    let answer = '普通答复'
    if (question.includes('现在执行委托「开源模型简报」')) {
      prompts.push(question)
      answer = `简报第 ${++issue} 期：一、二、三、四、五。`
    } else if (question.includes('现在执行委托「夜间整理」')) answer = '后台交付：已整理完三条要点。'
    else if (tools.includes('create_delegation') && (question.includes('简报') || question.includes('睡前'))) {
      if (results.length) answer = '好的。' + results[0]
      else
        call = question.includes('简报')
          ? { name: 'create_delegation', args: { title: '开源模型简报', instruction: '列出过去一天开源大模型的重要动态，每条一句话', schedule: 'daily', time_of_day: '09:00' } }
          : { name: 'create_delegation', args: { title: '夜间整理', instruction: '整理今天讨论过的三条要点', schedule: 'now' } }
    }
    const delta = call
      ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + results.length, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }
      : { role: 'assistant', content: answer }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(
      'data: ' + JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'test', choices: [{ index: 0, delta, finish_reason: call ? 'tool_calls' : 'stop' }] }) +
        '\n\ndata: [DONE]\n\n',
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error()
  return { origin: 'http://127.0.0.1:' + addr.port, prompts, close: () => (server.closeAllConnections(), server.close()) }
}

async function boot(page: Page) {
  const model = await scriptedModel()
  const server = await start('0', { AIDE_MODEL_BASE: model.origin + '/v1' })
  await setup(page, server.address)
  await page.getByLabel('模型名称').fill('sample')
  await page.getByLabel('API 密钥').fill('test-secret')
  await page.getByText('验证并保存').click()
  await expect(page.getByText('已验证 · sample')).toBeVisible()
  return {
    model,
    server,
    async ask(question: string) {
      await page.getByRole('button', { name: '助手', exact: true }).click()
      await page.getByLabel('输入消息').fill(question)
      await page.getByRole('button', { name: '发送', exact: true }).click()
    },
    /** 让这项每天的委托一秒后执行一次，不用等到明早 9 点。 */
    async runSoon(goal: string) {
      const list = (await (await page.request.get(server.address + '/api/private/delegations')).json()) as { id: string; terms: { goal: string } }[]
      const id = list.find((d) => d.terms.goal === goal)!.id
      const res = await page.request.put(server.address + '/api/private/schedules/' + id, {
        headers: { origin: server.address },
        data: { plan: { purpose: 'agent', kind: 'fixed_interval', timezone: 'Asia/Shanghai', everyMs: 86400000, at: Date.now() + 1000, firstBehavior: 'notify' } },
      })
      expect(res.status()).toBe(204)
    },
    async close() {
      await server.stop()
      model.close()
    },
  }
}

test('后台交付下方可以说有用或没用并补一句说明，下一次执行会参考；可以清除；对话回答和一次性委托的交付没有评价', async ({ page }) => {
  const app = await boot(page)
  try {
    await app.ask('每天早上 9 点给我一份开源模型简报')
    const chatAnswer = page.getByRole('article').filter({ hasText: '好的。已建立并生效：开源模型简报' })
    await expect(chatAnswer).toBeVisible()
    await app.runSoon('开源模型简报')
    const first = page.getByRole('article').filter({ hasText: '简报第 1 期' })
    const rating = first.getByRole('group', { name: '评价这次交付' })
    await expect(rating).toBeVisible({ timeout: 10000 })
    await expect(chatAnswer.getByRole('group', { name: '评价这次交付' })).toHaveCount(0)

    const notUseful = rating.getByRole('button', { name: '没用', exact: true })
    await notUseful.click()
    await expect(notUseful).toHaveAttribute('aria-pressed', 'true')
    await expect(rating.getByRole('button', { name: '有用', exact: true })).toHaveAttribute('aria-pressed', 'false')
    await expect(rating.getByText('下次执行会参考：没用')).toBeInViewport()
    await rating.getByLabel('补一句说明').fill('太长了，只要三条')
    await rating.getByRole('button', { name: '保存说明' }).click()
    await expect(rating.getByText('下次执行会参考：没用 · 太长了，只要三条')).toBeInViewport()

    await page.reload()
    await expect(rating.getByText('下次执行会参考：没用 · 太长了，只要三条')).toBeVisible()
    await expect(notUseful).toHaveAttribute('aria-pressed', 'true')
    await expect(rating.getByLabel('补一句说明')).toHaveValue('太长了，只要三条')

    await app.runSoon('开源模型简报')
    const second = page.getByRole('article').filter({ hasText: '简报第 2 期' })
    // 替身模型瞬间答完，时间线只在委托状态变化时自动刷新，这里等交付写入后重载
    await expect
      .poll(async () => JSON.stringify(await (await page.request.get(app.server.address + '/api/private/chat')).json()).includes('简报第 2 期'), { timeout: 10000 })
      .toBe(true)
    await page.reload()
    await expect(second).toBeVisible()
    expect(app.model.prompts).toHaveLength(2)
    expect(app.model.prompts[0]).not.toContain('那次交付的评价')
    expect(app.model.prompts[1]).toContain('那次交付的评价：没用。说明：太长了，只要三条。')

    const secondRating = second.getByRole('group', { name: '评价这次交付' })
    const useful = secondRating.getByRole('button', { name: '有用', exact: true })
    await useful.click()
    await expect(secondRating.getByText('下次执行会参考：有用')).toBeInViewport()
    await useful.click()
    await expect(useful).toHaveAttribute('aria-pressed', 'false')
    await expect(secondRating.getByText(/下次执行会参考/)).toHaveCount(0)
    await expect(secondRating.getByLabel('补一句说明')).toHaveCount(0)
    await page.reload()
    await expect(secondRating.getByRole('button', { name: '有用', exact: true })).toHaveAttribute('aria-pressed', 'false')
    await expect(rating.getByText('下次执行会参考：没用 · 太长了，只要三条')).toBeVisible()

    const turns = (await (await page.request.get(app.server.address + '/api/private/chat')).json()) as { id: string; answer: string }[]
    const post = (id: string, data: unknown) =>
      page.request.post(app.server.address + `/api/private/chat/${id}/feedback`, { headers: { origin: app.server.address }, data })
    const delivered = turns.find((t) => t.answer.startsWith('简报第 1 期'))!.id
    expect((await post(delivered, { rating: 'meh' })).status()).toBe(400)
    expect((await post(delivered, { rating: 'useful', note: '长'.repeat(201) })).status()).toBe(400)
    expect((await post(turns.find((t) => t.answer.startsWith('好的。'))!.id, { rating: 'useful' })).status()).toBe(409)

    await page.setViewportSize({ width: 390, height: 844 })
    const line = rating.getByText('下次执行会参考：没用 · 太长了，只要三条')
    await line.scrollIntoViewIfNeeded()
    await expect(line).toBeInViewport()
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)

    await page.setViewportSize({ width: 1280, height: 900 })
    await app.ask('睡前把今天讨论的要点交给你整理，明早我来看')
    const once = page.getByRole('article').filter({ hasText: '后台交付：已整理完三条要点。' })
    await expect(once).toBeVisible({ timeout: 10000 })
    await expect(once.getByRole('group', { name: '评价这次交付' })).toHaveCount(0)
  } finally {
    await app.close()
  }
})
