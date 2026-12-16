import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from '@playwright/test'

const MODEL_BASE = 'https://pre-tokens.hellobike.cn/v1'
const MODEL = 'DeepSeek-V4.1-Flash'

function keyFile() {
  const path = process.env.AIDE_FUZZ_MODEL_KEY_FILE
  if (!path) throw new Error('Set AIDE_FUZZ_MODEL_KEY_FILE to a local secret file')
  return path
}

async function startServer(home: string) {
  const child = spawn(process.execPath, ['apps/server/dist/main.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: '0',
      AIDE_HOME: home,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let logs = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (logs += String(chunk)))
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

async function main() {
  const secretPath = keyFile()
  const secret = readFileSync(secretPath, 'utf8').trim()
  if (!secret) throw new Error('Model key file is empty')
  const home = mkdtempSync(join(tmpdir(), 'aide-real-smoke-'))
  const server = await startServer(home)
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await page.goto(server.address)
    await page.getByLabel('密码').fill('empirical-login-passphrase')
    await page.getByRole('button', { name: '创建账户' }).click()
    await page.getByLabel('服务地址').fill(MODEL_BASE)
    await page.getByLabel('模型名称').fill(MODEL)
    await page.getByLabel('API 密钥').fill(secret)
    await page.getByRole('button', { name: '验证并保存' }).click()
    await page.getByText('已验证 · ' + MODEL).waitFor({ timeout: 30000 })
    const keyFieldAfterSave = await page.getByLabel('API 密钥').inputValue()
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
    await page.getByRole('button', { name: '发送' }).click()
    await page.getByRole('article').last().getByText('EMPIRICAL_OK').waitFor({ timeout: 30000 })

    const leaked = server.logs().includes(secret)
    if (leaked) throw new Error('Model key appeared in server logs')
    console.log(JSON.stringify({
      ok: true,
      model: MODEL,
      startedFrom: 'first-run account page',
      loginPageTested: true,
      realChatTested: true,
      keyClearedFromForm: true,
      keyLeakedToLogs: false,
      canary: 'EMPIRICAL_OK',
    }))
  } finally {
    await browser.close()
    await server.stop()
    rmSync(home, { recursive: true, force: true })
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
