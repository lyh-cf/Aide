import { test, expect, type Page } from '@playwright/test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { start, setup } from './fixture.js'
import { scriptedServer } from './model-fixture.js'

async function model(page: Page) {
  await page.getByLabel('模型名称').fill('test')
  await page.getByLabel('API 密钥').fill('test-secret')
  await page.getByText('验证并保存').click()
  await expect(page.getByText('已验证 · test')).toBeVisible()
}

async function delegation(page: Page, address: string, question: string) {
  const origin = crypto.randomUUID()
  await page.request.post(address + '/api/private/chat', {
    headers: { origin: address },
    data: { id: origin, question },
  })
  const list = await (await page.request.get(address + '/api/private/delegations')).json()
  const draft = list.find((item: any) => item.origin === origin)
  const terms = { ...draft.terms, source: 'watch@1', budget: 2 }
  await page.request.post(address + '/api/private/delegations/' + draft.id + '/confirm', {
    headers: { origin: address },
    data: terms,
  })
  return draft.id
}

test('版本列表分页或条目损坏时保留旧版本并接收确定新增，完整空列表才能确认移除', async ({ page }) => {
  const original = { id: 1, tag_name: '初始版本' }
  const added = { id: 2, tag_name: '新增版本' }
  let records: unknown[] = [original]
  let paged = false
  const paths: string[] = []
  const source = createServer((req, res) => {
    paths.push(req.url ?? '')
    res.setHeader('content-type', 'application/json')
    if (paged) res.setHeader('link', '</releases?page=2>; rel="next"')
    res.end(JSON.stringify(records))
  })
  source.listen(0, '127.0.0.1')
  await once(source, 'listening')
  const address = source.address()
  if (!address || typeof address === 'string') throw Error()
  const server = await start('0', { AIDE_TEST_ALLOW_PRIVATE_OBSERVATION_SOURCES: '1' })
  try {
    await setup(page, server.address)
    const id = await delegation(page, server.address, '请研究项目 watch 的源码')
    await page.getByRole('button', { name: '助手', exact: true }).click()
    await page.getByText('持续观察来源').click()
    await page.getByLabel('来源类型').selectOption('releases')
    await page.getByLabel('来源名称').fill('合成发布')
    await page.getByLabel('来源地址').fill(`http://127.0.0.1:${address.port}/releases`)
    await page.getByRole('button', { name: '添加来源' }).click()
    const panel = page.getByRole('region', { name: '观察来源 合成发布' })
    await expect(panel).toBeVisible()
    async function check() {
      const result = page.waitForResponse((r) => r.url().endsWith(`/observations/${id}/check`), { timeout: 5000 })
      await page.getByRole('button', { name: '立即检查来源' }).click()
      expect((await result).status()).toBe(200)
      const snapshot = await page.request.get(server.address + '/api/private/observations/' + id)
      return (await snapshot.json()).changes.map((c: { kind: string; title: string }) => [c.kind, c.title])
    }
    expect(await check()).toEqual([])
    await expect(panel).toContainText('覆盖：完整')
    records = [added]
    paged = true
    const onlyNew = [['new', '新增版本']]
    expect(await check()).toEqual(onlyNew)
    expect(await check()).toEqual(onlyNew)
    await expect(panel).toContainText('覆盖：部分 · 对象 2')
    await expect(panel).toContainText('来源还有其他分页')
    await expect(panel).not.toContainText('本次未变')
    await page.reload()
    await page.getByRole('button', { name: '我的委托', exact: true }).click()
    await page.getByText('持续观察来源').click()
    await expect(panel).toContainText('来源还有其他分页。未看到的条目保留原状态。')
    paged = false
    records = [added, { id: 1 }]
    expect(await check()).toEqual(onlyNew)
    await expect(panel).toContainText('1 条记录无法核实')
    records = [original, added]
    expect(await check()).toEqual(onlyNew)
    await expect(panel).toContainText('覆盖：完整')
    await expect(panel).not.toContainText('无法核实')
    records = []
    expect(await check()).toContainEqual(['missing', '初始版本'])
    expect(await check()).toContainEqual(['removed', '初始版本'])
    expect(paths).toEqual(Array(7).fill('/releases'))
  } finally {
    await server.stop()
    source.closeAllConnections()
    source.close()
  }
})

