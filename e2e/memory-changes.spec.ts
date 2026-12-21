import { test, expect, type Page } from '@playwright/test'
import { start, setup } from './fixture.js'
import { scriptedServer } from './model-fixture.js'

type Message = { role: string; content: unknown }

/** 系统提示里列出的有效记忆：id 与原文。 */
function listed(raw: string) {
  const messages: Message[] = JSON.parse(raw).messages
  const system = String(messages[0]?.content ?? '')
  return [...system.matchAll(/id=([0-9a-f-]{36})｜[^｜\n]+｜[^｜\n]+｜([^\n]+)/g)].map((m) => ({ id: m[1]!, text: m[2]! }))
}
function lastUser(raw: string) {
  const messages: Message[] = JSON.parse(raw).messages
  return String([...messages].reverse().find((m) => m.role === 'user')?.content ?? '')
}

async function memoryStatus(page: Page, address: string, text: string) {
  const all = (await (await page.request.get(address + '/api/private/memories/all')).json()) as { text: string; status: string }[]
  return all.find((m) => m.text === text)?.status
}

test('每条回答下方的记忆分用到、新增、删除：新增的可以撤销，删除的可以恢复，撤销一次更正会恢复原来那条', async ({ page }) => {
  // 可控模型：按用户这一轮的原话调用记住、忘掉或更正，工具返回后答一句
  const provider = await scriptedServer((results, raw): { name: string; args: Record<string, string> } | undefined => {
    if (results.length) return undefined
    const question = lastUser(raw)
    const hangzhou = listed(raw).find((m) => m.text.includes('杭州'))
    if (question.includes('记住我住在杭州'))
      return { name: 'remember', args: { text: '用户住在杭州', quote: '我住在杭州', scope: 'global' } }
    if (question.includes('忘掉我住在哪') && hangzhou) return { name: 'forget_memory', args: { id: hangzhou.id } }
    if (question.includes('我搬到上海了') && hangzhou)
      return { name: 'remember', args: { text: '用户住在上海', quote: '我搬到上海了', scope: 'global', replaces: hangzhou.id } }
    return undefined
  })
  provider.answer = '好的。'
  const server = await start('0', { AIDE_MODEL_BASE: provider.base })
  try {
    await setup(page, server.address)
    await page.getByLabel('模型名称', { exact: true }).fill('mem')
    await page.getByLabel('API 密钥', { exact: true }).fill('fixture')
    await page.getByRole('button', { name: '验证并保存', exact: true }).click()
    await expect(page.getByText('已验证 · mem')).toBeVisible()
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    const input = page.getByLabel('输入消息', { exact: true })
    async function ask(text: string) {
      await input.fill(text)
      await input.press('Enter')
      const turn = page.getByRole('article').filter({ hasText: text })
      await expect(turn.getByRole('button', { exact: true, name: '复制回答' })).toBeVisible()
      return turn.getByRole('group', { exact: true, name: '这一轮的记忆' })
    }

    // 新增：撤销后归档为已忘掉，还能恢复
    const first = await ask('记住我住在杭州')
    await expect(first.locator('summary')).toHaveText('记忆：新增 1')
    await first.locator('summary').click()
    const added = first.getByRole('listitem').filter({ hasText: '用户住在杭州' })
    await expect(added).toBeInViewport()
    await added.getByRole('button', { exact: true, name: '撤销' }).click()
    await expect(added).toContainText('已撤销')
    expect(await memoryStatus(page, server.address, '用户住在杭州')).toBe('forgotten')
    await added.getByRole('button', { exact: true, name: '恢复' }).click()
    await expect(added.getByRole('button', { exact: true, name: '撤销' })).toBeVisible()
    expect(await memoryStatus(page, server.address, '用户住在杭州')).toBe('active')

    // 删除：在对话里忘掉的，列在这一轮的「删除」里，可以恢复
    const second = await ask('忘掉我住在哪')
    await expect(second.locator('summary')).toHaveText('记忆：删除 1')
    expect(await memoryStatus(page, server.address, '用户住在杭州')).toBe('forgotten')
    await second.locator('summary').click()
    const removed = second.getByRole('listitem').filter({ hasText: '用户住在杭州' })
    await removed.getByRole('button', { exact: true, name: '恢复' }).click()
    await expect(removed).toContainText('已恢复')
    expect(await memoryStatus(page, server.address, '用户住在杭州')).toBe('active')

    // 更正：新增那条写明更正了什么；撤销后原来那条恢复生效，新的一条归档
    // 让网页第一次读到更正这一轮时，回答和记忆都已写完。
    await page.route('**/api/private/chat', async (route) => {
      if (route.request().method() !== 'POST' || route.request().postDataJSON().question !== '我搬到上海了')
        return route.continue()
      const response = await route.fetch()
      const { id } = route.request().postDataJSON()
      await expect.poll(async () => {
        const turns = await (await page.request.get(server.address + '/api/private/chat')).json()
        return turns.find((turn: { id: string }) => turn.id === id)?.state
      }).toBe('done')
      expect(await memoryStatus(page, server.address, '用户住在上海')).toBe('active')
      await route.fulfill({ status: response.status() })
    })
    const third = await ask('我搬到上海了')
    await expect(third.locator('summary')).toHaveText('记忆：新增 1')
    await third.locator('summary').click()
    const corrected = third.getByRole('listitem').filter({ hasText: '用户住在上海' })
    await expect(corrected).toContainText('更正了「用户住在杭州」')
    expect(await memoryStatus(page, server.address, '用户住在杭州')).toBe('superseded')
    await corrected.getByRole('button', { exact: true, name: '撤销' }).click()
    await expect(corrected).toContainText('已撤销')
    expect(await memoryStatus(page, server.address, '用户住在杭州')).toBe('active')
    expect(await memoryStatus(page, server.address, '用户住在上海')).toBe('forgotten')

    // 没有动过记忆的回答不显示这一组
    await expect((await ask('今天天气怎么样')).locator('summary')).toHaveCount(0)
  } finally {
    await server.stop()
    provider.close()
  }
})
