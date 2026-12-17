import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { setup, start } from './fixture.js'

test('开箱即用三场景闭环：网页费用上界、浏览器文件夹快照、真实 Markdown 报告、报告内一键追踪、对话传简历与自动历史回查', async ({
  page,
}) => {
  const seenChatMessages: unknown[] = []
  const mock = createServer(async (req, res) => {
    let raw = ''
    for await (const part of req) raw += part
    const body = JSON.parse(raw || '{}')
    if (!body.stream) {
      res.setHeader('content-type', 'application/json')
      res.end(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'OK' } }],
        }),
      )
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const hasTools =
      Array.isArray(body.tools) &&
      body.tools.some((t: { function?: { name?: string } }) => t.function?.name === 'read_source')
    if (hasTools) {
      const toolResults = (body.messages || []).filter(
        (m: { role: string }) => m.role === 'tool',
      )
      const nextStep = [
        { name: 'grep_sources', args: { query: 'runAgentLoop' } },
        { name: 'read_source', args: { path: 'src/app.ts', line: 1 } },
        { name: 'read_source', args: { path: 'src/sdk.ts', line: 1 } },
      ][toolResults.length]
      if (nextStep) {
        const chunk = {
          id: 'tool-' + toolResults.length,
          object: 'chat.completion.chunk',
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_' + toolResults.length,
                    type: 'function',
                    function: {
                      name: nextStep.name,
                      arguments: JSON.stringify(nextStep.args),
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        }
        res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`)
        return
      }
      const richReport = [
        '### 1. 工具调用与恢复职责划分',
        '',
        '- **Pi SDK 原生能力**：通过 `runAgentLoop` 顺序执行工具并抛出事件流。',
        '- **Aide 应用自研部分**：在 `startLoop` 入口持久化和校验授权、预算与控制意图。',
        '',
        '```ts',
        'const loop = runAgentLoop()',
        '```',
        '',
        '- **[应用]** `src/app.ts:2` `startLoop` — 应用层校验授权后启动研究循环',
        '- **[SDK]** `src/sdk.ts:2` `runAgentLoop` — SDK 核心循环调度工具批次',
      ].join('\n')
      res.write(
        `data: ${JSON.stringify({
          choices: [
            { index: 0, delta: { content: richReport }, finish_reason: null },
          ],
        })}\n\n`,
      )
      res.write(
        `data: ${JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        })}\n\n`,
      )
      res.end('data: [DONE]\n\n')
      return
    }

    seenChatMessages.push(body.messages)
    const messages = (body.messages || []) as { role: string; content: unknown }[]
    const question = String(messages.filter((m) => m.role === 'user').at(-1)?.content ?? '')
    const lastUser = messages.map((m) => m.role).lastIndexOf('user')
    const recalled = messages.slice(lastUser).find((m) => m.role === 'tool')
    if (question.includes('做过什么决定') && !recalled) {
      res.end(
        `data: ${JSON.stringify({
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [{ index: 0, id: 'call_history', type: 'function', function: { name: 'search_history', arguments: JSON.stringify({ query: 'Pi Durable 决定' }) } }],
              },
              finish_reason: 'tool_calls',
            },
          ],
        })}\n\ndata: [DONE]\n\n`,
      )
      return
    }
    const reply = recalled
      ? '依据历史记录：' + String(recalled.content).match(/已采纳[\s\S]*?E01 实测通过[^\n]*/)?.[0]
      : '建议先验证 Pi Agent Core 与应用侧 SQLite 持久化，暂不直接绑定 Pi Durable。'
    res.write(
      `data: ${JSON.stringify({
        choices: [{ index: 0, delta: { content: reply }, finish_reason: 'stop' }],
      })}\n\n`,
    )
    res.end('data: [DONE]\n\n')
  })

  mock.listen(0, '127.0.0.1')
  await once(mock, 'listening')
  const addr = mock.address()
  if (!addr || typeof addr === 'string') throw new Error('mock failed')
  const modelBase = `http://127.0.0.1:${addr.port}/v1`

  // 准备真实临时开源项目文件夹（含 node_modules 与 .env，验证浏览器目录导入自动过滤）
  const folderParent = mkdtempSync(join(tmpdir(), 'aide-browser-folder-'))
  const sampleDir = join(folderParent, 'aide-sample')
  mkdirSync(join(sampleDir, 'src'), { recursive: true })
  mkdirSync(join(sampleDir, 'node_modules/pkg'), { recursive: true })
  writeFileSync(
    join(sampleDir, 'package.json'),
    '{"name":"aide-sample","version":"1.0.0"}',
  )
  writeFileSync(
    join(sampleDir, 'src/app.ts'),
    'import { runAgentLoop } from "./sdk"\nexport function startLoop() { return runAgentLoop() }\n// trailing context\n',
  )
  writeFileSync(
    join(sampleDir, 'src/sdk.ts'),
    '// Pi SDK Core\nexport function runAgentLoop() { return "tools" }\nexport function stopLoop() {}\n',
  )
  writeFileSync(join(sampleDir, '.env'), 'SECRET_SHOULD_NOT_UPLOAD=1')
  writeFileSync(join(sampleDir, 'node_modules/pkg/index.js'), 'ignored()')
  mkdirSync(join(sampleDir, 'dist'), { recursive: true })
  writeFileSync(join(sampleDir, 'dist/app.js'), 'built()')

  // 本地招聘接口，结构与 Greenhouse 公开接口相同，避免测试访问外网
  const board = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        jobs: [
          {
            id: 101,
            title: 'Agent Platform Engineer',
            location: { name: 'Shanghai, China' },
            absolute_url: 'https://example.test/jobs/101',
            content: 'Build TypeScript agent runtime with SQLite persistence.',
          },
          {
            id: 102,
            title: 'Agent Platform Engineer',
            location: { name: 'Beijing, China' },
            absolute_url: 'https://example.test/jobs/102',
            content: 'Build TypeScript agent runtime.',
          },
        ],
        meta: { total: 2 },
      }),
    )
  })
  board.listen(0, '127.0.0.1')
  await once(board, 'listening')
  const boardAddress = board.address()
  if (!boardAddress || typeof boardAddress === 'string') throw Error()
  const boardUrl = `http://127.0.0.1:${boardAddress.port}/v1/boards/example/jobs`
  // 故意不注入 AIDE_CALL_MAX_USD 与 AIDE_SOURCE_ROOT，模拟真实用户直接 npm start
  const server = await start('0', { AIDE_TEST_ALLOW_PRIVATE_OBSERVATION_SOURCES: '1' })
  try {
    await page.setViewportSize({ width: 1280, height: 900 })
    await setup(page, server.address)

    // 1. 设置助手个性化身份与网页单次费用上界
    await page.getByLabel('助手名称').fill('知微')
    await page.getByLabel('如何称呼我').fill('老罗')
    await page.getByRole('button', { name: '保存资料' }).click()
    await expect(page.getByText('资料已保存')).toBeVisible()

    await page.getByLabel('服务地址').fill(modelBase)
    await page.getByLabel('模型名称').fill('real-compat-model')
    await page.getByLabel('API 密钥').fill('sk-polish-test')
    await expect(page.getByLabel('单次调用费用上界（美元）')).toHaveValue('0.05')
    await page.getByRole('button', { name: '验证并保存' }).click()
    await expect(page.getByText('已验证 · real-compat-model')).toBeVisible()

    // 2. 进入助手工作台：检查胶囊工具栏（无裸露原生复选框）与欢迎场景卡
    await page.getByRole('button', { name: '助手', exact: true }).click()
    await expect(page.getByText('你好，老罗，我是 知微')).toBeVisible()
    const checkboxOpacities = await page
      .locator('.composer-pills input[type="checkbox"]')
      .evaluateAll((nodes) =>
        nodes.map((n) => Number(getComputedStyle(n).opacity)),
      )
    expect(checkboxOpacities).toEqual([0, 0])

    // 3. 场景 B：点击欢迎卡片发起异步源码研究 -> 快捷预算胶囊 -> 浏览器直接上传项目文件夹
    await page.getByRole('button', { name: '示例：异步源码研究' }).click()
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByText('委托草稿')).toBeVisible()
    await page.getByLabel('项目与版本').fill('aide-sample@1.0')
    await page.getByRole('button', { name: '$2', exact: true }).click()
    await expect(page.getByLabel('费用上限')).toHaveValue('2')
    await page.getByRole('button', { name: '确认委托' }).click()
    await expect(page.getByText('约定已生效')).toBeVisible()

    await page.getByLabel('资料来源').selectOption('folder')
    await page.getByLabel('选择本地项目文件夹').setInputFiles(sampleDir)
    await expect(page.getByText(/已准备只读快照/)).toBeVisible()
    await page.getByLabel('允许外部模型处理').check()
    await page.getByRole('button', { name: '授予只读访问' }).click()
    await expect(page.getByText(/3 个文件/)).toBeVisible()
    await page.getByRole('button', { name: '资料已备齐，开始研究' }).click()

    // 4. 明早回来三问简报 + 沉浸式报告阅读器（真实 Markdown 渲染 + 多行高亮源码 + 报告内一键建立场景 C 追踪）
    await expect(page.getByRole('heading', { name: '验收完成' })).toBeVisible({
      timeout: 15000,
    })
    await expect(page.getByText('已提交研究')).toHaveCount(0)
    const morningBrief = page.getByRole('region', { name: '委托进展简报' })
    await expect(morningBrief).toContainText('1 · 交付了什么')
    await expect(morningBrief).toContainText('2 · 我凭什么相信')
    await expect(morningBrief).toContainText('3 · 还有什么需要我决定')

    await page.getByRole('button', { name: '阅读报告' }).click()
    const reader = page.getByRole('dialog', { name: '研究报告' })
    await expect(reader).toBeVisible()
    // 真实 Markdown 子标题、加粗列表和代码块均保持原生结构，未被反斜杠转义破坏，也未变成导航胶囊
    await expect(
      reader.locator('h3', { hasText: '1. 工具调用与恢复职责划分' }),
    ).toBeVisible()
    await expect(
      reader.locator('.reader-content ul li strong', {
        hasText: 'Pi SDK 原生能力',
      }),
    ).toBeVisible()
    await expect(
      reader.locator('.reader-content pre code.language-ts'),
    ).toContainText('const loop = runAgentLoop()')

    // 展开引用核验：多行上下文且目标行高亮
    await reader
      .getByRole('button', { name: /SDK · src\/sdk\.ts:2 · runAgentLoop/ })
      .click()
    const quotePre = reader.getByLabel('引用原文')
    await expect(quotePre).toContainText('1 // Pi SDK Core')
    await expect(quotePre.locator('.snapshot-line.cited')).toContainText(
      '2 export function runAgentLoop()',
    )

    // 场景 C：直接在报告阅读器内一键建立「以后影响这个设计再告诉我」持续追踪
    await reader
      .getByText(/持续追踪此设计结论/)
      .click()
    await reader
      .getByRole('button', { name: '以后影响这个设计再告诉我' })
      .click()
    await expect(reader.getByText(/已绑定当前报告版本建立设计影响追踪/)).toBeVisible()
    await reader.getByRole('button', { name: '关闭报告' }).click()

    // 5. 场景 A：直接在对话输入框点击「+ 资料」导入简历，并用自然语言发起持续岗位筛选委托
    await page.getByRole('button', { name: '资料', exact: true }).click()
    const tray = page.getByRole('region', {
      name: '在对话中快捷上传资料',
    })
    await tray.getByLabel('资料名称').fill('个人脱敏简历')
    await tray.getByLabel('用途').fill('求职匹配')
    await tray
      .locator('textarea')
      .fill('熟悉 TypeScript、SQLite 与自托管 AI Agent Runtime 架构（上海）')
    await tray.getByRole('button', { name: '保存资料版本' }).click()
    await expect(
      page.getByRole('status').filter({ hasText: '已保存资料「个人脱敏简历」' }),
    ).toBeVisible()

    const chatInput = page.getByLabel('输入消息')
    await chatInput.fill(
      '结合我的简历，帮我持续关注 Stripe 的上海 Agent 工程岗位',
    )
    await chatInput.press('Enter')
    const jobDraftCard = page.locator('.draft-card').last()
    await expect(jobDraftCard).toBeVisible()
    await expect(jobDraftCard.getByLabel('交付物')).toHaveValue(/持续岗位匹配清单/)
    await expect(jobDraftCard.getByLabel('项目与版本')).toHaveValue('stripe')
    await expect(jobDraftCard.getByLabel('运行用途')).toHaveValue('jobs')
    await expect(jobDraftCard.getByLabel('执行方式')).toHaveValue('calendar')
    await jobDraftCard.getByLabel('项目与版本').fill(boardUrl)
    await jobDraftCard.getByRole('button', { name: '确认委托' }).click()
    const jobCard = page.locator('section.agreement').filter({ hasText: '结合我的简历，帮我持续关注 Stripe' })
    await expect(jobCard.getByText('约定已生效').first()).toBeVisible()
    const jobDelegation = (
      await (await page.request.get(server.address + '/api/private/delegations')).json()
    ).find((item: any) => item.terms.goal.includes('Stripe'))
    expect(jobDelegation.schedule).toMatchObject({ purpose: 'jobs', kind: 'calendar', timeOfDay: '09:00', status: 'active' })
    await page.waitForTimeout(1500)
    const jobResearch = await page.request.get(server.address + '/api/private/research/' + jobDelegation.id)
    expect(jobResearch.status()).toBe(404)
    const jobSources = (
      await (await page.request.get(server.address + '/api/private/observations/' + jobDelegation.id)).json()
    ).sources
    expect(jobSources).toEqual([expect.objectContaining({ kind: 'jobs', url: boardUrl })])
    await expect(jobCard.getByText('研究资料')).toHaveCount(0)
    // 匹配条件按原话自动配置，并立即完成第一次检查与匹配
    const profile = await (
      await page.request.get(server.address + '/api/private/jobs/' + jobDelegation.id + '/profile')
    ).json()
    expect(profile).toMatchObject({
      materialName: '个人脱敏简历',
      materialVersion: null,
      cities: ['上海', 'Shanghai'],
      directions: ['Agent'],
    })
    await jobCard.getByText(/岗位匹配结果/).click()
    await expect(jobCard.getByText(/岗位匹配结果（匹配 1 \/ 已评估 2）/)).toBeVisible({ timeout: 10000 })
    await expect(jobCard.getByLabel('当前匹配条件')).toContainText('个人脱敏简历')
    await expect(jobCard.getByLabel('当前匹配条件')).toContainText('上海/Shanghai')

    // 6. 普通对话带入个性化身份 + 零复选框自然语言历史决定自动回查
    await chatInput.fill('持久化和 Durable 路线应该怎么选？')
    await chatInput.press('Enter')
    const adviceTurn = page
      .getByRole('article')
      .filter({ hasText: '建议先验证 Pi Agent Core' })
    await expect(adviceTurn).toBeVisible()
    expect(JSON.stringify(seenChatMessages[0])).toContain('知微')
    expect(JSON.stringify(seenChatMessages[0])).toContain('老罗')

    await adviceTurn.getByText('记录这条建议的决定').click()
    await adviceTurn.getByLabel('决定', { exact: true }).selectOption('accepted')
    await adviceTurn
      .getByLabel('决定说明')
      .fill('E01 实测通过，正式采纳 Pi Core 加应用侧持久化')
    await adviceTurn.getByRole('button', { name: '保存决定' }).click()
    await expect(
      page.getByRole('status').filter({ hasText: '已记录决定' }),
    ).toBeVisible()

    // 不勾选「启用历史提问」，直接用日常自然语言询问历史决定
    await expect(page.getByLabel('启用历史提问')).not.toBeChecked()
    await chatInput.fill('我们之前关于 Pi Durable 做过什么决定？现在还有效吗？')
    await chatInput.press('Enter')
    const recalledTurn = page
      .getByRole('article')
      .filter({ hasText: '已采纳' })
      .last()
    await expect(recalledTurn).toContainText('E01 实测通过')
  } finally {
    await server.stop()
    mock.closeAllConnections()
    mock.close()
    board.closeAllConnections()
    board.close()
    rmSync(folderParent, { recursive: true, force: true })
  }
})
