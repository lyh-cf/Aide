import { createServer } from 'node:http'
import { once } from 'node:events'
import { test, expect } from '@playwright/test'
import { start, setup } from './fixture.js'

function mockProvider(expectedKey: string, answerText: string) {
  const requests: { auth: string; body: any }[] = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw || '{}')
    requests.push({ auth: String(req.headers.authorization ?? ''), body })
    if (req.headers.authorization !== 'Bearer ' + expectedKey) {
      res.writeHead(401)
      res.end('unauthorized')
      return
    }
    if (!body.stream) {
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'OK' } }],
        }),
      )
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(
      `data: ${JSON.stringify({
        choices: [
          {
            index: 0,
            delta: { content: answerText },
            finish_reason: 'stop',
          },
        ],
      })}\n\n`,
    )
    res.end('data: [DONE]\n\n')
  })
  return {
    requests,
    async listen() {
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw Error('mock listen failed')
      return `http://127.0.0.1:${addr.port}/v1`
    },
    close() {
      server.closeAllConnections()
      server.close()
    },
  }
}

test('切换模型服务地址时前端阻止空密钥复用，且旧服务地址的资料授权不会自动泄漏给新服务', async ({
  page,
}) => {
  const providerA = mockProvider('key-alpha', '来自服务 A 的答复')
  const providerB = mockProvider('key-beta', '来自服务 B 的答复')
  const baseA = await providerA.listen()
  const baseB = await providerB.listen()
  const server = await start()
  try {
    await setup(page, server.address)

    // 点击预设按钮可快捷填入地址
    await page.getByRole('button', { name: 'DeepSeek', exact: true }).click()
    await expect(page.getByLabel('服务地址')).toHaveValue(
      'https://api.deepseek.com/v1',
    )

    // 改为本机测试服务 A 并验证
    await page.getByLabel('服务地址').fill(baseA)
    await page.getByLabel('模型名称').fill('alpha-model')
    await page.getByLabel('API 密钥').fill('key-alpha')
    await page.getByRole('button', { name: '验证并保存' }).click()
    await expect(page.getByText('已验证 · alpha-model')).toBeVisible()

    // 创建研究委托并将资料授权给接收方 A
    await page.getByRole('button', { name: '助手', exact: true }).click()
    await page.getByLabel('输入消息').fill('请研究源码里的模块边界')
    await page.getByLabel('输入消息').press('Enter')
    await page.getByLabel('项目与版本').fill('demo@v1')
    await page.getByLabel('费用上限').fill('1')
    await page.getByRole('button', { name: '确认委托' }).click()
    await expect(page.getByText('约定已生效')).toBeVisible()
    await expect(
      page.getByText(`接收方 · ${baseA} · alpha-model`),
    ).toBeVisible()

    await page.getByLabel('上传文本文件').setInputFiles({
      name: 'note.ts',
      mimeType: 'text/plain',
      buffer: Buffer.from('export const marker = 1\n'),
    })
    await page.getByLabel('允许外部模型处理').check()
    await page.getByRole('button', { name: '授予只读访问' }).click()
    await expect(page.getByText('note.ts', { exact: true })).toBeVisible()

    const delegations = await (
      await page.request.get(server.address + '/api/private/delegations')
    ).json()
    const delegationId = delegations[0].id as string
    const grantsBefore = await (
      await page.request.get(
        server.address + '/api/private/resources/' + delegationId,
      )
    ).json()
    expect(grantsBefore).toHaveLength(1)

    // 切换到服务 B 但不填密钥：前端立即拦截且不向服务 B 发送任何请求
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByLabel('服务地址').fill(baseB)
    await page.getByLabel('模型名称').fill('beta-model')
    await page.getByLabel('API 密钥').fill('')
    // 绕过原生 required 验证直接尝试提交或点击：检查 required 生效且后端同样拒绝空密钥
    await expect(page.getByLabel('API 密钥')).toHaveAttribute('required', '')
    const rawAttempt = await page.request.post(
      server.address + '/api/private/model',
      {
        headers: { origin: server.address },
        data: { base: baseB, model: 'beta-model', key: '' },
      },
    )
    expect(rawAttempt.status()).toBe(400)
    expect(providerB.requests).toHaveLength(0)

    // 填入服务 B 的新密钥后成功切换
    await page.getByLabel('API 密钥').fill('key-beta')
    await page.getByRole('button', { name: '验证并保存' }).click()
    await expect(page.getByText('已验证 · beta-model')).toBeVisible()

    // 旧服务 A 的资料授权不能直接被新服务 B 启动研究（防止跨供应商外发泄漏）
    const crossProviderStart = await page.request.post(
      server.address + '/api/private/research/' + delegationId,
      {
        headers: { origin: server.address },
        data: { ids: [grantsBefore[0].id] },
      },
    )
    expect(crossProviderStart.status()).toBe(409)
  } finally {
    await server.stop()
    providerA.close()
    providerB.close()
  }
})

