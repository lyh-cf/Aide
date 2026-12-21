import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { expect, test } from '@playwright/test'
import { password, setup, start } from './fixture.js'

function chunk(res: ServerResponse, text: string, done = false) {
  res.write(
    'data: ' +
      JSON.stringify({
        choices: [
          {
            index: 0,
            delta: { content: text },
            finish_reason: done ? 'stop' : null,
          },
        ],
      }) +
      '\n\n',
  )
  if (done) res.end('data: [DONE]\n\n')
}

async function withMockChat(
  page: import('@playwright/test').Page,
  respond: (res: ServerResponse, n: number) => Promise<void> | void,
  options: { status?: (n: number) => number } = {},
) {
  let calls = 0
  const provider = createServer(async (req, res) => {
    let body = ''
    for await (const part of req) body += part
    const input = JSON.parse(body)
    if (!input.stream) {
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'OK' } }],
        }),
      )
      return
    }
    calls += 1
    const status = options.status?.(calls) ?? 200
    if (status !== 200) {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Invalid token (request id: 7)', type: 'new_api_error' } }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    await respond(res, calls)
  })
  provider.listen(0, '127.0.0.1')
  await once(provider, 'listening')
  const address = provider.address()
  if (!address || typeof address === 'string') throw Error('mock server')
  const server = await start('0', {
    AIDE_MODEL_BASE: 'http://127.0.0.1:' + address.port + '/v1',
  })
  const close = async () => {
    await server.stop()
    provider.closeAllConnections()
    provider.close()
  }
  try {
    await setup(page, server.address)
    await page.getByLabel('模型名称', { exact: true }).fill('sample')
    await page.getByLabel('API 密钥', { exact: true }).fill('test-secret')
    await page.getByRole('button', { exact: true, name: '验证并保存' }).click()
    await expect(page.getByText('已验证 · sample')).toBeVisible()
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await page.getByLabel('输入消息', { exact: true }).waitFor()
  } catch (error) {
    await close()
    throw error
  }
  return { calls: () => calls, close, address: server.address }
}

/** 在用户发起提交之前固定会话轮询的返回，确保会话失效由这次提交发现，而不是被 2 秒轮询抢先切回登录页。 */
async function freezeSession(page: import('@playwright/test').Page, address: string) {
  const snapshot = await (await page.request.get(address + '/api/session')).text()
  let frozen = true
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes('/api/private/')) frozen = false
  })
  await page.route('**/api/session', (route) =>
    frozen
      ? route.fulfill({ status: 200, contentType: 'application/json', body: snapshot })
      : route.continue(),
  )
}

test('全空白密码在前端被拒绝且不初始化账户', async ({ page }) => {
  const server = await start()
  try {
    let setupRequests = 0
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/api/setup'))
        setupRequests += 1
    })
    await page.goto(server.address)
    await page.getByLabel('密码', { exact: true }).fill(' '.repeat(12))
    await page.getByRole('button', { exact: true, name: '创建账户' }).click()
    await expect(page.getByRole('alert')).toHaveText('密码不能只有空白字符')
    expect(setupRequests).toBe(0)
    const session = await (
      await page.request.get(server.address + '/api/session')
    ).json()
    expect(session.initialized).toBe(false)
    await page.getByLabel('密码', { exact: true }).fill(password)
    await page.getByRole('button', { exact: true, name: '创建账户' }).click()
    await expect(page.getByLabel('助手名称', { exact: true })).toBeVisible()
  } finally {
    await server.stop()
  }
})

