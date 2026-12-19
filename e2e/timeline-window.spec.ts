import { test, expect, type Page } from '@playwright/test'
import Database from 'better-sqlite3'
import { join } from 'node:path'
import { setup, start } from './fixture.js'
import { scriptedServer } from './model-fixture.js'

async function longChat(page: Page, writing = false) {
  const mock = await scriptedServer(() => undefined)
  mock.answer = '窗口外的消息也可以继续追问。'
  const server = await start('0', { AIDE_MODEL_BASE: mock.base })
  async function close() {
    await server.stop()
    mock.close()
  }
  try {
    await setup(page, server.address)
    await page.getByLabel('模型名称').fill('test')
    await page.getByLabel('API 密钥').fill('test-secret')
    await page.getByText('验证并保存').click()
    await expect(page.getByText('已验证 · test')).toBeVisible()
    const db = new Database(join(server.dir, 'aide.sqlite'))
    const ids = Array.from({ length: 240 }, () => crypto.randomUUID())
    try {
      const add = db.prepare(`INSERT INTO turns(id,question,answer,state,kind,topic,created)
        VALUES(?,?,?,'done','chat',1,?)`)
      db.transaction(() => {
        ids.forEach((id, i) => add.run(id, `旧问题第${i}轮`, `消息正文 ${i}，${i === 3 ? '早期松鼠' : '合成示例'}`, Date.now() - (240 - i) * 1000))
        if (writing) db.prepare("UPDATE turns SET state='writing' WHERE id=?").run(ids[3])
      })()
    } finally {
      db.close()
    }
    await page.getByRole('button', { name: '助手', exact: true }).click()
    const turns = page.locator('.chat-turn')
    await expect(turns.last()).toContainText('旧问题第239轮')
    return { ids, close, turns, dir: server.dir, address: server.address }
  } catch (error) {
    await close()
    throw error
  }
}

test('设置和助手不下载全部问答，旧正文按需获取，引用面板打开后才读取选项', async ({ page }) => {
  const requests: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'GET') requests.push(new URL(request.url()).pathname)
  })
  const app = await longChat(page)
  try {
    const api = app.address + '/api/private/chat'
    expect(requests).not.toContain('/api/private/chat')
    expect(requests).not.toContain('/api/private/history/references')
    expect(requests).toContain('/api/private/chat/page')
    const first = await (await page.request.get(api + '/page')).json()
    expect(first.total).toBe(240)
    expect(first.entries).toHaveLength(60)
    expect(JSON.stringify(first)).not.toContain('早期松鼠')
    expect((await page.request.get(api + '/page?start=-1')).status()).toBe(400)
    expect((await page.request.get(api + '/page?start=0&limit=61')).status()).toBe(400)
    expect((await page.request.get(api + '/page?start=0&around=' + app.ids[3])).status()).toBe(400)
    const small = await (await page.request.get(api + '/page?start=0&limit=2')).json()
    expect(small.entries).toMatchObject([
      { index: 0, topicStart: true, turn: { id: app.ids[0] } },
      { index: 1, topicStart: false, turn: { id: app.ids[1] } },
    ])
    expect(first.entries[0].topicStart).toBe(false)
    expect((await page.request.get(api + '/page?around=' + crypto.randomUUID())).status()).toBe(404)
    const near = await (await page.request.get(api + '/page?around=' + app.ids[3])).json()
    expect(near.entries[3]).toMatchObject({ index: 3, turn: { id: app.ids[3] } })
    const query = page.waitForRequest((r) => r.url() === api + '/search' && r.method() === 'POST', { timeout: 5000 })
    await page.getByLabel('搜索记录').fill('早期松鼠')
    expect((await query).postDataJSON().term).toBe('早期松鼠')
    await page.getByRole('button', { name: '定位消息' }).click()
    const old = page.locator(`[id="${app.ids[3]}"]`)
    await expect(old).toBeFocused()
    await expect(old).toBeInViewport()
    expect(requests).not.toContain('/api/private/history/references')
    const options = page.waitForResponse((r) => r.url() === app.address + '/api/private/history/references')
    await old.getByRole('button', { name: '引用此消息' }).click()
    const refs = await (await options).text()
    expect(JSON.parse(refs)).toHaveLength(240)
    console.log('合成历史 240 轮，打开引用后选项响应字节数', Buffer.byteLength(refs))
    await expect(page.getByRole('combobox', { name: '引用对象' })).toHaveValue(`message:${app.ids[3]}:`)
  } finally {
    await app.close()
  }
})

test('设置页只取记忆来源时间，点击早期来源按编号返回原文', async ({ page }) => {
  const app = await longChat(page)
  try {
    const sourceTurn = app.ids[3]!
    const saved = await page.request.post(app.address + '/api/private/memories/consider', {
      headers: { origin: app.address },
      data: { text: '合成记忆来源', quote: '旧问题第3轮', sourceTurn, source: 'user', scope: 'global' },
    })
    expect((await saved.json()).status).toBe('stored')
    const requests: string[] = []
    page.on('request', (request) => requests.push(new URL(request.url()).pathname))
    const timeResponse = page.waitForResponse((r) => r.url() === app.address + '/api/private/chat/memory-times')
    await page.getByRole('button', { name: '设置', exact: true }).click()
    const button = page.getByRole('button', { name: /来自 .* 的对话/ })
    await expect(button).toBeVisible()
    expect(requests).toContain('/api/private/chat/memory-times')
    expect(requests).not.toContain('/api/private/chat')
    expect(requests).not.toContain('/api/private/chat/page')
    const times = await (await timeResponse).text()
    expect(JSON.parse(times)).toEqual([{ id: sourceTurn, created: expect.any(Number) }])
    console.log('合成历史 240 轮，设置页一条记忆来源时间响应字节数', Buffer.byteLength(times))
    await button.click()
    const target = page.locator(`[id="${sourceTurn}"]`)
    await expect(target).toBeFocused()
    await expect(target).toBeInViewport()
    await expect(target).toContainText('早期松鼠')
  } finally {
    await app.close()
  }
})

