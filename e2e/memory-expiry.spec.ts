import { expect, test } from '@playwright/test'
import Database from 'better-sqlite3'
import { join } from 'node:path'
import { setup, start } from './fixture.js'
import { scriptedServer } from './model-fixture.js'

const day = 86400000

test('已过有效期的偏好进入历史，不再复查、不能更正，删除影响单列过期数量', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    const url = server.address + '/api/private/memories'
    const headers = { origin: server.address }
    const text = '这周只能下午开会'
    const result = await page.request.post(url + '/consider', {
      headers, data: { text, quote: text, scope: 'global', reviewDays: 7, validUntil: Date.now() - day },
    })
    const { memory } = await result.json()
    const db = new Database(join(server.dir, 'aide.sqlite'))
    try {
      db.prepare('UPDATE memories SET validFrom=?,reviewAt=? WHERE id=?').run(Date.now() - 10 * day, Date.now() - 3 * day, memory.id)
    } finally {
      db.close()
    }
    await page.reload()
    const history = page.getByRole('group', { name: '记忆历史' })
    await expect(history.locator('summary')).toContainText('已过期')
    await history.locator('summary').click()
    const card = history.getByRole('region', { name: '记忆 ' + text })
    await expect(card).toContainText('已过期')
    await expect(card).not.toContainText('复查')
    await expect(card.getByRole('button', { name: /纠正|恢复|改回/ })).toHaveCount(0)
    await card.getByRole('button', { name: '彻底删除此范围' }).click()
    const dialog = page.getByRole('dialog', { name: '删除记忆范围确认' })
    await expect(dialog).toContainText('生效 0、已过期 1')
    await dialog.getByRole('button', { name: '保留' }).click()
    await page.getByRole('button', { name: '助手', exact: true }).click()
    await expect(page.getByRole('region', { name: '了解你' })).toBeVisible()
    await expect(page.getByRole('region', { name: '核对一条记忆' })).toHaveCount(0)
    expect((await page.request.post(`${url}/${memory.id}/review`, { headers, data: {} })).status()).toBe(404)
  } finally {
    await server.stop()
  }
})

test('编辑复查内容时第一条过期，下一条不会沿用上一条草稿', async ({ page }) => {
  const server = await start()
  try {
    const now = Date.now()
    await page.clock.install({ time: now })
    await setup(page, server.address)
    for (const [index, text] of ['短期安排', '仍待确认的计划'].entries()) {
      const response = await page.request.post(server.address + '/api/private/memories/consider', {
        headers: { origin: server.address },
        data: { text, quote: text, scope: 'global', reviewDays: 7, validUntil: now + (index + 1) * 60000 },
      })
      expect((await response.json()).status).toBe('stored')
    }
    const db = new Database(join(server.dir, 'aide.sqlite'))
    try {
      db.prepare('UPDATE memories SET reviewAt=?+rowid').run(now - day)
    } finally {
      db.close()
    }
    await page.getByRole('button', { name: '助手', exact: true }).click()
    const card = page.getByRole('region', { name: '核对一条记忆' })
    await expect(card).toContainText('短期安排')
    await card.getByRole('button', { name: '有变化' }).click()
    await card.getByLabel('现在的情况').fill('第一条的草稿')
    await page.clock.fastForward(61000)
    await expect(card).toContainText('仍待确认的计划')
    await expect(card.getByLabel('现在的情况')).toHaveCount(0)
    await card.getByRole('button', { name: '有变化' }).click()
    await expect(card.getByLabel('现在的情况')).toHaveValue('仍待确认的计划')
    await page.clock.fastForward(60000)
    await expect(card).toHaveCount(0)
  } finally {
    await server.stop()
  }
})

test('设置页停留跨过午夜时自动把限期记忆移入历史', async ({ page }) => {
  const server = await start()
  try {
    await page.clock.install({ time: new Date('2032-02-29T12:00:00Z') })
    await setup(page, server.address)
    const today = await page.evaluate(() => new Date().toLocaleDateString('sv-SE'))
    await page.getByLabel('记忆内容').fill('这周住在青岛')
    await page.getByLabel('有效至（可选，含当天）').fill(today)
    await page.getByRole('button', { name: '记住', exact: true }).click()
    const card = page.getByRole('region', { name: '记忆 这周住在青岛' })
    await expect(card).toContainText('生效中')
    await page.clock.fastForward(day)
    const history = page.getByRole('group', { name: '记忆历史' })
    await expect(history.locator('summary')).toContainText('1 条已过期')
    await history.locator('summary').click()
    await expect(card).toContainText('已过期')
  } finally {
    await server.stop()
  }
})

test('设置有效至当天，跨过本地午夜后旧回答的引用显示已过期', async ({ page }) => {
  const provider = await scriptedServer(() => undefined)
  const server = await start('0', { AIDE_MODEL_BASE: provider.base })
  try {
    await page.clock.install({ time: new Date('2032-02-29T12:00:00Z') })
    await setup(page, server.address)
    await page.getByLabel('模型名称').fill('expiry')
    await page.getByLabel('API 密钥').fill('fixture')
    await page.getByText('验证并保存').click()
    await expect(page.getByText('已验证 · expiry')).toBeVisible()
    const text = '本周在杭州出差'
    await page.getByLabel('记忆内容').fill(text)
    const date = page.getByLabel('有效至', { exact: false })
    const today = await page.evaluate(() => new Date().toLocaleDateString('sv-SE'))
    await date.fill(today)
    await page.getByRole('button', { name: '记住', exact: true }).click()
    const card = page.getByRole('region', { name: '记忆 ' + text })
    await expect(card).toContainText('生效中')
    await expect(date).toHaveValue('')
    const [memory] = await (await page.request.get(server.address + '/api/private/memories/all')).json()
    expect(memory.validUntil).toBe(await page.evaluate(() => new Date().setHours(24, 0, 0, 0)))
    provider.answerFor = () => `出差顺利。\n⟦记忆：${memory.id}⟧`
    await page.getByRole('button', { name: '助手', exact: true }).click()
    const input = page.getByLabel('输入消息')
    await input.fill('我在哪出差？')
    await input.press('Enter')
    const used = page.getByRole('group', { name: '这一轮的记忆' })
    await used.locator('summary').click()
    await expect(used.getByRole('button', { name: '更正' })).toBeVisible()
    await page.clock.fastForward(day)
    await expect(used).toContainText('已过期')
    await expect(used).toContainText(text)
    await expect(used.getByRole('button', { name: '更正' })).toHaveCount(0)
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByRole('group', { name: '记忆历史' }).locator('summary').click()
    await expect(card).toContainText('已过期')
  } finally {
    await server.stop()
    provider.close()
  }
})
