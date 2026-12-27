import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readlinkSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, type Page } from 'playwright-core'

function isUsableChromeBinary(candidate: string): boolean {
  if (!existsSync(candidate)) return false
  if (process.platform !== 'darwin' || !candidate.includes('.app/Contents/MacOS/')) return true
  try {
    return readdirSync(join(candidate, '../../Frameworks')).length > 0
  } catch {
    return false
  }
}

export function resolveSystemChromePath(): string | undefined {
  const bundled = chromium.executablePath()
  if (bundled && isUsableChromeBinary(bundled)) return bundled
  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable']
  return candidates.find(isUsableChromeBinary)
}

export async function settlePage(page: Page): Promise<void> {
  await Promise.race([
    page.waitForLoadState('load').catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 700)),
  ])
  await page.waitForTimeout(120).catch(() => {})
}

export function resolvePersistentBrowserPid(profileDir: string): number | null {
  try {
    const lockTarget = readlinkSync(join(profileDir, 'SingletonLock'))
    const match = /-(\d+)$/.exec(lockTarget)
    if (match) {
      const pid = Number.parseInt(match[1]!, 10)
      if (Number.isInteger(pid) && pid > 1) return pid
    }
  } catch {}
  return null
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

function listChildPids(parentPid: number): number[] {
  try {
    const out = execFileSync('pgrep', ['-P', String(parentPid)], {
      encoding: 'utf8',
      timeout: 1000,
    }).trim()
    if (!out) return []
    return out
      .split(/\s+/)
      .map((s) => Number.parseInt(s, 10))
      .filter((n) => Number.isInteger(n) && n > 1)
  } catch {
    return []
  }
}

export async function forceReapBrowserPid(pid: number | null, profileDir: string): Promise<void> {
  const owner = resolvePersistentBrowserPid(profileDir)
  if (owner && owner !== pid) return
  if (pid && pid > 1 && pid !== process.pid) {
    const descendants = listChildPids(pid)
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {}
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
    for (const childPid of descendants) {
      if (childPid !== process.pid) {
        try {
          process.kill(childPid, 'SIGKILL')
        } catch {}
      }
    }
    const deadline = Date.now() + 1500
    while (Date.now() < deadline && isPidAlive(pid)) {
      await new Promise((r) => setTimeout(r, 20))
    }
  }
  const current = resolvePersistentBrowserPid(profileDir)
  if (current && (current !== pid || isPidAlive(current))) return
  for (const lockName of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try {
      rmSync(join(profileDir, lockName), { force: true })
    } catch {}
  }
}
