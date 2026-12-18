import { test, expect, type Page } from '@playwright/test'
import { start, setup } from './fixture.js'
import { scriptedServer } from './model-fixture.js'

async function optionLabel(page: Page, fragment: string) {
  let label = ''
  await expect
    .poll(async () => {
      const options = await page
        .getByRole('combobox', { name: '引用对象' })
        .locator('option')
        .allTextContents()
      label = options.find((text) => text.includes(fragment)) ?? ''
      return label
    })
    .not.toBe('')
  return label
}

async function askHistory(page: Page, question: string) {
  await page.getByLabel('输入消息').fill(question)
  await page.getByRole('button', { name: '发送', exact: true }).click()
}

test('历史问答处理同名委托、否决建议、撤权资料与遗忘后重建', async ({ page }) => {
  const mock = await scriptedServer(() => undefined)
  mock.answer = '建议先采用 Pi Core，等故障恢复实验后再决定。'
  const server = await start('0', { AIDE_MODEL_BASE: mock.base })
  try {
    await setup(page, server.address)
    await page.getByLabel('模型名称').fill('test')
    await page.getByLabel('API 密钥').fill('test-secret')
    await page.getByText('验证并保存').click()
    await expect(page.getByText('已验证 · test')).toBeVisible()
    await page.getByRole('button', { name: '助手', exact: true }).click()

    for (const [source, origin] of [
      ['alpha@v1', crypto.randomUUID()],
      ['alpha@v2', crypto.randomUUID()],
    ] as const) {
      await page.request.post(server.address + '/api/private/chat', {
        headers: { origin: server.address },
        data: { id: origin, question: '请研究项目 ' + source + ' 的源码' },
      })
      const delegations = await (
        await page.request.get(server.address + '/api/private/delegations')
      ).json()
      const draft = delegations.find((item: any) => item.origin === origin)
      await page.request.post(
        server.address + '/api/private/delegations/' + draft.id + '/confirm',
        {
          headers: { origin: server.address },
          data: { ...draft.terms, goal: '分析工具调用', source, budget: 1 },
        },
      )
    }

    await askHistory(page, '怎么选型？')
    const advice = page
      .getByRole('article')
      .filter({ hasText: '建议先采用 Pi Core' })
    await expect(advice).toBeVisible()
    await advice.getByText('记录决定', { exact: true }).click()
    await advice.getByLabel('决定', { exact: true }).selectOption('rejected')
    await advice.getByLabel('决定说明').fill('实验后改用 Pi Durable')
    await advice.getByRole('button', { name: '保存决定' }).click()
    await expect(page.getByRole('status').filter({ hasText: '已记录决定' })).toBeVisible()
    // 保存后「记录决定」收起
    await expect(advice.getByRole('button', { name: '保存决定' })).toBeHidden()

    await page.getByLabel('启用历史提问').check()
    await page
      .getByRole('combobox', { name: '引用对象' })
      .selectOption({ label: await optionLabel(page, '消息 · 怎么选型？') })
    await page.getByLabel('时间范围').selectOption('compare')
    await askHistory(page, '这条建议现在被否决了吗？')
    await expect(page.getByText(/现在.*该建议已被否决/)).toBeVisible()
    const historyAnswer = page
      .getByRole('article')
      .filter({ hasText: '该建议已被否决' })
    await expect(historyAnswer.getByRole('button', { name: '定位原消息' }).first()).toBeVisible()
    // 证据卡片与引用对象都用中文类别，不出现 decision、memory、chat 这类原始写法
    const headers = await historyAnswer.locator('.evidence-header small').allInnerTexts()
    expect(headers.some((text) => text.startsWith('决定 · '))).toBe(true)
    expect(headers.join('\n')).not.toMatch(/decision|memory/)
    await page.getByLabel('启用历史提问').check()
    const options = await page.getByRole('combobox', { name: '引用对象' }).locator('option').allInnerTexts()
    expect(options.join('\n')).not.toMatch(/· (chat|task|proposal|clarify)\b/)
    expect(options.some((text) => /· 对话$/.test(text))).toBe(true)
    await page.getByRole('button', { name: '退出历史提问' }).click()

    await page.getByLabel('启用历史提问').check()
    await page.getByRole('combobox', { name: '引用对象' }).selectOption('')
    await page.getByLabel('时间范围').selectOption('now')
    await askHistory(page, '分析工具调用的约定是什么？')
    await expect(page.getByText(/找到 2 个同名或同样相关的委托/)).toBeVisible()
    await page
      .getByRole('button', { name: /选择 分析工具调用 · alpha@v1/ })
      .click()
    await expect(page.getByText(/当前 v1/).last()).toBeVisible()
    await expect(page.getByText(/项目与版本：alpha@v1/).last()).toBeVisible()

    const createdMaterial = await page.request.post(
      server.address + '/api/private/materials',
      {
        headers: { origin: server.address },
        data: {
          name: '私密笔记',
          text: '只出现在撤权资料里的 TOKEN_DO_NOT_LEAK',
          source: '粘贴',
          purpose: '历史测试',
          allowModel: true,
        },
      },
    )
    const { id: materialId } = await createdMaterial.json()
    const materials = await (
      await page.request.get(server.address + '/api/private/materials')
    ).json()
    const versionId = materials.find((item: any) => item.id === materialId).current.id
    await page.request.post(
      server.address + '/api/private/materials/versions/' + versionId + '/revoke',
      { headers: { origin: server.address }, data: {} },
    )

    await page.getByLabel('启用历史提问').check()
    await page
      .getByRole('combobox', { name: '引用对象' })
      .selectOption({ label: await optionLabel(page, '资料 私密笔记 v1') })
    await page.getByLabel('时间范围').selectOption('then')
    await askHistory(page, '资料里写了什么？')
    await expect(page.getByText(/已撤权或文件不可用/).last()).toBeVisible()
    await expect(page.getByText('TOKEN_DO_NOT_LEAK')).toHaveCount(0)

    const considered = await page.request.post(
      server.address + '/api/private/memories/consider',
      {
        headers: { origin: server.address },
        data: {
          text: '长期偏好：只关注 TOKEN_FORGOTTEN_HISTORY',
          quote: '以后我只关注 TOKEN_FORGOTTEN_HISTORY',
          source: 'user',
          scope: 'global',
        },
      },
    )
    const memory = (await considered.json()).memory
    await page.request.post(
      server.address + '/api/private/memories/' + memory.id + '/forget',
      { headers: { origin: server.address }, data: {} },
    )

    await page.getByLabel('启用历史提问').check()
    await page.getByRole('button', { name: '重建历史索引' }).click()
    await expect(
      page.getByRole('status').filter({ hasText: '历史索引已按当前授权重建' }),
    ).toBeVisible()
    await page.getByRole('combobox', { name: '引用对象' }).selectOption('')
    await page.getByLabel('时间范围').selectOption('now')
    await askHistory(page, 'TOKEN_FORGOTTEN_HISTORY')
    const gapAnswer = page.getByRole('region', { name: '历史回答' }).last()
    await expect(gapAnswer).toContainText('未找到可核对来源')
    await expect(gapAnswer).not.toContainText('TOKEN_FORGOTTEN_HISTORY')

    await page.reload()
    await expect(page.getByText(/该建议已被否决/).first()).toBeVisible()
  } finally {
    await server.stop()
    mock.close()
  }
})

