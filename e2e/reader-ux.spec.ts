import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { setup, start } from './fixture.js'
import { scriptedServer } from './model-fixture.js'

async function configureModel(page: Page) {
  await page.getByLabel('模型名称').fill('test')
  await page.getByLabel('API 密钥').fill('test-secret')
  await page.getByRole('button', { name: '验证并保存' }).click()
  await expect(page.getByText('已验证 · test')).toBeVisible()
}
test('窄屏阅读时就近核验源码，追问与返工选区不跨版本', async ({ page }) => {
  const mock = await scriptedServer((results, raw) => {
    if (raw.includes('只回答用户问题')) return undefined
    const path = ['package-lock.json', 'main.ts', 'sdk.ts'][results.length]
    return path ? { name: 'read_source', args: { path, line: 1 } } : undefined
  })
  mock.answerFor = (raw) =>
    raw.includes('只回答用户问题')
      ? '这是绑定报告版本的追问回答。'
      : '研究结论：应用调用 SDK，SDK 负责执行。\n' +
        '[应用] main.ts:2 runAgentLoop 调用研究循环\n' +
        '[SDK] sdk.ts:1 runAgentLoop 调用 executeTool'
  const root = mkdtempSync(join(tmpdir(), 'aide-delegation-research-e2e-'))
  const repo = join(root, 'sample')
  mkdirSync(repo)
  writeFileSync(
    join(repo, 'package-lock.json'),
    '{"version":"1.0.0","entry":"ENTRY=main.ts"}',
  )
  writeFileSync(
    join(repo, 'main.ts'),
    'import {runAgentLoop} from "./sdk" // ENTRY=sdk.ts\nrunAgentLoop()',
  )
  writeFileSync(
    join(repo, 'sdk.ts'),
    'export function runAgentLoop(){ executeTool() }',
  )
  const server = await start('0', {
    AIDE_MODEL_BASE: mock.base,
    AIDE_CALL_MAX_USD: '0.20',
    AIDE_SOURCE_ROOT: root,
  })
  try {
    await setup(page, server.address)
    await configureModel(page)
    await page.getByRole('button', { name: '助手', exact: true }).click()
    await page.getByLabel('输入消息').fill('请研究源码里的 Agent Loop')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await page.getByLabel('项目与版本').fill('sample@1')
    await page.getByLabel('费用上限').fill('4')
    await page.getByRole('button', { name: '确认委托' }).click()
    await expect(page.getByText('约定已生效')).toBeVisible()
    await page.getByLabel('资料来源').selectOption('directory')
    await page.getByLabel('主机子目录').fill('sample')
    await page.getByLabel('允许外部模型处理').check()
    await page.getByText('授予只读访问').click()
    await page.getByRole('button', { name: '资料已备齐，开始研究' }).click()
    await page
      .getByRole('button', { name: '阅读报告' })
      .click({ timeout: 12000 })
    const reader = page.getByRole('dialog', { name: '研究报告' })
    await expect(reader).toBeVisible()
    for (const width of [1024, 680, 390, 320]) {
      await page.setViewportSize({ width, height: 568 })
      expect(await reader.evaluate((d) => d.scrollWidth - d.clientWidth)).toBe(
        0,
      )
    }
    await reader.getByRole('button', { name: '核验源码' }).click()
    await expect(reader.getByText(/源码定位核验/)).toBeInViewport()
    await reader.getByRole('button', { name: /应用 · main.ts:2/ }).click()
    const quote = reader.getByLabel('引用原文')
    await expect(quote).toContainText('2 runAgentLoop()')
    await expect(quote).toBeInViewport()
    const source = reader.getByRole('button', { name: /应用 · main.ts:2/ })
    await expect(source).toHaveAttribute('aria-expanded', 'true')
    await source.click()
    await expect(quote).toHaveCount(0)
    await reader.getByRole('button', { name: '回到目录' }).click()
    await expect(
      reader.getByRole('navigation', { name: '目录' }),
    ).toBeInViewport()
    await reader.getByRole('navigation').getByText('模型判断').click()
    const conclusion = reader.locator('p').filter({ hasText: '研究结论' })
    await conclusion.evaluate((node) =>
      window.getSelection()?.selectAllChildren(node),
    )
    await reader.getByRole('button', { name: '追问或返工' }).click()
    await expect(reader.getByLabel('选中内容')).toHaveValue(/研究结论/)
    await expect(reader.getByLabel('追问或修订要求')).toBeInViewport()
    await reader.getByLabel('选中内容').fill('[SDK] sdk.ts:1 runAgentLoop')
    await reader.getByLabel('追问或修订要求').fill('请补充工具调用')
    await reader.getByRole('button', { name: '要求返工' }).click()
    await expect(reader.getByRole('status')).toContainText('新建返工 Run')
    await reader.getByText('关闭报告').click()
    await page
      .getByRole('button', { name: '报告 v2' })
      .click({ timeout: 12000 })
    await page.getByRole('button', { name: '阅读报告' }).click()
    await expect(reader).toContainText('修订依据')
    await expect(reader.getByLabel('选中内容')).toHaveValue('')
    await expect(reader.getByLabel('追问或修订要求')).toHaveValue('')
  } finally {
    await server.stop()
    mock.close()
    rmSync(root, { recursive: true, force: true })
  }
})
