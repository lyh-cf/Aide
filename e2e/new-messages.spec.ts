import { test, expect, type Page } from '@playwright/test'
import { createServer } from 'node:http'
import { openDatabase } from '../apps/server/src/database.js'
import { once } from 'node:events'
import { start, setup } from './fixture.js'

type Message = { role: string; content: unknown }

const LONG = Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 段：这是一段用来撑开页面的较长回答。`).join('\n\n')

/** 可控模型：普通提问给出很长的回答；建立每天的简报，到点执行时按期数交付。 */
async function scriptedModel() {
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
    let answer = LONG
    if (question.includes('现在执行委托「开源模型简报」')) answer = `简报第 ${++issue} 期：一、二、三。`
    else if (tools.includes('create_delegation') && question.includes('简报')) {
      if (results.length) answer = '好的。' + results[0]
      else call = { name: 'create_delegation', args: { title: '开源模型简报', instruction: '列出过去一天开源大模型的重要动态', schedule: 'daily', time_of_day: '09:00' } }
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
  return { origin: 'http://127.0.0.1:' + addr.port, close: () => (server.closeAllConnections(), server.close()) }
}

async function boot(page: Page) {
  const model = await scriptedModel()
  const server = await start('0', { AIDE_MODEL_BASE: model.origin + '/v1' })
  await setup(page, server.address)
  await page.getByLabel('模型名称', { exact: true }).fill('sample')
  await page.getByLabel('API 密钥', { exact: true }).fill('test-secret')
  await page.getByRole('button', { name: '验证并保存', exact: true }).click()
  await expect(page.getByText('已验证 · sample')).toBeVisible()
  await page.getByRole('button', { name: '主对话', exact: true }).click()
  return {
    async extendHistory(batch: string) {
      const db = openDatabase(server.dir)
      try {
        const insert = db.prepare(`INSERT INTO turns(id,question,answer,state,kind,created)
          VALUES(?,?,?,'done','chat',?)`)
        db.transaction(() => {
          for (let i = 0; i < 180; i++) insert.run(crypto.randomUUID(), `${batch}第${i}轮`, '合成历史', Date.now())
        })()
      } finally {
        db.close()
      }
      await page.reload()
      await expect(page.locator('.chat-turn').last()).toContainText(`${batch}第179轮`)
    },
    async ask(question: string, expected: string) {
      await page.getByLabel('输入消息', { exact: true }).fill(question)
      await page.getByRole('button', { name: '发送', exact: true }).click()
      await expect(page.locator('.chat-turn').filter({ hasText: question }).getByText(expected).last()).toBeVisible()
    },
    /** 让每天的简报一秒后执行一次，不用等到明早 9 点。 */
    async runSoon() {
      const list = (await (await page.request.get(server.address + '/api/private/delegations')).json()) as { id: string; terms: { goal: string } }[]
      const id = list.find((d) => d.terms.goal === '开源模型简报')!.id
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

test('长历史保留旧委托，翻阅时接收交付，可从站内通知反复跳回未展开的交付', async ({ page }) => {
  const app = await boot(page)
  try {
    await app.ask('每天早上 9 点给我一份开源模型简报', '好的。')
    await app.extendHistory('第一批')
    const turns = page.locator('.chat-turn')
    await expect(turns).toHaveCount(61)
    await expect(turns.first().locator('.agreement')).toHaveCount(1)
    const area = page.locator('.conversation-scroll')
    await area.evaluate((el) => { el.scrollTop = 0 })
    await expect(page.getByRole('button', { exact: true, name: '回到最新' })).toBeVisible()
    await app.runSoon()
    const pill = page.getByRole('button', { exact: true, name: '1 条新消息' })
    await expect(pill).toBeVisible({ timeout: 10000 })
    expect(await area.evaluate((el) => el.scrollTop)).toBe(0)
    await pill.click()
    const delivery = turns.filter({ hasText: '简报第 1 期' })
    await expect(delivery).toBeInViewport()
    await app.extendHistory('第二批')
    await expect(delivery).toHaveCount(0)
    await page.getByRole('button', { name: '设置', exact: true }).click()
    for (let n = 0; n < 2; n++) {
      await page.getByText('站内通知', { exact: true }).click()
      await page.getByRole('region', { exact: true, name: '站内通知项' }).filter({ hasText: '简报第 1 期' })
        .getByRole('button', { exact: true, name: '查看结果' }).click()
      await expect(delivery).toBeFocused()
      await expect(delivery).toBeInViewport()
      expect(await turns.count()).toBeLessThanOrEqual(121)
      await page.getByRole('button', { exact: true, name: '回到最新' }).click()
      await expect(turns.last()).toBeInViewport()
    }
    await app.ask('继续说说', '第 40 段')
    await expect(turns.last().locator('.turn-user-row')).toBeInViewport()
  } finally {
    await app.close()
  }
})

test('往上翻看时后台交付不把页面拉走，底部提示有新消息，点一下跳到那一轮；在底部时照常显示；自己发消息总会跳到新的一轮', async ({ page }) => {
  const app = await boot(page)
  try {
    const scroller = page.locator('.conversation-scroll')
    await app.ask('每天早上 9 点给我一份开源模型简报', '好的。')
    await app.ask('先讲一段长的', '第 40 段')
    await app.ask('再讲一段长的', '第 40 段')

    await scroller.evaluate((el) => (el.scrollTop = 0))
    const backToLatest = page.getByRole('button', { exact: true, name: '回到最新' })
    await expect(backToLatest).toBeVisible()

    await app.runSoon()
    const first = page.locator('.chat-turn').filter({ hasText: '简报第 1 期' })
    await expect(first).toHaveCount(1, { timeout: 10000 })
    const pill = page.getByRole('button', { exact: true, name: '1 条新消息' })
    await expect(pill).toBeVisible()
    // 跳转按钮独占对话区和输入区之间的一行，不遮挡消息和发送按钮
    const box = (await pill.boundingBox())!
    const area = (await scroller.boundingBox())!
    expect(box.height).toBeGreaterThanOrEqual(28)
    const composer = (await page.locator('.chat-composer').boundingBox())!
    expect(box.y).toBeGreaterThanOrEqual(area.y + area.height)
    expect(box.y + box.height).toBeLessThanOrEqual(composer.y)
    expect(await scroller.evaluate((el) => el.scrollTop)).toBe(0)
    await expect(first).not.toBeInViewport()

    await pill.click()
    await expect(first).toBeInViewport()
    await expect(pill).toHaveCount(0)
    // 等跳转的平滑滚动停下来（连续两次读到同一位置），否则它会在下面滚到底之后又把页面带回交付处
    await expect
      .poll(async () => {
        const before = await scroller.evaluate((el) => el.scrollTop)
        await page.waitForTimeout(150)
        return before === (await scroller.evaluate((el) => el.scrollTop))
      })
      .toBe(true)
    // 交付下面还可能有别的内容，跳过去之后不一定在底部；滚到底，「回到最新」消失
    await scroller.evaluate((el) => el.scrollTo({ top: el.scrollHeight, behavior: 'instant' }))
    await expect(backToLatest).toHaveCount(0)

    // 停在底部时对话区变矮（上方出现「你不在时」简报就会这样）不算翻走，仍贴着底部
    await scroller.evaluate((el) => (el.style.flex = '0 0 ' + (el.clientHeight - 170) + 'px'))
    // 等两帧，让尺寸变化的回调先跑完，再断言按钮没出现
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))))
    await expect(backToLatest).toHaveCount(0)
    await scroller.evaluate((el) => (el.style.flex = ''))

    await app.runSoon()
    const second = page.locator('.chat-turn').filter({ hasText: '简报第 2 期' })
    await expect(second).toBeInViewport({ timeout: 10000 })
    await expect(pill).toHaveCount(0)

    await scroller.evaluate((el) => (el.scrollTop = 0))
    await page.getByLabel('输入消息', { exact: true }).fill('第三段长的')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.locator('.chat-turn').filter({ hasText: '第三段长的' }).locator('.turn-user-row')).toBeInViewport()
    await expect(pill).toHaveCount(0)
  } finally {
    await app.close()
  }
})
