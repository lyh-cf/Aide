import { test, expect, type Page } from '@playwright/test'
import { start, setup } from './fixture.js'
import { scriptedServer } from './model-fixture.js'

const ANSWER = '团子可以吃猫粮，你写代码时它会陪着你。'

test('记忆很多时仍能引用较早的偏好，回答下只展示本轮提供的记忆', async ({ page }) => {
  const provider = await scriptedServer(() => undefined)
  const server = await start('0', { AIDE_MODEL_BASE: provider.base })
  try {
    await setup(page, server.address)
    await page.getByLabel('模型名称', { exact: true }).fill('cite')
    await page.getByLabel('API 密钥', { exact: true }).fill('fixture')
    await page.getByRole('button', { name: '验证并保存', exact: true }).click()
    await expect(page.getByText('已验证 · cite')).toBeVisible()
    const remember = async (text: string) => {
      const response = await page.request.post(server.address + '/api/private/memories/consider', {
        headers: { origin: server.address }, data: { text, quote: text, scope: 'global' },
      })
      return (await response.json()).memory.id as string
    }
    const target = await remember('我的周末偏好是找安静的步道散步')
    const unrelated = [await remember('编辑器配色选浅色' + '示例'.repeat(320))]
    for (let i = 0; i < 12; i++) unrelated.push(await remember(`第 ${i} 份笔记${'记录格式'.repeat(145)}`))
    let omitted: string | undefined
    provider.answerFor = (raw) => {
      omitted = unrelated.find((id) => !raw.includes(id))
      return `可以去步道散步。\n⟦记忆：${target},${omitted}⟧`
    }
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    const input = page.getByLabel('输入消息', { exact: true })
    await input.fill('按我的周末偏好安排一天')
    await input.press('Enter')
    const cited = page.getByRole('group', { exact: true, name: '这一轮的记忆' })
    await expect(cited.locator('summary')).toHaveText('记忆：用到 1')
    await cited.locator('summary').click()
    await expect(cited).toContainText('安静的步道')
    await expect(cited).not.toContainText('编辑器配色')
    const system = String(JSON.parse(provider.requests[0]!).messages[0].content)
    expect(system).toContain(target)
    expect(unrelated).toContain(omitted)
    expect(system).not.toContain(omitted)
    expect((await (await page.request.get(server.address + '/api/private/memories/all')).json())).toHaveLength(14)
  } finally {
    await server.stop()
    provider.close()
  }
})

async function noOverflow(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(overflow).toBeLessThanOrEqual(1)
}

test('切回助手后立即发言，发送前的首屏响应迟到也能看到新回答和记忆引用', async ({ page }) => {
  const provider = await scriptedServer(() => undefined)
  const server = await start('0', { AIDE_MODEL_BASE: provider.base })
  let release!: () => void
  let ready!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const captured = new Promise<void>((resolve) => { ready = resolve })
  try {
    await setup(page, server.address)
    await page.getByLabel('模型名称', { exact: true }).fill('cite')
    await page.getByLabel('API 密钥', { exact: true }).fill('fixture')
    await page.getByRole('button', { name: '验证并保存', exact: true }).click()
    await expect(page.getByText('已验证 · cite')).toBeVisible()
    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    const text = '我平时做合成材料研究'
    await page.getByLabel('记忆内容', { exact: true }).fill(text)
    await page.getByRole('button', { name: '记住', exact: true }).click()
    await expect(page.getByRole('region', { exact: true, name: '记忆 ' + text })).toBeVisible()
    const api = server.address + '/api/private/chat/page'
    const [memory] = await (await page.request.get(server.address + '/api/private/memories/all')).json()
    provider.answer = `收到这条偏好。\n⟦记忆：${memory.id}⟧`
    await page.route(api, async (route) => {
      const response = await route.fetch()
      expect((await response.json()).total).toBe(0)
      ready()
      await gate
      await route.fulfill({ response })
    }, { times: 1 })
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await captured
    const question = '结合我的背景，推荐一个周末项目'
    await page.getByLabel('输入消息', { exact: true }).fill(question)
    await page.getByLabel('输入消息', { exact: true }).press('Enter')
    await expect(page.getByLabel('输入消息', { exact: true })).toHaveValue('')
    await expect.poll(async () => (await (await page.request.get(api)).json()).entries[0]?.turn.memories).toEqual([memory.id])
    release()
    const article = page.getByRole('article').filter({ hasText: question })
    await expect(article).toContainText('收到这条偏好。', { timeout: 3000 })
    await expect(article.getByRole('group', { exact: true, name: '这一轮的记忆' })).toContainText('用到 1')
    expect(provider.requests).toHaveLength(1)
  } finally {
    release()
    await server.stop()
    provider.close()
  }
})

