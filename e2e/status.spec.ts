import { start, setup, password } from './fixture.js'
import { test, expect } from '@playwright/test'
import { writeFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
test('本机服务连得上时页面不显示连接状态', async ({ page }) => {
  const server = await start()
  try {
    expect(new URL(server.address).hostname).toBe('127.0.0.1')
    const checked = page.waitForResponse((r) => r.url().endsWith('/api/status') && r.ok())
    await page.goto(server.address)
    await checked
    await expect(page.locator('.service-status-wrap')).toBeEmpty()
    await expect(page.getByText('服务在线')).toHaveCount(0)
  } finally {
    await server.stop()
  }
})

test('停服后原页面提示断线，重启后可立即重查', async ({ page }) => {
  let server = await start()
  try {
    await page.goto(server.address)
    const status = page.locator('.service-status-wrap')
    await expect(page.getByLabel('密码', { exact: true }).first()).toBeVisible()
    await expect(status).toBeEmpty()
    await server.stop()
    await expect(status).toContainText('连接失败')
    server = await start(new URL(server.address).port)
    await page.getByRole('button', { exact: true, name: '重新连接' }).click()
    await expect(status).toBeEmpty()
  } finally {
    await server.stop()
  }
})

test('初始化后设置自己的助手，保存反馈就近可见且刷新仍然保留', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByLabel('助手名称', { exact: true }).fill('   ')
    await page.getByRole('button', { exact: true, name: '保存资料' }).click()
    await expect(page.getByText(/请填写助手名称/)).toBeVisible()
    await page.getByLabel('助手名称', { exact: true }).fill('栗子')
    await page.getByRole('combobox', { name: '头像', exact: true }).selectOption('🌰')
    await page.getByLabel('如何称呼我', { exact: true }).fill('小林')
    await page.getByRole('button', { exact: true, name: '保存资料' }).click()
    const saved = page.getByText('资料已保存')
    await expect(saved).toBeVisible()
    const box = await saved.boundingBox()
    expect(box).not.toBeNull()
    expect(box!.y).toBeGreaterThanOrEqual(0)
    expect(box!.y + box!.height).toBeLessThanOrEqual(900)
    await page.reload()
    await expect(page.getByLabel('助手名称', { exact: true })).toHaveValue('栗子')
    await expect(page.getByRole('combobox', { name: '头像', exact: true })).toHaveValue('🌰')
    await expect(page.getByLabel('如何称呼我', { exact: true })).toHaveValue('小林')
  } finally {
    await server.stop()
  }
})

test('不能覆盖账户，登出后旧会话失效，只有正确密码可以重新登录', async ({
  page,
}) => {
  const server = await start()
  const headers = { origin: server.address }
  try {
    await setup(page, server.address)
    const duplicate = await page.request.post(server.address + '/api/setup', {
      headers,
      data: { password: 'another-secret-123' },
    })
    expect(duplicate.status()).toBe(409)
    const old = (await page.context().cookies()).find((c) => c.name === 'aide')!
    expect(old.httpOnly).toBe(true)
    await page.getByRole('button', { name: '退出登录', exact: true }).click({ timeout: 1500 })
    await expect(page.getByLabel('密码', { exact: true })).toBeVisible()
    const stale = await page.request.post(
      server.address + '/api/private/profile',
      { headers: { ...headers, cookie: 'aide=' + old.value }, data: {} },
    )
    expect(stale.status()).toBe(401)
    await page.getByLabel('密码', { exact: true }).fill('another-secret-123')
    await page.getByRole('button', { exact: true, name: '登录' }).click()
    await expect(page.getByText('密码不正确')).toBeVisible()
    await page.getByLabel('密码', { exact: true }).fill(password)
    await page.getByRole('button', { exact: true, name: '登录' }).click()
    await expect(page.getByLabel('助手名称', { exact: true })).toBeVisible()
  } finally {
    await server.stop()
  }
})

import { createServer } from 'node:http'
test('仅主动验证时发送固定文本，认证失败后修正配置，密钥不回显', async ({
  page,
}) => {
  const requests: string[] = []
  const provider = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(body)
    if (req.headers.authorization === 'Bearer timeout-secret') return
    if (req.headers.authorization !== 'Bearer local-secret') {
      res.writeHead(401)
      res.end('wrong-secret')
      return
    }
    res.end(
      JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'OK' } }],
      }),
    )
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const address = provider.address()
  if (!address || typeof address === 'string') throw Error('mock server')
  const server = await start('0', {
    AIDE_MODEL_BASE: 'http://127.0.0.1:' + address.port + '/v1',
    AIDE_MODEL_TIMEOUT: '400',
  })
  try {
    const returned: string[] = []
    page.on('response', async (response) => {
      if (response.url().includes('/api/'))
        returned.push(await response.text().catch(() => ''))
    })
    await setup(page, server.address)
    await page.getByLabel('模型名称', { exact: true }).fill('sample', { timeout: 1500 })
    await page.getByLabel('API 密钥', { exact: true }).fill('wrong-secret')
    expect(requests).toHaveLength(0)
    await page.getByRole('button', { name: '验证并保存', exact: true }).click()
    await expect(page.getByText('认证失败，请更换密钥')).toBeVisible()
    await page.getByLabel('API 密钥', { exact: true }).fill('timeout-secret')
    await page.getByRole('button', { name: '验证并保存', exact: true }).click()
    await expect(page.getByText('连接超时，请稍后重试')).toBeVisible()
    await page.getByLabel('API 密钥', { exact: true }).fill('local-secret')
    await page.getByRole('button', { name: '验证并保存', exact: true }).click()
    await expect(page.getByText('已验证 · sample')).toBeVisible()
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.reload()
    await expect(page.getByText('已验证 · sample')).toBeVisible()
    await expect(page.getByLabel('API 密钥', { exact: true })).toHaveValue('')
    expect(requests).toHaveLength(3)
    for (const raw of requests)
      expect(JSON.parse(raw)).toEqual({
        model: 'sample',
        messages: [{ role: 'user', content: 'Reply OK' }],
      })
    expect(returned.join('')).not.toContain('-secret')
    expect(server.logs()).not.toContain('-secret')
    expect(statSync(join(server.dir, 'model.secret')).mode & 0o777).toBe(0o600)
  } finally {
    await server.stop()
    provider.closeAllConnections()
    provider.close()
  }
})