test('匹配结果分页保持倒序，关闭搜索再输入同一词时从第一页开始', async ({ page }) => {
  const app = await longChat(page)
  try {
    const search = page.getByLabel('搜索记录')
    const hits = page.getByRole('button', { name: '定位消息' })
    await search.fill('旧问题')
    await expect(hits).toHaveCount(60)
    await expect(hits.first()).toContainText('旧问题第239轮')
    await page.getByRole('button', { name: '下一页匹配' }).click()
    await expect(hits.first()).toContainText('旧问题第179轮')
    await hits.first().click()
    await expect(page.locator('article:focus')).toContainText('旧问题第179轮')
    await search.fill('旧问题')
    await expect(hits.first()).toContainText('旧问题第239轮')
  } finally {
    await app.close()
  }
})

test('长时间线上翻分段展开，锚点、输入草稿和话题分隔保持正确', async ({ page }) => {
  const app = await longChat(page)
  try {
    await expect(app.turns).toHaveCount(60)
    await expect(app.turns.last()).toBeInViewport()
    await page.getByLabel('输入消息').fill('未发送的草稿')
    const area = page.locator('.conversation-scroll')
    const more = page.getByRole('button', { name: /查看更早的/ })
    for (const total of [120, 180, 240]) {
      await area.evaluate((el) => { el.scrollTop = 0 })
      await expect(more).toBeInViewport()
      const anchor = page.locator(`[id="${app.ids[300 - total]}"]`)
      const y = (await anchor.boundingBox())!.y
      await more.click()
      await expect(app.turns).toHaveCount(total)
      await expect.poll(async () => Math.abs((await anchor.boundingBox())!.y - y)).toBeLessThanOrEqual(2)
    }
    await expect(more).toHaveCount(0)
    await expect(page.locator('.topic-divider')).toHaveCount(1)
    await expect(page.getByLabel('输入消息')).toHaveValue('未发送的草稿')
    expect(await app.turns.evaluateAll((rows) => rows.map((el) => el.id))).toEqual(app.ids)
  } finally {
    await app.close()
  }
})

test('已展开旧页刷新失败时仍显示新回答，原位置可再次展开', async ({ page }) => {
  const app = await longChat(page)
  try {
    await page.getByRole('button', { name: '查看更早的 60 轮' }).click()
    await expect(app.turns).toHaveCount(120)
    await page.route('**/api/private/chat/page?start=*', (route) => route.abort())
    await page.getByLabel('输入消息').fill('请继续说')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(app.turns.last()).toContainText('窗口外的消息也可以继续追问。')
    await expect(page.getByText('早期对话刷新失败，已保留上次内容')).toBeVisible()
    await expect(app.turns).toHaveCount(121)
    await expect(app.turns.first()).toHaveAttribute('id', app.ids[120]!)
    await expect(app.turns.first()).toContainText('消息正文 120')
    await page.unroute('**/api/private/chat/page?start=*')
    await page.getByRole('button', { name: '重新刷新对话' }).click()
    await expect(page.getByText('早期对话刷新失败，已保留上次内容')).toHaveCount(0)
    await expect(app.turns).toHaveCount(121)
  } finally {
    await app.close()
  }
})

test('窗口外仍在生成的轮次结束后留在原位', async ({ page }) => {
  const app = await longChat(page, true)
  try {
    const old = page.locator(`[id="${app.ids[3]}"]`)
    await expect(old.locator('.streaming-text')).toContainText('早期松鼠')
    await old.scrollIntoViewIfNeeded()
    const db = new Database(join(app.dir, 'aide.sqlite'))
    try {
      db.prepare("UPDATE turns SET state='done',answer='合成完整答复' WHERE id=?").run(app.ids[3])
    } finally {
      db.close()
    }
    await expect(old.locator('.answer-markdown')).toContainText('合成完整答复')
    await expect(old).toBeInViewport()
  } finally {
    await app.close()
  }
})

test('390 像素宽搜索和引用跨过未展开的消息，刷新后证据仍能定位原轮次', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  expect(await page.evaluate(() => innerWidth)).toBe(390)
  const app = await longChat(page)
  try {
    const old = page.locator(`[id="${app.ids[3]}"]`)
    await expect(old).toHaveCount(0)
    await page.getByLabel('搜索记录').fill('早期松鼠')
    await page.getByRole('button', { name: '定位消息' }).click()
    await expect(old).toBeFocused()
    await expect(old).toBeInViewport()
    expect(await app.turns.count()).toBeLessThanOrEqual(120)
    await page.getByRole('button', { name: '查看后续的 60 轮' }).click()
    await expect(app.turns).toHaveCount(180)
    await expect(app.turns.nth(60)).toContainText('旧问题第60轮')
    await old.getByRole('button', { name: '引用此消息' }).click()
    await page.getByLabel('输入消息').fill('当时的原话是什么？')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    const locate = page.getByRole('button', { name: '定位原消息' }).first()
    await expect(locate).toBeVisible()
    await page.reload()
    await expect(locate).toBeVisible()
    expect(await page.evaluate(() => innerWidth)).toBe(390)
    await expect(old).toHaveCount(0)
    await locate.click()
    await expect(old).toBeFocused()
    await expect(old).toBeInViewport()
    await page.getByRole('button', { name: '回到最新' }).click()
    await expect(app.turns.last()).toBeInViewport()
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0)
  } finally {
    await app.close()
  }
})