test('原回答以代码块结尾时，历史回答里的结论仍显示在代码块外', async ({ page }) => {
  const mock = await scriptedServer(() => undefined)
  mock.answer = '### 建议\n\n先用薄适配层。\n\n```ts\nconst isolated = true\n```'
  const server = await start('0', { AIDE_MODEL_BASE: mock.base })
  try {
    await setup(page, server.address)
    await page.getByLabel('模型名称').fill('test')
    await page.getByLabel('API 密钥').fill('test-secret')
    await page.getByText('验证并保存').click()
    await expect(page.getByText('已验证 · test')).toBeVisible()
    await page.getByRole('button', { name: '助手', exact: true }).click()

    await askHistory(page, '要不要加适配层？')
    // 后面的历史回答会引用这段原文，原回答固定取第一轮
    const advice = page.getByRole('article').first()
    await expect(advice).toContainText('先用薄适配层')
    await expect(advice.locator('pre code')).toHaveText('const isolated = true')
    await advice.getByText('记录决定', { exact: true }).click()
    await advice.getByLabel('决定', { exact: true }).selectOption('rejected')
    await advice.getByLabel('决定说明').fill('改用独立服务')
    await advice.getByRole('button', { name: '保存决定' }).click()
    await expect(page.getByRole('status').filter({ hasText: '已记录决定' })).toBeVisible()

    const conclusions = {
      compare: '该建议已被否决，说明：改用独立服务',
      now: '该消息已被否决（说明：改用独立服务）',
      then: '不能据此认定为最终决定',
    } as const
    for (const [temporal, conclusion] of Object.entries(conclusions)) {
      await advice.getByRole('button', { name: '引用此消息' }).click()
      await page.getByLabel('时间范围').selectOption(temporal)
      await askHistory(page, '这条建议现在怎样了？' + temporal)
      const reply = page.getByRole('article').filter({ hasText: '这条建议现在怎样了？' + temporal })
      await expect(reply.locator('blockquote pre code')).toHaveText('const isolated = true')
      await expect(reply.locator('pre code').filter({ hasText: conclusion })).toHaveCount(0)
      await expect(reply.locator('p').filter({ hasText: conclusion }).first()).toBeVisible()
    }
  } finally {
    await server.stop()
    mock.close()
  }
})