test('工作台体验：未连接引导、快捷键发送与换行、Markdown 渲染、手动深浅主题、文件导入与表单重置', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'light' })
  const provider = mockProvider(
    'key-ux',
    '### 核心结论\n\n- **模块化边界**清晰\n- `packages/contracts` 独立校验\n\n```ts\nconst ok = true\n```',
  )
  const base = await provider.listen()
  const server = await start()
  try {
    await setup(page, server.address)

    // 未配置模型时进入助手页展示清晰引导横幅并可一键跳转配置
    await page.getByRole('button', { name: '助手', exact: true }).click()
    await expect(page.getByText('当前尚未配置模型服务')).toBeVisible()
    await page.getByRole('button', { name: '前往配置模型' }).click()
    await expect(page.getByLabel('服务地址')).toBeVisible()

    // 配置模型服务
    await page.getByLabel('服务地址').fill(base)
    await page.getByLabel('模型名称').fill('ux-model')
    await page.getByLabel('API 密钥').fill('key-ux')
    await page.getByRole('button', { name: '验证并保存' }).click()
    await expect(page.getByText('已验证 · ux-model')).toBeVisible()

    // 个人资料支持本地文本导入且保存后自动清空表单
    await page
      .locator('#settings-materials input[type="file"]')
      .setInputFiles({
        name: 'resume-sample.md',
        mimeType: 'text/markdown',
        buffer: Buffer.from('# 脱敏简历\n熟悉 TypeScript 与 Agent 架构'),
      })
    await expect(page.getByLabel('资料名称')).toHaveValue('resume-sample')
    await expect(page.getByLabel('来源')).toHaveValue('resume-sample.md')
    await expect(page.getByLabel('用途')).toHaveValue('')
    await page.getByLabel('用途').fill('了解我的技术背景')
    await page.getByRole('button', { name: '保存个人资料' }).click()
    await expect(page.getByText('已保存个人资料新版本')).toBeVisible()
    await expect(page.getByLabel('资料名称')).toHaveValue('')
    await expect(page.getByLabel('内容', { exact: true })).toHaveValue('')

    // 个人记忆默认隐藏内部 ID 输入框，保存成功后自动清空表单
    await expect(page.getByLabel('委托 ID（仅委托范围）')).toHaveCount(0)
    await expect(page.getByLabel('交流 ID（仅当前交流）')).toHaveCount(0)
    await page.getByLabel('记忆内容').fill('偏好单进程模块化单体')
    await page.getByLabel('用户原话').fill('优先采用单进程模块化单体')
    await page.getByLabel('作用范围').selectOption('global')
    await page.getByRole('button', { name: '请求记住' }).click()
    await expect(page.getByText('已记住')).toBeVisible()
    await expect(page.getByLabel('记忆内容')).toHaveValue('')
    await expect(page.getByLabel('用户原话')).toHaveValue('')

    // 回到助手页：验证欢迎示例卡片、Shift+Enter 换行与 Enter 直接发送、Markdown 结构化渲染
    await page.getByRole('button', { name: '助手', exact: true }).click()
    await expect(page.getByText('当前尚未配置模型服务')).toHaveCount(0)
    const welcome = page.locator('.empty-welcome')
    const welcomeText = await welcome.innerText()
    expect(welcomeText).not.toMatch(/场景 [ABC]|Stripe|Pi SDK|简历|岗位|源码行号/)
    await expect(welcome.getByRole('button', { name: /^示例：/ })).toHaveCount(4)
    await page.getByRole('button', { name: '示例：每天定时推送' }).click()
    await expect(page.getByLabel('输入消息')).toHaveValue(/每天早上/)
    await page.getByLabel('输入消息').fill('')
    await page.getByRole('button', { name: /示例：直接问我/ }).click()
    const input = page.getByLabel('输入消息')
    await input.fill('第一行问题')
    await input.press('Shift+Enter')
    await input.type('第二行补充')
    await expect(input).toHaveValue('第一行问题\n第二行补充')
    expect(
      provider.requests.filter((item) => Boolean(item.body.stream)),
    ).toHaveLength(0)
    await input.press('Enter')

    const turn = page.getByRole('article').first()
    await expect(turn.locator('h3', { hasText: '核心结论' })).toBeVisible()
    await expect(turn.locator('strong', { hasText: '模块化边界' })).toBeVisible()
    await expect(turn.locator('pre code')).toContainText('const ok = true')

    // 流式回复刚完成时直接点击「引用此消息」可立即绑定该消息进行跨时间提问
    await turn.getByText('记录这条建议的决定').click()
    await turn.getByLabel('决定', { exact: true }).selectOption('rejected')
    await turn.getByRole('button', { name: '保存决定' }).click()
    await expect(
      page.getByRole('status').filter({ hasText: '已记录决定' }),
    ).toBeVisible()
    await turn.getByRole('button', { name: '引用此消息' }).click()
    await page.getByLabel('时间范围').selectOption('compare')
    await input.fill('这条建议现在还有效吗？')
    await input.press('Enter')
    await expect(page.getByText(/该建议已被否决/)).toBeVisible()

    // 手动切换浅色 / 深色主题（即使系统为 light 也可强制切到 dark）
    const lightBg = await page.evaluate(
      () => getComputedStyle(document.body).backgroundColor,
    )
    expect(lightBg).toBe('rgb(246, 247, 243)')
    await page.getByRole('button', { name: '外观：自动' }).click()
    await expect(
      page.getByRole('button', { name: '外观：浅色' }),
    ).toBeVisible()
    await page.getByRole('button', { name: '外观：浅色' }).click()
    await expect(
      page.getByRole('button', { name: '外观：深色' }),
    ).toBeVisible()
    const forcedDarkBg = await page.evaluate(
      () => getComputedStyle(document.body).backgroundColor,
    )
    expect(forcedDarkBg).not.toBe('rgb(246, 247, 243)')
  } finally {
    await server.stop()
    provider.close()
  }
})
