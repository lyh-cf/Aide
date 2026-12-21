import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { expect, type Page } from '@playwright/test'
import { scriptedServer } from './model-fixture.js'

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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

export async function startWithDelegationModel(port = '0', env: NodeJS.ProcessEnv = {}) {
  const provider = await scriptedServer((results, _raw, question) => {
    if (results.length) return
    return {
      name: 'create_delegation',
      args: {
        title: question.slice(0, 48),
        instruction: question,
        acceptance: '按要求整理结论并附来源或产物',
        schedule: 'daily',
        time_of_day: '09:00',
      },
    }
  })
  provider.answer = '已为你准备好。'
  const { base } = provider
  const server = await start(port, { AIDE_MODEL_BASE: base, ...env })
  writeFileSync(
    join(server.dir, 'model.secret'),
    JSON.stringify({ base, model: 'sample', key: 'sk-test' }),
    { mode: 0o600 },
  )
  return {
    ...server,
    async stop() {
      await server.stop()
      provider.close()
    },
  }
}

export const password = 'test-only-passphrase'
export async function setup(page: Page, address: string) {
  await page.goto(address)
  await page.getByLabel('密码', { exact: true }).fill(password, { timeout: 2500 })
  await page.getByRole('button', { exact: true, name: '创建账户' }).click()
  await expect(page.getByLabel('助手名称', { exact: true })).toBeVisible()
}

export function sourceTime(created: number) {
  return new Date(created).toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  })
}
