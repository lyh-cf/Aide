import { test, expect, type Page } from '@playwright/test'
import { setup, start } from './fixture.js'
import { scriptedServer } from './model-fixture.js'

const request =
  '睡前我把一个开源项目交给你。请读源码，解释 Agent Loop 怎样调用工具、怎样处理执行中断。把 Pi 提供的机制和应用自己实现的部分分开，给我一份能逐条核对源码的 Markdown 报告。明早我来看。'
async function send(page: Page, text: string) {
  await page.getByLabel('输入消息').fill(text)
  await page.getByRole('button', { name: '发送', exact: true }).click()
}
async function begin(page: Page) {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '助手', exact: true }).click()
    return server
  } catch (e) {
    await server.stop()
    throw e
  }
}
test('睡前研究先生成草稿，刷新保留原话，未确认不启动', async ({ page }) => {
  const server = await begin(page)
  try {
    await send(page, request)
    await expect(page.getByText('委托草稿')).toBeVisible({ timeout: 2000 })
    await page.reload()
    await expect(page.getByLabel('研究目标')).toHaveValue(request)
    await expect(page.getByLabel('费用上限')).toHaveValue('0')
    await expect(page.getByLabel('验收条件')).toHaveValue(/源码/)
    await expect(page.getByLabel('终止条件')).toHaveValue(/预算/)
    await expect(page.getByLabel('交付物')).toHaveValue(/Markdown/)
    await expect(page.getByText(/只读.*另行授权/)).toBeVisible()
    await expect(page.getByRole('button', { name: '确认委托' })).toBeDisabled()
  } finally {
    await server.stop()
  }
})

test('编辑后确认，重复确认只生效一版，我的委托与原消息共享身份', async ({
  page,
}) => {
  const server = await begin(page)
  try {
    await send(page, request)
    await page.getByLabel('项目与版本').fill('alpha@123')
    await page.getByLabel('研究目标').fill('分析工具调用')
    await page.getByLabel('费用上限').fill('2')
    const path = server.address + '/api/private/delegations'
    const [draft] = await (await page.request.get(path)).json()
    await page.getByText('确认委托').click()
    await expect(page.getByText('约定已生效')).toBeVisible({ timeout: 1500 })
    const [active] = await (await page.request.get(path)).json()
    expect(active).toMatchObject({
      id: draft.id,
      origin: draft.origin,
      state: 'Active',
      revision: 1,
      terms: { goal: '分析工具调用', source: 'alpha@123', budget: 2 },
    })
    const repeat = await page.request.post(path + '/' + draft.id + '/confirm', {
      headers: { origin: server.address },
      data: active.terms,
    })
    expect(repeat.ok()).toBeTruthy()
    expect(await (await page.request.get(path)).json()).toEqual([active])
    await page.getByRole('button', { name: '我的委托' }).click()
    await expect(page.getByRole('heading', { name: '分析工具调用' })).toBeVisible()
    await page.getByText('查看原消息').click()
    await expect(page.locator('article:focus')).toContainText(request)
  } finally {
    await server.stop()
  }
})

test('放弃草稿保留原话，可从原消息引用后重新起草', async ({ page }) => {
  const server = await begin(page)
  try {
    await send(page, request)
    await page.getByText('放弃草稿').click({ timeout: 2000 })
    await page.reload()
    await expect(page.getByText('委托草稿')).toHaveCount(0)
    await page.getByText('引用为委托').click()
    await expect(page.getByLabel('研究目标')).toHaveValue(request)
    await expect(
      page.getByRole('article').filter({ hasText: request }),
    ).toHaveCount(1)
  } finally {
    await server.stop()
  }
})

test('两项相似的委托需要明确修改对象，不能自动改写任一约定', async ({
  page,
}) => {
  const mock = await scriptedServer((results, raw) =>
    raw.includes('预算改成') && raw.includes('"list_delegations"') && !results.length
      ? { name: 'list_delegations', args: {} }
      : undefined,
  )
  mock.answerFor = (raw) => {
    const listed = JSON.parse(raw).messages.find((m: { role: string }) => m.role === 'tool')
    const names = String(listed?.content ?? '').match(/alpha@v\d/g) ?? []
    return names.length > 1 ? `有两项相似的研究委托：${names.join('、')}。请问要改哪一项？` : '好的'
  }
  const server = await start('0', { AIDE_MODEL_BASE: mock.base })
  try {
    await setup(page, server.address)
    await page.getByLabel('模型名称').fill('test')
    await page.getByLabel('API 密钥').fill('test-secret')
    await page.getByText('验证并保存').click()
    await expect(page.getByText('已验证 · test')).toBeVisible()
    await page.getByRole('button', { name: '助手', exact: true }).click()
    for (const version of ['v1', 'v2']) {
      await send(page, '请研究项目 ' + version + ' 的源码')
      await page.getByLabel('项目与版本').fill('alpha@' + version)
      await page.getByText('确认委托').click()
      await expect(page.getByText('约定已生效')).toHaveCount(
        version === 'v1' ? 1 : 2,
      )
    }
    const list = async () =>
      await (
        await page.request.get(server.address + '/api/private/delegations')
      ).json()
    const before = await list()
    await send(page, '把那个研究的预算改成 5 美元')
    await expect(
      page.getByText(/有两项相似的研究委托：alpha@v[12]、alpha@v[12]。请问要改哪一项？/),
    ).toBeVisible()
    const stable = (items: any[]) =>
      items.map(({ id, origin, revision, state, terms }) => ({
        id,
        origin,
        revision,
        state,
        terms,
      }))
    expect(stable(await list())).toEqual(stable(before))
  } finally {
    await server.stop()
    mock.close()
  }
})

