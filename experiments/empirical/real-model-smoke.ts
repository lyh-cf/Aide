import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from '@playwright/test'

const MODEL = process.env.AIDE_FUZZ_MODEL_NAME?.trim() || 'DeepSeek-V4.1-Flash'
const CALL_MAX_USD = process.env.AIDE_FUZZ_CALL_MAX_USD?.trim() || '0.5'

const REGRESSION_PROMPT =
  '睡前我把一个开源项目交给你。请读源码，解释 Agent Loop 怎样调用工具、怎样处理执行中断。把 Pi 提供的机制和应用自己实现的部分分开，给我一份能逐条核对源码的 Markdown 报告。明早我来看。'

function keyFile() {
  const path = process.env.AIDE_FUZZ_MODEL_KEY_FILE
  if (!path) throw new Error('Set AIDE_FUZZ_MODEL_KEY_FILE to a local secret file')
  return path
}

async function startServer(home: string) {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: '0',
    AIDE_HOME: home,
  }
  delete childEnv.AIDE_CALL_MAX_USD
  delete childEnv.AIDE_SOURCE_ROOT
  const child = spawn(process.execPath, ['apps/server/dist/main.js'], {
    cwd: process.cwd(),
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let logs = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => (logs += String(chunk)))
  }
  const address = await Promise.race([
    once(child.stdout, 'data').then(([line]) => String(line).trim()),
    once(child, 'exit').then(() => {
      throw new Error('Aide exited during startup')
    }),
  ])
  return {
    address,
    logs: () => logs,
    async stop() {
      if (child.exitCode === null && !child.signalCode) {
        child.kill()
        await once(child, 'exit')
      }
    },
  }
}

function createSyntheticProject(parentDir: string) {
  const projectDir = join(parentDir, 'sample-agent-loop')
  mkdirSync(join(projectDir, 'src'), { recursive: true })
  writeFileSync(
    join(projectDir, 'src', 'pi-loop.ts'),
    [
      '// Pi SDK 提供的底层 Agent Loop 执行器',
      'export async function runPiToolTurn(tools: string[]) {',
      '  return { invoked: tools, sdkManaged: true }',
      '}',
    ].join('\n'),
  )
  writeFileSync(
    join(projectDir, 'src', 'app-recovery.ts'),
    [
      '// 应用自己实现的持久化回执与中断恢复',
      'export function resumeInterruptedAttempt(receiptId: string) {',
      '  return { receiptId, reusedCommittedReceipt: true }',
      '}',
    ].join('\n'),
  )
  return projectDir
}

