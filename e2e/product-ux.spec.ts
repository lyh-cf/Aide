import { createServer } from 'node:http'
import { once } from 'node:events'
import { test, expect } from '@playwright/test'
import { Attachment } from '@aide/contracts'
import { start, setup } from './fixture.js'

function mockProvider(expectedKey: string, answerText: string) {
  const requests: { auth: string; body: { stream?: boolean; messages: { role: string; content: unknown }[] } }[] = []
  let fileId: string | undefined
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
    const messages: { role: string }[] = body.messages
    const lastUser = messages.map((m) => m.role).lastIndexOf('user')
    if (fileId && !messages.slice(lastUser).some((m) => m.role === 'tool')) {
      res.write(
        `data: ${JSON.stringify({
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'read_fileId',
                    type: 'function',
                    function: {
                      name: 'file_read',
                      arguments: JSON.stringify({ attachment_id: fileId }),
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        })}\n\n`,
      )
      res.end('data: [DONE]\n\n')
      return
    }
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
    readFile(id: string) {
      fileId = id
    },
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

test('切换模型服务须使用新密钥，移出资料库后新话题不能凭旧编号读取', async ({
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
    await expect(page.getByLabel('服务地址', { exact: true })).toHaveValue(
      'https://api.deepseek.com/v1',
    )

    // 改为本机测试服务 A 并验证
    await page.getByLabel('服务地址', { exact: true }).fill(baseA)
    await page.getByLabel('模型名称', { exact: true }).fill('alpha-model')
    await page.getByLabel('API 密钥', { exact: true }).fill('key-alpha')
    await page.getByRole('button', { exact: true, name: '验证并保存' }).click()
    await expect(page.getByText('已验证 · alpha-model')).toBeVisible()

    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    const marker = 'LOCAL_NOTE_735'
    await page.getByRole('button', { exact: true, name: '新建笔记' }).click()
    await page.getByLabel('笔记标题', { exact: true }).fill('行程笔记')
    await page.getByLabel('笔记正文', { exact: true }).fill(marker)
    await page.getByRole('button', { exact: true, name: '保存笔记' }).click()
    const card = page.getByRole('region', { name: '资料 行程笔记', exact: true })
    await expect(card).toBeVisible()
    const files = Attachment.array().parse(
      await (await page.request.get(server.address + '/api/private/attachments?library=1')).json(),
    )
    const fileId = files[0]!.id
    providerA.readFile(fileId)
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    const input = page.getByLabel('输入消息', { exact: true })
    await input.fill('请读一下这份笔记')
    await input.press('Enter')
    await expect(page.getByText('来自服务 A 的答复')).toBeVisible()
    expect(JSON.stringify(providerA.requests)).toContain(marker)

    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    await card.getByRole('button', { exact: true, name: '移出资料库' }).click()
    await expect(card.getByRole('button', { exact: true, name: '加入资料库' })).toBeVisible()

    // 切换到服务 B 但不填密钥：前端立即拦截且不向服务 B 发送任何请求
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByLabel('服务地址', { exact: true }).fill(baseB)
    await page.getByLabel('模型名称', { exact: true }).fill('beta-model')
    await page.getByLabel('API 密钥', { exact: true }).fill('')
    // 绕过原生 required 验证直接尝试提交或点击：检查 required 生效且后端同样拒绝空密钥
    await expect(page.getByLabel('API 密钥', { exact: true })).toHaveAttribute('required', '')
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
    await page.getByLabel('API 密钥', { exact: true }).fill('key-beta')
    await page.getByRole('button', { exact: true, name: '验证并保存' }).click()
    await expect(page.getByText('已验证 · beta-model')).toBeVisible()

    providerB.readFile(fileId)
    await page.getByRole('button', { name: '新话题', exact: true }).click()
    await input.fill('再读一次刚才的笔记')
    await input.press('Enter')
    await expect(page.getByText('来自服务 B 的答复')).toBeVisible()
    const toolResults = providerB.requests.flatMap(({ body }) =>
      body.messages.filter((message) => message.role === 'tool'),
    )
    expect(JSON.stringify(toolResults)).toContain('未找到该文件')
    expect(JSON.stringify(providerB.requests)).not.toContain(marker)
    expect(providerB.requests.every(({ auth }) => auth === 'Bearer key-beta')).toBe(true)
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
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await expect(page.getByText('当前尚未配置模型服务')).toBeVisible()
    await page.getByRole('button', { exact: true, name: '前往配置模型' }).click()
    await expect(page.getByLabel('服务地址', { exact: true })).toBeVisible()

    // 配置模型服务
    await page.getByLabel('服务地址', { exact: true }).fill(base)
    await page.getByLabel('模型名称', { exact: true }).fill('ux-model')
    await page.getByLabel('API 密钥', { exact: true }).fill('key-ux')
    await page.getByRole('button', { exact: true, name: '验证并保存' }).click()
    await expect(page.getByText('已验证 · ux-model')).toBeVisible()
    await expect(page.getByLabel('输入消息', { exact: true })).toBeVisible()

    await page.getByRole('button', { name: '资料与记忆', exact: true }).click()
    await page
      .locator('#settings-library input[type="file"]')
      .setInputFiles({
        name: 'resume-sample.md',
        mimeType: 'text/markdown',
        buffer: Buffer.from('# 脱敏简历\n熟悉 TypeScript 与 Agent 架构'),
      })
    await expect(page.getByRole('region', { exact: true, name: '资料 resume-sample.md' })).toBeVisible()

    // 个人记忆只需填一句话，保存成功后自动清空表单
    await page.getByLabel('记忆内容', { exact: true }).fill('偏好单进程模块化单体')
    await page.getByRole('button', { name: '记住', exact: true }).click()
    await expect(page.getByText('已记住')).toBeVisible()
    await expect(page.getByLabel('记忆内容', { exact: true })).toHaveValue('')

    // 回到助手页：验证欢迎示例卡片、Shift+Enter 换行与 Enter 直接发送、Markdown 结构化渲染
    await page.getByRole('button', { name: '主对话', exact: true }).click()
    await expect(page.getByText('当前尚未配置模型服务')).toHaveCount(0)
    const welcome = page.locator('.empty-welcome')
    const welcomeText = await welcome.innerText()
    expect(welcomeText).not.toMatch(/场景 [ABC]|Stripe|Pi SDK|简历|岗位|源码行号/)
    for (const name of ['示例：每天定时推送', '示例：交给我慢慢做', '示例：记住关于我的事', '示例：直接问我']) {
      await expect(welcome.getByRole('button', { name, exact: true })).toBeVisible()
    }
    await page.getByRole('button', { exact: true, name: '示例：每天定时推送' }).click()
    await expect(page.getByLabel('输入消息', { exact: true })).toHaveValue(/每天早上/)
    await page.getByLabel('输入消息', { exact: true }).fill('')
    await page.getByRole('button', { exact: true, name: '示例：直接问我' }).click()
    const input = page.getByLabel('输入消息', { exact: true })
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
    await expect(turn.getByRole('button', { exact: true, name: '复制回答' })).toBeVisible()
    await expect(turn.getByRole('button', { exact: true, name: '重新生成' })).toBeVisible()
    await expect(turn.getByRole('button', { exact: true, name: '编辑提问' })).toBeVisible()

    // 手动切换浅色 / 深色主题（即使系统为 light 也可强制切到 dark）
    const lightBg = await page.evaluate(
      () => getComputedStyle(document.body).backgroundColor,
    )
    expect(lightBg).toBe('rgb(244, 243, 238)')
    await page.getByRole('button', { exact: true, name: '外观：自动' }).click()
    await expect(
      page.getByRole('button', { exact: true, name: '外观：浅色' }),
    ).toBeVisible()
    await page.getByRole('button', { exact: true, name: '外观：浅色' }).click()
    await expect(
      page.getByRole('button', { exact: true, name: '外观：深色' }),
    ).toBeVisible()
    const forcedDarkBg = await page.evaluate(
      () => getComputedStyle(document.body).backgroundColor,
    )
    expect(forcedDarkBg).toBe('rgb(13, 23, 20)')
  } finally {
    await server.stop()
    provider.close()
  }
})
