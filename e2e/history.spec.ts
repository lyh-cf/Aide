import { test, expect, type Page } from '@playwright/test'
import { start, setup } from './fixture.js'
import { scriptedServer } from './model-fixture.js'

async function ask(page: Page, question: string) {
  await page.getByLabel('输入消息').fill(question)
  await page.getByRole('button', { name: '发送', exact: true }).click()
}

test('自然语言历史回查通过真实模型调用 search_history，保留相关证据卡片且刷新后不丢失', async ({ page }) => {
  const mock = await scriptedServer((results) =>
    results.length ? undefined : { name: 'search_history', args: { query: '自行车' } },
  )
  mock.answer = '只查到你的通勤工具是自行车，没有购买门店的记录。'
  const server = await start('0', { AIDE_MODEL_BASE: mock.base })
  try {
    await setup(page, server.address)
    await page.getByLabel('模型名称').fill('test')
    await page.getByLabel('API 密钥').fill('test-secret')
    await page.getByText('验证并保存').click()
    await expect(page.getByText('已验证 · test')).toBeVisible()

    const text = '我的通勤工具是自行车'
    const stored = await page.request.post(server.address + '/api/private/memories/consider', {
      headers: { origin: server.address },
      data: { text, quote: text, source: 'user', scope: 'global' },
    })
    const memory = (await stored.json()).memory
    expect(memory.id).toBeTruthy()

    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await expect(page.getByLabel('启用历史提问')).toHaveCount(0)
    await ask(page, '请查一下我在哪家店买的自行车')
    await expect(page.getByText(mock.answer, { exact: true })).toBeVisible()
    expect(mock.requests).toHaveLength(2)

    const tool = JSON.parse(mock.requests[1]!).messages.find((m: { role: string }) => m.role === 'tool')
    expect(tool.content).toContain('对照用户原问题')
    expect(tool.content).toContain('没有直接依据')
    expect(tool.content).toContain(text)

    const turn = page.getByRole('article').filter({ hasText: '请查一下我在哪家店买的自行车' })
    await expect(turn.getByRole('region', { name: '历史回答' })).toContainText(text)
    await expect(turn).toContainText('相关记录未必包含你问的细节')

    await page.reload()
    await expect(page.getByRole('region', { name: '历史回答' })).toHaveCount(1)
    await expect(turn).toContainText(mock.answer)
  } finally {
    await server.stop()
    mock.close()
  }
})

test('历史工具只向模型提供允许处理的当前资料与有效记忆，撤权资料、仅本地资料与遗忘记忆均不外发', async ({ page }) => {
  const mock = await scriptedServer((results) =>
    results.length ? undefined : { name: 'search_history', args: { query: '松林公告' } },
  )
  mock.answer = '已核对当前授权范围内的松林公告。'
  const server = await start('0', { AIDE_MODEL_BASE: mock.base })
  try {
    await setup(page, server.address)
    await page.getByLabel('模型名称').fill('test')
    await page.getByLabel('API 密钥').fill('test-secret')
    await page.getByText('验证并保存').click()
    await expect(page.getByText('已验证 · test')).toBeVisible()

    const post = (path: string, data: object) =>
      page.request.post(server.address + '/api/private/' + path, {
        headers: { origin: server.address },
        data,
      })
    const material = (text: string, allowModel: boolean) => ({
      name: '合成资料',
      text,
      allowModel,
    })

    await post('materials', material('松林公告 LOCALONLY', false))
    const localMaterial = (await (await page.request.get(server.address + '/api/private/materials')).json())[0]
    const localMem = await post('memories/consider', {
      text: '松林公告 LOCALMEMORY',
      quote: '松林公告 LOCALMEMORY',
      scope: 'global',
      source: 'user',
      materialVersion: localMaterial.current.id,
    })
    expect((await localMem.json()).status).toBe('stored')

    const previous = await (await post('materials', material('松林公告 PREVIOUS', true))).json()
    const changed = await post(`materials/${previous.id}/model-access`, { allowModel: false })
    expect(changed.status()).toBe(201)

    const revokedMat = await (await post('materials', material('松林公告 REVOKED_SECRET', true))).json()
    await post(`materials/versions/${revokedMat.versionId}/revoke`, {})

    const forgotten = await (
      await post('memories/consider', {
        text: '松林公告 FORGOTTEN_SECRET',
        quote: '松林公告 FORGOTTEN_SECRET',
        scope: 'global',
        source: 'user',
      })
    ).json()
    await post(`memories/${forgotten.memory.id}/forget`, {})

    expect((await post('materials', material('松林公告 ALLOWED', true))).status()).toBe(201)

    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await ask(page, '请核对松林公告')
    await expect(page.getByText(mock.answer, { exact: true })).toBeVisible()
    expect(mock.requests).toHaveLength(2)
    const evidence = JSON.parse(mock.requests[1]!).messages.find((m: { role: string }) => m.role === 'tool').content
    expect(evidence).toContain('ALLOWED')
    expect(mock.requests.join('\n')).not.toMatch(/LOCALONLY|PREVIOUS|LOCALMEMORY|REVOKED_SECRET|FORGOTTEN_SECRET/)
  } finally {
    await server.stop()
    mock.close()
  }
})