test('回答下方列出模型标注用到的记忆，可以当场更正或忘掉，设置页同步；标注不进正文和复制内容', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const provider = await scriptedServer(() => undefined)
  // 问到团子时，标注系统提示里讲团子或工程师的那几条记忆
  provider.answerFor = (raw) => {
    const messages = JSON.parse(raw).messages
    const system = String(messages[0]?.content ?? '')
    const question = JSON.stringify(messages.at(-1)?.content ?? '')
    const cited = [...system.matchAll(/id=([0-9a-f-]{36})｜[^｜\n]+｜[^｜\n]+｜([^\n]+)/g)]
      .filter((match) => /团子|工程师/.test(match[2]!))
      .map((match) => match[1])
    return question.includes('团子') && cited.length ? `${ANSWER}\n⟦记忆：${cited.join(', ')}⟧` : '好的。'
  }
  const server = await start('0', { AIDE_MODEL_BASE: provider.base })
  try {
    await page.setViewportSize({ width: 1280, height: 900 })
    await setup(page, server.address)
    await page.getByLabel('模型名称', { exact: true }).fill('cite')
    await page.getByLabel('API 密钥', { exact: true }).fill('fixture')
    await page.getByRole('button', { name: '验证并保存', exact: true }).click()
    await expect(page.getByText('已验证 · cite')).toBeVisible()
    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    for (const text of ['我养了一只叫团子的猫', '我是后端 Java 工程师', '我喜欢喝美式']) {
      await page.getByLabel('记忆内容', { exact: true }).fill(text)
      await page.getByRole('button', { name: '记住', exact: true }).click()
      await expect(page.getByRole('region', { exact: true, name: '记忆 ' + text })).toBeVisible()
    }

    await page.getByRole('button', { name: '主对话', exact: true }).click()
    const input = page.getByLabel('输入消息', { exact: true })
    await input.fill('团子能吃什么？')
    await input.press('Enter')
    const turn = page.getByRole('article').last()
    await expect(turn.getByRole('button', { exact: true, name: '复制回答' })).toBeVisible()
    await expect(turn).toContainText(ANSWER)
    await expect(turn).not.toContainText('⟦')
    await expect(turn).not.toContainText(/[0-9a-f]{8}-[0-9a-f]{4}-/)
    await turn.getByRole('button', { exact: true, name: '复制回答' }).click()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(ANSWER)

    const cited = turn.getByRole('group', { exact: true, name: '这一轮的记忆' })
    await expect(cited.locator('summary')).toHaveText('记忆：用到 2')
    await expect(cited.getByText('我养了一只叫团子的猫')).toBeHidden()
    await cited.locator('summary').click()
    const cat = cited.getByRole('listitem').filter({ hasText: '我养了一只叫团子的猫' })
    const job = cited.getByRole('listitem').filter({ hasText: '我是后端 Java 工程师' })
    await expect(cat).toBeInViewport()
    await expect(cat).toContainText('长期')
    await expect(cat).toContainText(/记于 \d{4}\/\d{2}\/\d{2}/)
    await expect(cited).not.toContainText('我喜欢喝美式')

    await cat.getByRole('button', { name: '更正', exact: true }).click()
    const draft = cat.getByRole('textbox', { name: '更正后的内容', exact: true })
    await expect(draft).toHaveValue('我养了一只叫团子的猫')
    await draft.fill('我养了两只猫：团子和年糕')
    await cat.getByRole('button', { exact: true, name: '保存更正' }).click()
    await expect(cat).toContainText('已更正为「我养了两只猫：团子和年糕」')
    await expect(cat.getByRole('button', { name: '更正', exact: true })).toHaveCount(0)
    await job.getByRole('button', { exact: true, name: '忘掉' }).click()
    await expect(job).toContainText('已忘掉')
    await expect(job.getByRole('button', { exact: true, name: '忘掉' })).toHaveCount(0)
    // 忘掉只是归档，当场可以恢复
    await expect(job.getByRole('button', { exact: true, name: '恢复' })).toBeVisible()
    await noOverflow(page)

    await page.setViewportSize({ width: 390, height: 844 })
    await expect(cat).toBeVisible()
    await noOverflow(page)
    await page.setViewportSize({ width: 1280, height: 900 })

    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    await expect(page.getByRole('region', { exact: true, name: '记忆 我养了两只猫：团子和年糕' })).toContainText('长期 · 生效中')
    const history = page.getByRole('group', { exact: true, name: '记忆历史' })
    await expect(history.locator('summary')).toHaveText('历史：2 条已取代或已遗忘')
    await history.locator('summary').click()
    await expect(page.getByRole('region', { exact: true, name: '记忆 我是后端 Java 工程师' })).toContainText('已遗忘')

    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await expect(cited.locator('summary')).toHaveText('记忆：用到 2')
    await input.fill('解释一下 HTTP 304')
    await input.press('Enter')
    const plain = page.getByRole('article').last()
    await expect(plain.getByRole('button', { exact: true, name: '复制回答' })).toBeVisible()
    await expect(plain.getByRole('group', { exact: true, name: '这一轮的记忆' })).toHaveCount(0)

    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    const historyAgain = page.getByRole('group', { exact: true, name: '记忆历史' })
    await historyAgain.locator('summary').click()
    await page.getByRole('region', { exact: true, name: '记忆 我养了一只叫团子的猫' }).getByRole('button', { exact: true, name: '删除此条' }).click()
    await expect(page.getByRole('region', { exact: true, name: '记忆 我养了一只叫团子的猫' })).toHaveCount(0)
    await expect(page.getByRole('region', { exact: true, name: '记忆 我喜欢喝美式' })).toBeVisible()
    await page.getByRole('region', { exact: true, name: '记忆 我是后端 Java 工程师' }).getByRole('button', { exact: true, name: '删除此条' }).click()
    await expect(page.getByRole('region', { exact: true, name: '记忆 我是后端 Java 工程师' })).toHaveCount(0)
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await expect(page.getByRole('article').first()).toContainText(ANSWER)
    await expect(page.getByRole('group', { exact: true, name: '这一轮的记忆' })).toHaveCount(0)
  } finally {
    await server.stop()
    provider.close()
  }
})