test('损坏的密钥文件不会把内容写入日志，用户可重新配置', async ({ page }) => {
  const server = await start()
  try {
    writeFileSync(join(server.dir, 'model.secret'), 'invalid-secret-json')
    await setup(page, server.address)
    await expect(page.getByText('尚未连接')).toBeVisible({ timeout: 1500 })
    expect(server.logs()).not.toContain('invalid-secret')
  } finally {
    await server.stop()
  }
})

test('用户可在网页自定义和切换模型服务地址，同地址切模型可复用密钥且换地址须重填密钥', async ({
  page,
}) => {
  const seenA: { auth: string; model: string }[] = []
  const seenB: { auth: string; model: string }[] = []
  const makeProvider = (
    bucket: { auth: string; model: string }[],
    expectedSecret: string,
  ) =>
    createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      const parsed = JSON.parse(body || '{}')
      bucket.push({
        auth: String(req.headers.authorization ?? ''),
        model: String(parsed.model ?? ''),
      })
      if (req.headers.authorization !== 'Bearer ' + expectedSecret) {
        res.writeHead(401)
        res.end('unauthorized')
        return
      }
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'OK' } }],
        }),
      )
    })
  const providerA = makeProvider(seenA, 'secret-a')
  const providerB = makeProvider(seenB, 'secret-b')
  providerA.listen(0, '127.0.0.1')
  providerB.listen(0, '127.0.0.1')
  await Promise.all([once(providerA, 'listening'), once(providerB, 'listening')])
  const addrA = providerA.address()
  const addrB = providerB.address()
  if (!addrA || typeof addrA === 'string' || !addrB || typeof addrB === 'string')
    throw Error('mock provider')
  const baseA = `http://127.0.0.1:${addrA.port}/v1`
  const baseB = `http://127.0.0.1:${addrB.port}/v1`

  // 不设置 AIDE_MODEL_BASE，完全由用户在界面上配置服务地址
  const server = await start()
  try {
    await setup(page, server.address)
    await expect(page.getByLabel('服务地址', { exact: true })).toHaveValue('https://api.openai.com/v1')

    await page.getByLabel('服务地址', { exact: true }).fill('http://external.example.com/v1')
    await page.getByLabel('模型名称', { exact: true }).fill('model-a1')
    await page.getByLabel('API 密钥', { exact: true }).fill('secret-a')
    await page.getByRole('button', { exact: true, name: '验证并保存' }).click()
    await expect(page.getByText(/服务地址无效/)).toBeVisible()

    // 支持用户粘贴完整 /chat/completions 地址并自动规范化
    await page.getByLabel('服务地址', { exact: true }).fill(baseA + '/chat/completions/')
    await page.getByLabel('模型名称', { exact: true }).fill('model-a1')
    await page.getByLabel('API 密钥', { exact: true }).fill('secret-a')
    await page.getByRole('button', { exact: true, name: '验证并保存' }).click()
    await expect(page.getByText('已验证 · model-a1')).toBeVisible()
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await expect(page.getByLabel('服务地址', { exact: true })).toHaveValue(baseA)
    await expect(page.getByLabel('API 密钥', { exact: true })).toHaveValue('')

    // 同一服务地址下切换模型，无需重复粘贴密钥
    await page.getByLabel('模型名称', { exact: true }).fill('model-a2')
    await page.getByRole('button', { exact: true, name: '验证并保存' }).click()
    await expect(page.getByText('已验证 · model-a2')).toBeVisible()
    expect(seenA).toEqual([
      { auth: 'Bearer secret-a', model: 'model-a1' },
      { auth: 'Bearer secret-a', model: 'model-a2' },
    ])

    // 切换到另一个服务地址后，必须提供新密钥，旧密钥绝不发送到新地址
    await page.getByLabel('服务地址', { exact: true }).fill(baseB)
    await page.getByLabel('模型名称', { exact: true }).fill('model-b1')
    await page.getByLabel('API 密钥', { exact: true }).fill('secret-b')
    await page.getByRole('button', { exact: true, name: '验证并保存' }).click()
    await expect(page.getByText('已验证 · model-b1')).toBeVisible()
    expect(seenB).toEqual([{ auth: 'Bearer secret-b', model: 'model-b1' }])

    await page.reload()
    await expect(page.getByLabel('服务地址', { exact: true })).toHaveValue(baseB)
    await expect(page.getByText('已验证 · model-b1')).toBeVisible()
  } finally {
    await server.stop()
    providerA.closeAllConnections()
    providerA.close()
    providerB.closeAllConnections()
    providerB.close()
  }
})