test('来源响应超限时关闭未结束的连接，页面保留基准并显示重试时间', async ({ page }) => {
  let oversized = false
  let closed = false
  const source = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json')
    if (!oversized) return res.end(JSON.stringify([{ id: 1, tag_name: '首版' }]))
    res.on('close', () => { closed = true })
    res.write('[]')
    res.write(' '.repeat(8 * 1024 * 1024))
  })
  source.listen(0, '127.0.0.1')
  await once(source, 'listening')
  const address = source.address()
  if (!address || typeof address === 'string') throw Error()
  const server = await start('0', { AIDE_TEST_ALLOW_PRIVATE_OBSERVATION_SOURCES: '1' })
  try {
    await setup(page, server.address)
    const id = await delegation(page, server.address, '请研究项目 limits 的源码')
    await page.getByRole('button', { name: '助手', exact: true }).click()
    await page.getByText('持续观察来源').click()
    await page.getByLabel('来源类型').selectOption('releases')
    await page.getByLabel('来源名称').fill('合成大列表')
    await page.getByLabel('来源地址').fill(`http://127.0.0.1:${address.port}/releases`)
    await page.getByRole('button', { name: '添加来源' }).click()
    const panel = page.getByRole('region', { name: '观察来源 合成大列表' })
    await expect(panel).toBeVisible()
    const check = page.getByRole('button', { name: '立即检查来源' })
    await check.click()
    await expect(panel).toContainText('覆盖：完整 · 对象 1')
    oversized = true
    await check.click()
    await expect.poll(() => closed, { timeout: 4000 }).toBe(true)
    await expect(panel).toContainText('来源响应超过 8 MiB')
    await expect(panel).toContainText('覆盖：失败 · 对象 1')
    const overview = await page.request.get(server.address + '/api/private/observations/' + id)
    const [state] = (await overview.json()).sources
    expect(state.nextAttempt).toBe(state.lastChecked + 60000)
    const retry = await page.evaluate((ms: number) => {
      const date = new Date(ms)
      const pad = (n: number) => String(n).padStart(2, '0')
      return `${date.getFullYear()}/${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }, state.nextAttempt)
    await expect(panel).toContainText('下次重试 ' + retry)
    await expect(page.locator('.observation-change')).toHaveCount(0)
  } finally {
    source.closeAllConnections()
    source.close()
    await server.stop()
  }
})

test('招聘来源配置、匹配、单项拒绝与采集失败保留上次结果', async ({ page }) => {
  let fail = false
  const source = createServer((_req, res) => {
    if (fail) {
      res.writeHead(503)
      res.end('unavailable')
      return
    }
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        jobs: [
          {
            id: 101,
            title: 'Development Engineer',
            location: { name: '上海' },
            absolute_url: 'https://example.test/jobs/101',
            content: 'TypeScript Agent runtime',
            updated_at: '2026-12-16T00:00:00Z',
          },
          {
            id: 102,
            title: 'Development Engineer',
            location: { name: '北京' },
            absolute_url: 'https://example.test/jobs/102',
            content: 'TypeScript Agent runtime',
            updated_at: '2026-12-16T00:00:00Z',
          },
        ],
        meta: { total: 2 },
      }),
    )
  })
  source.listen(0, '127.0.0.1')
  await once(source, 'listening')
  const address = source.address()
  if (!address || typeof address === 'string') throw Error()
  const mock = await scriptedServer(() => undefined)
  const server = await start('0', {
    AIDE_MODEL_BASE: mock.base,
    AIDE_TEST_ALLOW_PRIVATE_OBSERVATION_SOURCES: '1',
  })
  try {
    await setup(page, server.address)
    await model(page)
    const material = await page.request.post(server.address + '/api/private/materials', {
      headers: { origin: server.address },
      data: {
        name: '简历',
        text: 'TOKEN_RESUME_ONLY TypeScript Agent runtime',
        source: '粘贴',
        purpose: '求职',
        allowModel: true,
      },
    })
    expect(material.ok()).toBeTruthy()
    await delegation(page, server.address, '请研究项目 jobs 的源码')
    await page.getByRole('button', { name: '助手', exact: true }).click()
    await page.getByText('持续观察来源').click()
    await page.getByLabel('来源类型').selectOption('jobs')
    await page.getByLabel('来源地址').fill(`http://127.0.0.1:${address.port}/jobs`)
    await page.getByLabel('来源名称').fill('Example 招聘')
    await page.getByLabel('首次行为').selectOption('baseline')
    await page.getByLabel('通知策略').selectOption('manual')
    await page.getByRole('button', { name: '添加来源' }).click()
    await expect(page.getByText(/来源已配置|来源配置失败/)).toBeVisible()
    await expect(page.getByLabel('来源地址')).toHaveValue('')
    await expect(page.getByLabel('来源名称')).toHaveValue('')
    await expect(page.getByRole('button', { name: '立即检查来源' })).toBeVisible()
    await page.getByRole('button', { name: '立即检查来源' }).click()
    await expect(page.getByText(/覆盖：完整/)).toBeVisible()
    await expect(page.getByText(/TOKEN_RESUME_ONLY/)).toHaveCount(0)

    await page.getByText(/岗位匹配结果/).click()
    await page.getByLabel('岗位城市').fill('上海')
    await page.getByLabel('岗位方向').fill('Development')
    await page.getByRole('button', { name: '保存匹配条件' }).click()
    await expect(page.getByText('匹配条件已保存')).toBeVisible()
    await page.getByRole('button', { name: '重新匹配' }).click()
    const shanghai = page.getByRole('region', { name: '岗位匹配 Development Engineer' }).filter({ hasText: '上海' })
    const beijing = page.getByRole('region', { name: '岗位匹配 Development Engineer' }).filter({ hasText: '北京' })
    await expect(shanghai).toContainText('匹配依据')
    await expect(beijing).toContainText('缺口')
    await shanghai.getByRole('button', { name: '不感兴趣' }).click()
    await expect(page.getByRole('status').filter({ hasText: '已标记这个岗位不感兴趣' })).toBeVisible()
    await expect(shanghai).toContainText('不匹配')

    fail = true
    await page.getByRole('button', { name: '立即检查来源' }).click()
    await expect(page.getByText(/覆盖：失败/)).toBeVisible()
    await expect(shanghai).toBeVisible()
    await expect(beijing).toBeVisible()
  } finally {
    await server.stop()
    mock.close()
    source.close()
    source.closeAllConnections()
  }
})

