import { createServer } from 'node:http'
import { once } from 'node:events'
import { test, expect } from '@playwright/test'
import { setup, start } from './fixture.js'

test('获取模型只读、可筛选、显式验证；同址复用与换址隔离', async ({ page }) => {
  const server = await start()
  const seen: string[] = []
  const provider = createServer(async (req, res) => {
    seen.push(req.method + ' ' + req.url)
    if (req.headers.authorization !== 'Bearer test-catalog-secret')
      return res.writeHead(401).end('test-catalog-secret')
    if (req.url === '/v1/models')
      return res.end(
        JSON.stringify({
          data: [
            'org/chat:1',
            'other',
            'org/chat:1',
            'invalid id',
            'test-catalog-secret',
          ].map((id) => ({ id })),
        }),
      )
    if (req.url === '/v1/chat/completions')
      return res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'OK' } }],
        }),
      )
    res.writeHead(404).end()
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const addr = provider.address()
  if (!addr || typeof addr === 'string') throw Error()
  const base = 'http://127.0.0.1:' + addr.port
  try {
    await setup(page, server.address)
    const url = page.getByLabel('服务地址', { exact: true })
    const key = page.getByLabel('API 密钥', { exact: true })
    const get = page.getByRole('button', { name: '获取模型', exact: true })
    await url.fill(base + '/v1/chat/completions/')
    await key.fill('test-catalog-secret')
    expect(seen).toHaveLength(0)
    await expect(get).toBeEnabled({ timeout: 1500 })
    await get.click()
    const list = page.getByRole('combobox', { exact: true, name: '模型名称' })
    await expect(list.locator('option')).toHaveCount(3)
    await expect(list).toHaveValue('')
    await page.getByLabel('筛选模型', { exact: true }).fill('CHAT')
    await list.selectOption('org/chat:1')
    expect(seen).toEqual(['GET /v1/models'])
    const info = async () =>
      (await page.request.get(server.address + '/api/private/model')).json()
    expect((await info()).model).toBeNull()
    await page.getByRole('button', { exact: true, name: '验证并保存' }).click()
    await expect(page.getByText('已验证 · org/chat:1')).toBeVisible()
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await expect(key).toHaveValue('')
    await page.reload()
    await get.click()
    await expect(list).toHaveValue('org/chat:1')
    await list.selectOption('other')
    await page.getByLabel('筛选模型', { exact: true }).press('Enter')
    await expect(list).toHaveValue('other', { timeout: 1000 })
    await expect(page.getByText('尚未切换，仍在使用 org/chat:1')).toBeVisible()
    await page.getByRole('button', { exact: true, name: '恢复当前配置' }).click()
    await expect(page.getByLabel('模型名称', { exact: true })).toHaveValue('org/chat:1')
    await get.click()
    await expect(list).toHaveValue('org/chat:1')
    await key.fill('another-key')
    await expect(list).toHaveCount(0)
    await get.click()
    await expect(page.getByText(/密钥认证失败/)).toBeVisible()
    await url.fill(base + '/v2')
    await expect(key).toHaveValue('')
    await expect(get).toBeDisabled()
    const blocked = await page.request.post(
      server.address + '/api/private/model/list',
      {
        headers: { origin: server.address },
        data: { base: base + '/v2', key: '' },
      },
    )
    expect(blocked.status()).toBe(400)
    expect(seen).toHaveLength(5)
    await key.fill('test-catalog-secret')
    await get.click()
    await expect(page.getByText(/不支持列出模型/)).toBeVisible()
    await page.getByLabel('模型名称', { exact: true }).fill('custom')
    expect((await info()).model).toBe('org/chat:1')
    expect(server.logs()).not.toContain('test-catalog-secret')
  } finally {
    provider.closeAllConnections()
    provider.close()
    await server.stop()
  }
})