test('保存未确认的修改后可跨页面继续编辑', async ({ page }) => {
  const server = await begin(page)
  try {
    await send(page, request)
    await page.getByLabel('研究目标').fill('补查中断回执')
    await page
      .getByRole('button', { name: '保存草稿' })
      .click({ timeout: 1500 })
    await expect(page.getByText('草稿已保存')).toBeVisible()
    await page.getByRole('button', { name: '我的委托' }).click()
    await page.reload()
    await expect(page.getByLabel('研究目标')).toHaveValue('补查中断回执')
    await expect(page.getByText('委托草稿')).toBeVisible()
  } finally {
    await server.stop()
  }
})

test('已承诺且待补资料的研究排在新草稿之前', async ({ page }) => {
  const server = await begin(page)
  try {
    await send(page, request)
    await page.getByLabel('项目与版本').fill('first@1')
    await page.getByText('确认委托').click()
    await expect(page.getByText('需要资料及模型处理授权')).toBeVisible()
    await send(page, '请研究另一个仓库')
    await expect(page.getByText('委托草稿')).toBeVisible()
    await page.getByText('我的委托').click()
    await expect(page.locator('h2,h3').first()).toHaveText(request, {
      timeout: 1200,
    })
  } finally {
    await server.stop()
  }
})

test('断流漏掉确认与执行，重连后重复乱序通知不覆盖快照', async ({
  page,
  context,
}) => {
  const server = await begin(page)
  const list = await context.newPage()
  let resume!: () => void
  const gap = new Promise<void>((resolve) => {
    resume = resolve
  })
  try {
    let streams = 0
    await list.route('**/api/private/progress', async (route) => {
      streams++
      if (streams > 2) return route.continue()
      if (streams === 2) await gap
      await route.fulfill({
        contentType: 'text/event-stream',
        body:
          streams === 1
            ? 'retry: 100\ndata: 0\n\n'
            : 'retry: 300\ndata: 4\n\ndata: 4\n\ndata: 1\n\n',
      })
    })
    await list.goto(server.address + '/#delegations')
    await expect.poll(() => streams, { timeout: 2500 }).toBe(2)
    await send(page, request)
    await page.getByLabel('项目与版本').fill('stream@1')
    await page.getByText('确认委托').click()
    await expect(page.getByText('需要资料及模型处理授权')).toBeVisible()
    await expect(list.getByText('约定已生效')).toHaveCount(0)
    resume()
    await expect(list.getByText('需要资料及模型处理授权')).toBeVisible()
    await expect.poll(() => streams).toBeGreaterThan(2)
    await send(page, '请研究第二个源码仓库')
    await expect(list.getByText('委托草稿')).toBeVisible()
    await expect(list.getByText('约定已生效')).toHaveCount(1)
    await expect(list.getByText('需要资料及模型处理授权')).toHaveCount(1)
  } finally {
    resume()
    await list.close()
    await server.stop()
  }
})

test('修订展示待确认与变更内容，确认扩大后保留两版历史并生效', async ({ page }) => {
  const server = await begin(page)
  try {
    await send(page, request)
    await page.getByLabel('项目与版本').fill('revision@1')
    await page.getByLabel('费用上限').fill('1')
    await page.getByText('确认委托').click()
    await page.getByRole('button', { name: '我的委托' }).click()
    await expect(page.getByText('约定已生效')).toBeVisible()
    await page.getByRole('button', { name: '提出修订' }).click()
    await page.getByLabel('研究目标').fill('只研究修订后的目标')
    await page.getByLabel('费用上限（美元）').fill('3')
    await page.getByRole('button', { name: '保存修订' }).click()
    const pending = page.getByRole('region', { name: '待应用修订' })
    await expect(pending).toContainText('待确认：扩大费用或权限')
    await expect(pending).toContainText('费用上限：1 → 3')
    await expect(pending).toContainText('研究目标')
    await expect(pending).toContainText('只研究修订后的目标')
    await pending.getByRole('button', { name: '确认扩大并应用' }).click()
    await expect(page.getByText(/约定 v2/)).toBeVisible({ timeout: 5000 })
    await page.getByText('历史版本（2）').click()
    const history = page.getByText('历史版本（2）').locator('..')
    await expect(history).toContainText('v1')
    await expect(history).toContainText('v2')
    await expect(history).toContainText(request)
    await expect(history).toContainText('只研究修订后的目标')
    const list = await (await page.request.get(server.address + '/api/private/delegations')).json()
    expect(list[0]).toMatchObject({
      state: 'Active',
      revision: 2,
      pending: null,
      terms: { goal: '只研究修订后的目标', budget: 3 },
    })
    expect(list[0].revisions).toHaveLength(2)
    expect(list[0].revisions[0].terms.goal).toBe(request)
  } finally {
    await server.stop()
  }
})