async function main() {
  const modelBase = process.env.AIDE_FUZZ_MODEL_BASE?.trim()
  if (!modelBase) throw new Error('Set AIDE_FUZZ_MODEL_BASE for real-model checks')
  const secretPath = keyFile()
  const secret = readFileSync(secretPath, 'utf8').trim()
  if (!secret) throw new Error('Model key file is empty')
  const home = mkdtempSync(join(tmpdir(), 'aide-real-smoke-'))
  const sampleParent = mkdtempSync(join(tmpdir(), 'aide-real-sample-'))
  const sampleDir = createSyntheticProject(sampleParent)
  const server = await startServer(home)
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await page.goto(server.address)
    await page.getByLabel('密码').fill('empirical-login-passphrase')
    await page.getByRole('button', { name: '创建账户' }).click()
    await page.getByLabel('服务地址', { exact: true }).fill(modelBase)
    await page.getByLabel('模型名称', { exact: true }).fill(MODEL)
    await page.getByLabel('API 密钥', { exact: true }).fill(secret)
    await page.getByLabel('单次调用费用上界（美元）').fill(CALL_MAX_USD)
    await page.getByRole('button', { name: '验证并保存' }).click()
    await page.getByText('已验证 · ' + MODEL).waitFor({ timeout: 30000 })
    await page.getByRole('button', { name: '设置', exact: true }).click()
    const keyFieldAfterSave = await page.getByLabel('API 密钥', { exact: true }).inputValue()
    if (keyFieldAfterSave !== '') throw new Error('API key input was not cleared after save')

    await page.getByRole('button', { name: '退出登录' }).click()
    await page.getByLabel('密码').fill('definitely-wrong-password')
    await page.getByRole('button', { name: '登录' }).click()
    await page.getByText('密码不正确').waitFor({ timeout: 5000 })
    await page.getByLabel('密码').fill('empirical-login-passphrase')
    await page.getByRole('button', { name: '登录' }).click()
    await page.getByLabel('助手名称').waitFor({ timeout: 5000 })

    await page.getByRole('button', { name: '助手', exact: true }).click()
    await page.getByLabel('输入消息').fill('Reply with exactly: EMPIRICAL_OK')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await page.getByRole('article').last().getByText('EMPIRICAL_OK').waitFor({ timeout: 45000 })

    // 端到端零环境变量验证场景 B（原始回归样本 + 浏览器上传文件夹 + Pi Agent Loop 工具调用 + 报告核验）与场景 C 追踪建立
    await page.getByLabel('输入消息').fill(REGRESSION_PROMPT)
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await page.getByText('委托草稿').last().waitFor({ timeout: 10000 })
    await page.getByLabel('项目与版本').fill('sample-agent-loop@1.0')
    await page.getByRole('button', { name: '$2', exact: true }).click()
    await page.getByRole('button', { name: '确认委托' }).click()
    await page.getByText('约定已生效').waitFor({ timeout: 10000 })

    await page.getByLabel('资料来源').selectOption('folder')
    await page.getByLabel('选择本地项目文件夹').setInputFiles(sampleDir)
    await page.getByText(/已准备只读快照/).waitFor({ timeout: 10000 })
    await page.getByLabel('允许外部模型处理').check()
    await page.getByRole('button', { name: '授予只读访问' }).click()
    await page.getByText(/2 个文件/).waitFor({ timeout: 10000 })
    await page.getByRole('button', { name: '资料已备齐，开始研究' }).click()

    await page.getByRole('heading', { name: /验收完成|部分可验证/ }).waitFor({ timeout: 120000 })
    const briefText = await page
      .getByRole('region', { name: '委托进展简报' })
      .textContent()
    await page.getByRole('button', { name: '阅读报告' }).click()
    const reader = page.getByRole('dialog', { name: '研究报告' })
    await reader.waitFor({ timeout: 10000 })

    const citationButtons = reader.locator('.citations button')
    const citationCount = await citationButtons.count()
    let verifiedCitation = false
    if (citationCount > 0) {
      await citationButtons.first().click()
      await reader.getByLabel('引用原文').waitFor({ timeout: 10000 })
      verifiedCitation = true
    }

    await reader.getByText(/持续追踪此设计结论/).click()
    if (process.env.AIDE_FUZZ_TRACK_REPO?.trim()) {
      await reader
        .getByLabel(/关联 GitHub 仓库或发布地址/)
        .fill(process.env.AIDE_FUZZ_TRACK_REPO.trim())
    }
    await reader.getByRole('button', { name: '以后影响这个设计再告诉我' }).click()
    await reader.getByText(/已绑定当前报告版本建立设计影响追踪/).waitFor({ timeout: 10000 })
    await reader.getByRole('button', { name: '关闭报告' }).click()

    const leaked = server.logs().includes(secret)
    if (leaked) throw new Error('Model key appeared in server logs')
    console.log(
      JSON.stringify({
        ok: true,
        model: MODEL,
        zeroEnvStartup: true,
        startedFrom: 'first-run account page',
        loginPageTested: true,
        realChatTested: true,
        scenarioBResearchTested: true,
        morningBriefRendered: Boolean(briefText?.includes('1 · 交付了什么')),
        citationCount,
        verifiedCitation,
        scenarioCTrackingConfigured: true,
        keyClearedFromForm: true,
        keyLeakedToLogs: false,
        canary: 'EMPIRICAL_OK',
      }),
    )
  } finally {
    await browser.close()
    await server.stop()
    rmSync(home, { recursive: true, force: true })
    rmSync(sampleParent, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
