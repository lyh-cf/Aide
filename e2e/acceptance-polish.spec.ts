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

  // 故意不注入 AIDE_CALL_MAX_USD 与 AIDE_SOURCE_ROOT，模拟真实用户直接 npm start
  const server = await start('0', {})
  try {
    await page.setViewportSize({ width: 1280, height: 900 })
    await setup(page, server.address)

    // 1. 设置助手个性化身份与网页单次费用上界
    await page.getByLabel('助手名称').fill('知微')
    await page.getByLabel('如何称呼我').fill('老罗')
    await page.getByLabel('回答要求').fill('先给结论再展开，不用表情符号')
    await page.getByRole('button', { name: '保存资料' }).click()
    await expect(page.getByText('资料已保存')).toBeVisible()
    await page.reload()
    await expect(page.getByLabel('回答要求')).toHaveValue('先给结论再展开，不用表情符号')

    await page.getByLabel('服务地址').fill(modelBase)
    await page.getByLabel('模型名称').fill('real-compat-model')
    await page.getByLabel('API 密钥').fill('sk-polish-test')
    await expect(page.getByLabel('单次调用费用上界（美元）')).toHaveValue('0.05')
    await page.getByRole('button', { name: '验证并保存' }).click()
    await expect(page.getByText('已验证 · real-compat-model')).toBeVisible()
    // 关掉免打扰，研究完成的通知立即送达，与本机时刻无关
    const quiet = await page.request.put(server.address + '/api/private/notifications/preferences', {
      headers: { origin: server.address },
      data: { timezone: 'Asia/Shanghai', dndStart: '00:00', dndEnd: '00:00', digestMinutes: 0 },
    })
    expect(quiet.status()).toBe(204)

    // 2. 进入助手工作台：检查胶囊工具栏（无裸露原生复选框）与欢迎场景卡
    await page.getByRole('button', { name: '助手', exact: true }).click()
    await expect(page.getByText('你好，老罗，我是 知微')).toBeVisible()
    // 顶栏和浏览器标签页用用户起的名字，不再写产品名 Aide
    await expect(page.locator('.app-topbar h1')).toHaveText('知微')
    await expect(page.locator('.app-topbar')).not.toContainText('Aide')
    await expect(page).toHaveTitle('知微 · 助手')
    const checkboxOpacities = await page
      .locator('.composer-pills input[type="checkbox"]')
      .evaluateAll((nodes) =>
        nodes.map((n) => Number(getComputedStyle(n).opacity)),
      )
    expect(checkboxOpacities).toEqual([0, 0])

    // 3. 场景 B：在输入框交代异步源码研究 -> 快捷预算胶囊 -> 浏览器直接上传项目文件夹
    await page
      .getByLabel('输入消息')
      .fill('睡前我把一个开源项目交给你。请读源码，解释 Agent Loop 怎样调用工具、怎样处理执行中断。把 Pi 提供的机制和应用自己实现的部分分开，给我一份能逐条核对源码的 Markdown 报告。明早我来看。')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect(page.getByText('委托草稿')).toBeVisible()
    await page.getByLabel('项目与版本').fill('aide-sample@1.0')
    await page.getByRole('button', { name: '$2', exact: true }).click()
    await expect(page.getByLabel('费用上限')).toHaveValue('2')
    await page.getByRole('button', { name: '确认委托' }).click()
    await expect(page.getByText('约定已生效')).toBeVisible()
    const morningBrief = page.getByRole('region', { name: '委托进展简报' })
    await expect(morningBrief).toContainText('1 项等待你的决定')
    await expect(morningBrief.getByRole('button', { name: '前往处理待办 →' })).toBeVisible()

    await page.getByLabel('资料来源').selectOption('folder')
    await page.getByLabel('选择本地项目文件夹').setInputFiles(sampleDir)
    await expect(page.getByText(/已准备只读快照/)).toBeVisible()
    await page.getByLabel('允许外部模型处理').check()
    await page.getByRole('button', { name: '授予只读访问' }).click()
    await expect(page.getByText(/3 个文件/)).toBeVisible()
    await page.getByRole('button', { name: '资料已备齐，开始研究' }).click()

    // 4. 明早回来的简报列出这份研究报告 + 沉浸式报告阅读器（真实 Markdown 渲染 + 多行高亮源码 + 报告内一键建立场景 C 追踪）
    await expect(page.getByRole('heading', { name: '验收完成' })).toBeVisible({
      timeout: 15000,
    })
    await expect(page.getByText('已提交研究')).toHaveCount(0)
    const delivered = morningBrief.getByRole('listitem').filter({ hasText: 'aide-sample@1.0 研究报告已完成' })
    await expect(delivered).toContainText('研究报告验收完成：已通过自动检查，可阅读、核对和下载。')
    await expect(morningBrief).not.toContainText('等待你的决定')
    await delivered.getByRole('button', { name: '查看' }).click()
    await expect(morningBrief).toHaveCount(0)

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

    // 6. 普通对话带入个性化身份 + 零复选框自然语言历史决定自动回查
    await chatInput.fill('持久化和 Durable 路线应该怎么选？')
    await chatInput.press('Enter')
    const adviceTurn = page
      .getByRole('article')
      .filter({ hasText: '建议先验证 Pi Agent Core' })
    await expect(adviceTurn).toBeVisible()
    expect(JSON.stringify(seenChatMessages[0])).toContain('知微')
    expect(JSON.stringify(seenChatMessages[0])).toContain('老罗')
    expect(JSON.stringify(seenChatMessages[0])).toContain('先给结论再展开，不用表情符号')

    await adviceTurn.getByText('记录决定', { exact: true }).click()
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
    rmSync(folderParent, { recursive: true, force: true })
  }
})