test('带 charset 参数的 JSON 写请求可用', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    const status = await page.evaluate(async (body) => {
      return (
        await fetch('/api/private/profile', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify(body),
        })
      ).status
    }, { name: '栗子', avatar: '🌰', nickname: '小林' })
    expect(status).toBe(204)
    await page.reload()
    await expect(page.getByLabel('助手名称', { exact: true })).toHaveValue('栗子')
    // 不带回答要求的提交（例如尚未刷新的旧页面）不会清空已保存的回答要求
    const post = (body: object) =>
      page.evaluate(async (data) => (await fetch('/api/private/profile', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })).status, body)
    expect(await post({ name: '栗子', avatar: '🌰', nickname: '小林', instructions: '回答用要点列表' })).toBe(204)
    expect(await post({ name: '栗子二号', avatar: '🌰', nickname: '小林' })).toBe(204)
    await page.reload()
    await expect(page.getByLabel('助手名称', { exact: true })).toHaveValue('栗子二号')
    await expect(page.getByLabel('回答要求', { exact: true })).toHaveValue('回答用要点列表')
    expect(await post({ name: '栗子二号', avatar: '🌰', nickname: '小林', instructions: '' })).toBe(204)
    await page.reload()
    await expect(page.getByLabel('回答要求', { exact: true })).toHaveValue('')
  } finally {
    await server.stop()
  }
})

test('聊天中会话失效后回到登录页并明确提示', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await freezeSession(page, server.address)
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await page.getByLabel('输入消息', { exact: true }).waitFor()
    const cookie = (await page.context().cookies(server.address)).find(
      (item) => item.name === 'aide',
    )!
    const invalidated = await fetch(server.address + '/api/private/logout', {
      method: 'POST',
      headers: {
        cookie: 'aide=' + cookie.value,
        origin: server.address,
        'content-type': 'application/json',
      },
      body: '{}',
    })
    expect(invalidated.status).toBe(204)
    await page.getByLabel('输入消息', { exact: true }).fill('会话失效后的消息')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(
      page.getByRole('heading', { exact: true, name: '欢迎回来' }),
    ).toBeVisible()
    await expect(page.getByRole('alert')).toHaveText('登录已过期，请重新登录')
  } finally {
    await server.stop()
  }
})

test('设置页会话失效后不再误报密码错误', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await freezeSession(page, server.address)
    const cookie = (await page.context().cookies(server.address)).find(
      (item) => item.name === 'aide',
    )!
    await fetch(server.address + '/api/private/logout', {
      method: 'POST',
      headers: {
        cookie: 'aide=' + cookie.value,
        origin: server.address,
        'content-type': 'application/json',
      },
      body: '{}',
    })
    await page.getByRole('button', { exact: true, name: '保存资料' }).click()
    await expect(
      page.getByRole('heading', { exact: true, name: '欢迎回来' }),
    ).toBeVisible()
    await expect(page.getByRole('alert')).toHaveText('登录已过期，请重新登录')
  } finally {
    await server.stop()
  }
})

test('资料面板会话失效也回到登录页并提示过期', async ({ page }) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    await freezeSession(page, server.address)
    const cookie = (await page.context().cookies(server.address)).find(
      (item) => item.name === 'aide',
    )!
    const invalidated = await fetch(server.address + '/api/private/logout', {
      method: 'POST',
      headers: {
        cookie: 'aide=' + cookie.value,
        origin: server.address,
        'content-type': 'application/json',
      },
      body: '{}',
    })
    expect(invalidated.status).toBe(204)
    await page.getByRole('button', { exact: true, name: '新建笔记' }).click()
    await page.getByLabel('笔记标题', { exact: true }).fill('会话失效资料')
    await page.getByLabel('笔记正文', { exact: true }).fill('合成资料')
    await page.getByRole('button', { exact: true, name: '保存笔记' }).click()
    await expect(
      page.getByRole('heading', { exact: true, name: '欢迎回来' }),
    ).toBeVisible()
    await expect(page.getByRole('alert')).toHaveText('登录已过期，请重新登录')
  } finally {
    await server.stop()
  }
})

