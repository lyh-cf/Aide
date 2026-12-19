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
    return { ids, close, turns, dir: server.dir }
  } catch (error) {
    await close()
    throw error
  }
}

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
