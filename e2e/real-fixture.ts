import { readFileSync } from 'node:fs'
import { expect, type Page } from '@playwright/test'
import { password, setup, start } from './fixture.js'

export const realModelBase = process.env.AIDE_FUZZ_MODEL_BASE?.trim() ?? ''
export const realModel = process.env.AIDE_FUZZ_MODEL_NAME?.trim() || 'DeepSeek-V4.1-Flash'

function requireModelBase() {
  if (!realModelBase) throw new Error('Set AIDE_FUZZ_MODEL_BASE for real-model checks')
  return realModelBase
}

function modelKey() {
  const path = process.env.AIDE_FUZZ_MODEL_KEY_FILE
  if (!path) throw new Error('Set AIDE_FUZZ_MODEL_KEY_FILE to a local secret file for real-model checks')
  return readFileSync(path, 'utf8').trim()
}

export async function startReal(port = '0', env: NodeJS.ProcessEnv = {}) {
  return start(port, { ...env, AIDE_MODEL_BASE: requireModelBase() })
}

export async function configureRealModel(page: Page) {
  await page.getByLabel('服务地址', { exact: true }).fill(requireModelBase())
  await page.getByLabel('模型名称', { exact: true }).fill(realModel)
  await page.getByLabel('API 密钥', { exact: true }).fill(modelKey())
  await page.getByRole('button', { exact: true, name: '验证并保存' }).click()
  await expect(page.getByText('已验证 · ' + realModel)).toBeVisible({ timeout: 30000 })
  await page.getByRole('button', { exact: true, name: '设置' }).click()
  await expect(page.getByLabel('API 密钥', { exact: true })).toHaveValue('')
}

export async function setupReal(page: Page, address: string) {
  await setup(page, address)
  await configureRealModel(page)
}

export async function logoutAndLogin(page: Page) {
  await page.getByRole('button', { exact: true, name: '退出登录' }).click()
  await expect(page.getByLabel('密码', { exact: true })).toBeVisible()
  await page.getByLabel('密码', { exact: true }).fill(password)
  await page.getByRole('button', { exact: true, name: '登录' }).click()
  await expect(page.getByLabel('助手名称', { exact: true })).toBeVisible()
}