test('从报告结论建立追踪，收到重要更新后从通知发起后续研究', async ({ page }) => {
  const mock = await scriptedServer()
  mock.answer =
    '原结论：采用 Pi Core。\n[应用] alpha.ts:2 appCall 原结论\n[SDK] sdk.ts:1 runAgentLoop SDK 结论'
  let releases = [
    {
      id: 1,
      tag_name: 'v1.0.0',
      body: '文档修正，不影响设计。',
      html_url: 'https://example.test/releases/1',
      published_at: '2026-12-15T00:00:00Z',
    },
  ]
  const source = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(releases))
  })
  source.listen(0, '127.0.0.1')
  await once(source, 'listening')
  const address = source.address()
  if (!address || typeof address === 'string') throw Error()
  const server = await start('0', {
    AIDE_MODEL_BASE: mock.base,
    AIDE_CALL_MAX_USD: '0.20',
    AIDE_TEST_ALLOW_PRIVATE_OBSERVATION_SOURCES: '1',
  })
  try {
    await setup(page, server.address)
    await model(page)
    // Verify immediate delivery independently of the host clock.
    await page.getByText('站内通知', { exact: true }).click()
    await page.getByText('免打扰与摘要合并设置').click()
    await page.getByLabel('免打扰开始').fill('00:00')
    await page.getByLabel('免打扰结束').fill('00:00')
    await page.getByRole('button', { name: '保存通知设置' }).click()
    await page.getByText('通知设置已保存').waitFor()
    await page.getByText('站内通知', { exact: true }).click()
    const reportDelegation = await delegation(page, server.address, '请研究源码里的 Agent Loop')
    const modelInfo = await (await page.request.get(server.address + '/api/private/model')).json()
    for (const [name, text] of [
      ['package-lock.json', '{"version":"1.0.0","entry":"ENTRY=alpha.ts"}'],
      ['alpha.ts', 'import {runAgentLoop} from "sdk" // ENTRY=sdk.ts\nexport function appCall(){}'],
      ['sdk.ts', 'export function runAgentLoop(){ executeTool() }'],
    ] as const)
      expect(
        (
          await page.request.post(server.address + '/api/private/resources', {
            headers: { origin: server.address },
            data: {
              delegation: reportDelegation,
              scope: 'once',
              model: true,
              recipient: modelInfo,
              file: { name, text },
            },
          })
        ).ok(),
      ).toBeTruthy()
    const resources = await (
      await page.request.get(server.address + '/api/private/resources/' + reportDelegation)
    ).json()
    await page.request.post(server.address + '/api/private/research/' + reportDelegation, {
      headers: { origin: server.address },
      data: { ids: resources.map((item: any) => item.id) },
    })
    let reportId = ''
    await expect
      .poll(
        async () => {
          const status = await (
            await page.request.get(server.address + '/api/private/research/' + reportDelegation)
          ).json()
          reportId = status.versions?.[0]?.id ?? ''
          return status.acceptance?.status
        },
        { timeout: 10000 },
      )
      .toBe('complete')

    await page.getByRole('button', { name: '助手', exact: true }).click()
    await page.getByText('持续观察来源').click()
    await page.getByLabel('来源类型').selectOption('releases')
    await page.getByLabel('来源地址').fill(`http://127.0.0.1:${address.port}/releases`)
    await page.getByLabel('来源名称').fill('Runtime releases')
    await page.getByLabel('首次行为').selectOption('baseline')
    await page.getByLabel('通知策略').selectOption('manual')
    await page.getByRole('button', { name: '添加来源' }).click()
    await expect(page.getByText(/来源已配置|来源配置失败/)).toBeVisible()
    await page.getByRole('button', { name: '立即检查来源' }).click()
    await expect(page.getByText(/覆盖：完整/)).toBeVisible()

    await page.getByText(/报告影响追踪/).click()
    await page.getByLabel('需要守住的原结论').fill('采用 Pi Core')
    await page.getByLabel('关注词').fill('breaking change')
    await page.getByRole('button', { name: '以后影响这个设计再告诉我' }).click()
    await expect(page.getByText(/已建立报告影响追踪.*每天 09:00/)).toBeVisible()
    const tracked = (
      await (await page.request.get(server.address + '/api/private/delegations')).json()
    ).find((item: any) => item.id === reportDelegation)
    expect(tracked.schedule).toMatchObject({
      purpose: 'track',
      kind: 'calendar',
      timeOfDay: '09:00',
      status: 'active',
    })
    expect(tracked.schedule.nextRun).toBeGreaterThan(Date.now())

    releases = [
      ...releases,
      {
        id: 2,
        tag_name: 'v2.0.0 breaking change',
        body: 'breaking change 改变运行循环。',
        html_url: 'https://example.test/releases/2',
        published_at: '2026-12-16T00:00:00Z',
      },
    ]
    await page.getByRole('button', { name: '立即检查来源' }).click()
    await expect(page.getByText('已检查来源')).toBeVisible()
    await page.getByText('站内通知', { exact: true }).click()
    const notice = page.getByRole('region', { name: '站内通知项' }).filter({ hasText: '可能影响旧结论' })
    await expect(notice).toBeVisible()
    await expect(notice).toContainText('采用 Pi Core')
    await expect(notice).toContainText('v2.0.0 breaking change')
    await notice.getByRole('button', { name: '继续研究' }).click()
    await expect(page.getByText('已创建后续研究草稿')).toBeVisible()
    await expect(page.getByLabel('研究目标')).toHaveValue(/采用 Pi Core/)
    await expect(page.getByLabel('研究目标')).toHaveValue(/v2\.0\.0 breaking change/)
    await expect(page.getByText('已创建后续研究草稿')).toHaveCount(0, { timeout: 8000 })
    expect(reportId).toBeTruthy()
  } finally {
    await server.stop()
    mock.close()
    source.close()
    source.closeAllConnections()
  }
})