test('首次配置在手机首屏可找到，诊断按需加载，设置目录可定位', async ({
  page,
}) => {
  const server = await start()
  const calls: string[] = []
  page.on('request', (r) => {
    if (r.url().endsWith('/api/private/diagnostics')) calls.push(r.url())
  })
  try {
    await page.setViewportSize({ width: 390, height: 730 })
    await setup(page, server.address)
    await expect(page.getByLabel('模型名称', { exact: true })).toBeInViewport({
      ratio: 1,
      timeout: 1500,
    })
    await page.getByRole('button', { name: '联网搜索', exact: true }).click()
    await expect(page.getByLabel('Tavily 搜索密钥', { exact: true })).toBeInViewport()
    expect(calls).toHaveLength(0)
    await page.getByRole('button', { name: '诊断', exact: true }).click()
    await expect(page.getByText('执行尝试与用量')).toBeVisible()
    expect(calls).toHaveLength(1)
    const diagnostics = page.locator('#settings-diagnostics')
    for (const label of [
      '提示缓存命中率', '收件箱', '发件箱', '重试积压 0', '核心记忆', '情景记忆',
      'WAL', '待结算沙盒 0', '历史继承', '巡检连续失败 0',
    ]) {
      await expect(diagnostics).toContainText(label)
    }
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 730 })
      for (const colorScheme of ['dark', 'light'] as const) {
        await page.emulateMedia({ colorScheme })
        await expect(diagnostics.getByText(/巡检连续失败 0/)).toBeVisible()
        expect(await diagnostics.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
        expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0)
      }
    }
    await page.getByRole('button', { name: '连接模型', exact: true }).click()
    await expect(page.getByLabel('服务地址', { exact: true })).toBeInViewport({ ratio: 1 })
  } finally {
    await server.stop()
  }
})

test('列表为空、格式异常、重定向和迟到答复不覆盖新地址或阻断手填', async ({
  page,
}) => {
  const server = await start()
  let finish = () => {}
  const wait = new Promise<void>((resolve) => {
    finish = resolve
  })
  let started = () => {}
  const slow = new Promise<void>((resolve) => {
    started = resolve
  })
  const requests: string[] = []
  const provider = createServer(async (req, res) => {
    requests.push(req.url ?? '')
    switch (req.url) {
      case '/empty/models':
        return res.end('{"data":[]}')
      case '/bad/models':
        return res.end('not-json')
      case '/redirect/models':
        return res.writeHead(302, { location: '/wrong' }).end()
      case '/slow/models':
        started()
        await wait
        return res.end('{"data":[{"id":"obsolete"}]}')
      case '/valid/models':
        return res.end('{"data":[{"id":"current"}]}')
      default:
        res.writeHead(404).end()
    }
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const addr = provider.address()
  if (!addr || typeof addr === 'string') throw Error()
  try {
    await setup(page, server.address)
    const load = async (path: string) => {
      await page
        .getByLabel('服务地址', { exact: true })
        .fill('http://127.0.0.1:' + addr.port + '/' + path)
      await page.getByLabel('API 密钥', { exact: true }).fill('fixture-secret')
      await page.getByRole('button', { name: '获取模型', exact: true }).click()
    }
    for (const path of ['empty', 'bad', 'redirect']) {
      await load(path)
      await expect(page.getByRole('alert')).toContainText('手动填写')
      await page.getByLabel('模型名称', { exact: true }).fill('fallback')
    }
    expect(requests).not.toContain('/wrong')
    await load('slow')
    await slow
    await load('valid')
    const select = page.getByRole('combobox', { exact: true, name: '模型名称' })
    await select.selectOption('current')
    finish()
    await page.getByRole('button', { exact: true, name: '手动输入 ID' }).click()
    await expect(page.getByLabel('模型名称', { exact: true })).toHaveValue('current')
    await page.getByRole('button', { exact: true, name: '从列表选择' }).click()
    await expect(select).toHaveValue('current')
    await expect(select).not.toContainText('obsolete')
  } finally {
    finish()
    provider.closeAllConnections()
    provider.close()
    await server.stop()
  }
})
