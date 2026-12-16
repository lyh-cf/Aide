import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { expect } from '@playwright/test'

import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
export async function start(port = '0', env: NodeJS.ProcessEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'aide-web-'))
  const child = spawn(process.execPath, ['apps/server/dist/main.js'], {
    env: { ...process.env, PORT: port, AIDE_HOME: dir, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let logs = ''
  for (const stream of [child.stderr, child.stdout])
    stream.on('data', (chunk) => {
      logs += String(chunk)
    })
  const address = await Promise.race([
    once(child.stdout, 'data').then(([line]) => String(line).trim()),
    once(child, 'exit').then(() => {
      throw Error('Aide exited during startup')
    }),
  ])
  return {
    address,
    dir,
    logs: () => logs,
    async stop() {
      if (child.exitCode === null && !child.signalCode) {
        child.kill()
        await once(child, 'exit')
        rmSync(dir, { recursive: true, force: true })
      }
    },
  }
}

import type { Page } from '@playwright/test'
export const password = 'test-only-passphrase'
export async function setup(page: Page, address: string) {
  await page.goto(address)
  await page.getByLabel('密码').fill(password, { timeout: 2500 })
  await page.getByRole('button', { name: '创建账户' }).click()
  await expect(page.getByLabel('助手名称')).toBeVisible()
}
