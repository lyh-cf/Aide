import { chromium } from '@playwright/test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { render } from './reader.mjs'

export async function openBrowser() {
  const home = mkdtempSync(join(tmpdir(), 'aide-browser-job-'))
  let server
  try {
    server = await chromium.launchServer({
      host: '127.0.0.1', port: 0, headless: true, chromiumSandbox: true, timeout: 10000,
      downloadsPath: home, env: { PATH: process.env.PATH, HOME: home, TMPDIR: home },
    })
    const browser = await chromium.connect(server.wsEndpoint(), { timeout: 5000 })
    return { browser, server, home }
  } catch (error) {
    await server?.kill()
    removeHome(home)
    throw error
  }
}

export function removeHome(home) {
  rmSync(home, { recursive: true, force: true })
  if (existsSync(home)) throw Error('未清理实验目录')
}

async function waitForExit(pid) {
  const deadline = performance.now() + 2500
  for (;;) {
    try {
      process.kill(-pid, 0)
    } catch (error) {
      if (error.code === 'ESRCH') return
      throw error
    }
    if (performance.now() >= deadline) throw Error('浏览器进程组未退出')
    await delay(20)
  }
}

export async function supervisedRead(key, signal, onLaunch) {
  const job = await openBrowser()
  const { browser, server, home } = job
  let timer
  let forced
  const stop = () => {
    timer = setTimeout(() => {
      forced = server.kill()
    }, 250)
  }
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()
  let result
  try {
    onLaunch(job)
    if (signal.aborted) throw signal.reason
    result = await render(browser, key, signal)
  } catch (error) {
    throw signal.aborted ? signal.reason : error
  } finally {
    try {
      await (forced ?? server.close())
      await waitForExit(server.process().pid)
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      removeHome(home)
    }
  }
  if (signal.aborted) throw signal.reason
  return result
}