test('超长消息发送前被阻止并提示 16000 字符上限', async ({
  page,
}) => {
  const server = await start()
  try {
    await setup(page, server.address)
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await page.getByLabel('输入消息', { exact: true }).waitFor()
    let posts = 0
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/api/private/chat'))
        posts += 1
    })
    await page.getByLabel('输入消息', { exact: true }).fill('x'.repeat(16001))
    await expect(page.getByRole('alert')).toHaveText(
      '最多输入 16000 个字符（当前 16001）',
    )
    await expect(
      page.getByRole('button', { name: '发送', exact: true }),
    ).toBeDisabled()
    expect(posts).toBe(0)
    await page.getByLabel('输入消息', { exact: true }).fill('x'.repeat(16000))
    await expect(page.getByRole('alert')).toHaveCount(0)
    expect(posts).toBe(0)
  } finally {
    await server.stop()
  }
})

test('快速连点重试只提交一次且不误报模型配置错误', async ({ page }) => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const app = await withMockChat(page, async (res, n) => {
    if (n === 1) {
      chunk(res, '一半')
      res.end()
      return
    }
    await gate
    chunk(res, '修复', true)
  })
  try {
    await page.getByLabel('输入消息', { exact: true }).fill('中断问题')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByText('回答未完成')).toBeVisible({ timeout: 5000 })
    const retryStatuses: number[] = []
    page.on('response', (response) => {
      if (response.url().endsWith('/retry'))
        retryStatuses.push(response.status())
    })
    await page.evaluate(() => {
      const button = [...document.querySelectorAll('button')].find(
        (item) => item.textContent?.trim() === '重试',
      ) as HTMLButtonElement | undefined
      button?.click()
      button?.click()
    })
    await expect.poll(() => retryStatuses.length).toBe(1)
    expect(retryStatuses).toEqual([202])
    await expect(page.getByText('重试失败')).toHaveCount(0)
    release()
    await expect(page.getByText('修复', { exact: true })).toBeVisible()
    expect(app.calls()).toBe(2)
  } finally {
    await app.close()
  }
})

test('模型服务拒绝密钥时，回答下方写明原因，可直接打开模型设置，改好后重试成功', async ({
  page,
}) => {
  const app = await withMockChat(page, (res) => chunk(res, '修好了', true), {
    status: (n) => (n === 1 ? 401 : 200),
  })
  try {
    await page.getByLabel('输入消息', { exact: true }).fill('今天杭州天气怎么样')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(
      page.getByText('回答未完成：模型服务拒绝了 API 密钥（401），请到「设置 → 模型服务」更新密钥后重试。'),
    ).toBeVisible({ timeout: 5000 })
    await expect(page.getByText(/request id/)).toHaveCount(0)
    const chip = page.locator('.topbar-actions > button').first()
    await expect(chip).toHaveText('模型：密钥被拒绝')
    await page.getByRole('button', { exact: true, name: '打开设置' }).click()
    await expect(page.locator('#settings-model')).toBeInViewport()
    await expect(page.locator('#settings-model').getByText('最近一次调用失败 · sample')).toBeVisible()
    await expect(page.locator('#settings-model').getByText(/模型服务拒绝了 API 密钥（401）/)).toBeVisible()
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await page.getByRole('button', { exact: true, name: '重试' }).click()
    await expect(page.getByText('修好了', { exact: true })).toBeVisible()
    await expect(page.getByText(/回答未完成/)).toHaveCount(0)
    await expect(chip).toHaveText('模型：sample')
  } finally {
    await app.close()
  }
})

test('断网时重试给出明确提示且不产生未处理异常', async ({
  page,
}) => {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  const app = await withMockChat(page, (res) => {
    chunk(res, '一半')
    res.end()
  })
  try {
    await page.getByLabel('输入消息', { exact: true }).fill('中断问题')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByText('回答未完成')).toBeVisible({ timeout: 5000 })
    await page.route('**/api/private/chat/*/retry', (route) => route.abort())
    await page.getByRole('button', { exact: true, name: '重试' }).click()
    await expect(page.locator('form [role="status"]')).toHaveText(
      '重试失败，请检查连接后重试',
    )
    expect(pageErrors).toEqual([])
  } finally {
    await app.close()
  }
})
