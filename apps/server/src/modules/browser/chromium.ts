import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readlinkSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, type CDPSession, type Page } from 'playwright-core'

export type ChromiumChannel = Pick<CDPSession, 'on' | 'send'>
type AttachedTarget = { sessionId: string; targetInfo: { type: string; targetId: string } }
type FlatSession = ChromiumChannel & Pick<CDPSession, 'off'> & {
  createChildSession(sessionId: string): FlatSession
  dispose(): void
}

// Playwright Core 1.58.2 exposes only send(method, params). Flattened sessions need the
// sessionId on the CDP envelope, not inside params. Reuse its in-process CRConnection
// multiplexer, without exposing a debugging port or using Target.sendMessageToTarget.
function flatSession(cdp: CDPSession) {
  const client = cdp as CDPSession & { _connection?: { toImpl?(session: CDPSession): { _session?: FlatSession } } }
  const raw = client._connection?.toImpl?.(cdp)?._session
  if (!client._connection) return undefined // Protocol-free test doubles.
  if (!raw?.createChildSession) throw Error('无法路由 Chromium 子会话')
  return raw
}

const autoAttach = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }
// Chromium 145 exposes dedicated workers' network requests on the owning document.
// Their own targets support neither Fetch.enable nor Target.closeTarget.
const fetchTargets = new Set(['page', 'iframe', 'service_worker', 'shared_worker'])
const DEFAULT_GUARD_TIMEOUT_MS = 5_000

export function bounded<T>(command: Promise<T>, timeoutMs = DEFAULT_GUARD_TIMEOUT_MS) {
  let timer: NodeJS.Timeout
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Error('浏览器防护命令超时')), timeoutMs)
    timer.unref()
  })
  return Promise.race([command, timeout]).finally(() => clearTimeout(timer))
}

// Bound each await by the same deadline so a late result cannot start the next CDP command.
export function guardDeadline(timeoutMs = DEFAULT_GUARD_TIMEOUT_MS) {
  const until = performance.now() + timeoutMs
  return <T>(command: Promise<T>) => bounded(command, Math.max(1, Math.ceil(until - performance.now())))
}

export async function guardChildTargets(
  cdp: CDPSession,
  install: (child: ChromiumChannel, pageId: string | undefined, main: boolean) => Promise<void>,
  pages: ReadonlyMap<string, Page>,
  wait: ReturnType<typeof guardDeadline>,
  pageId?: string,
) {
  const root = flatSession(cdp)
  if (!root) return
  const closeTarget = (targetId: string) => root.send('Target.closeTarget', { targetId })
  function watch(parent: FlatSession, owner: string | undefined) {
    const children = new Map<string, () => void>()
    const detached = ({ sessionId }: { sessionId: string }) => children.get(sessionId)?.()
    async function attached({ sessionId, targetInfo: { type, targetId } }: AttachedTarget) {
      const child = parent.createChildSession(sessionId)
      const page = type === 'page' ? targetId : owner
      const release = watch(child, page)
      children.set(sessionId, () => {
        children.delete(sessionId)
        release()
        child.dispose()
      })
      let detach = false
      try {
        if (!fetchTargets.has(type) && type !== 'tab') return
        const ready = guardDeadline()
        if (type !== 'tab') await ready(install(child, page, type === 'page'))
        if (children.has(sessionId)) await ready(child.send('Target.setAutoAttach', autoAttach))
      } catch {
        if (!children.has(sessionId)) return
        const closed = await bounded(closeTarget(targetId)).catch(() => null)
        detach = (!closed || closed.success === false) && children.has(sessionId)
        if (detach && page && (type === 'iframe' || type === 'page')) {
          const affected = pages.get(page)
          if (affected) await bounded(affected.close()).catch(() => {})
          else if (type === 'iframe') await bounded(closeTarget(page)).catch(() => {})
        }
      } finally {
        await bounded(child.send('Runtime.runIfWaitingForDebugger')).catch(() => {})
        if (detach && children.has(sessionId)) {
          await bounded(parent.send('Target.detachFromTarget', { sessionId })).catch(() => {})
          children.get(sessionId)?.()
        }
      }
    }
    parent.on('Target.detachedFromTarget', detached)
    parent.on('Target.attachedToTarget', attached)
    return () => {
      parent.off?.('Target.attachedToTarget', attached)
      parent.off?.('Target.detachedFromTarget', detached)
      for (const close of children.values()) close()
    }
  }
  const release = watch(root, pageId)
  try {
    await wait(root.send('Target.setAutoAttach', autoAttach))
  } catch (error) {
    release()
    throw error
  }
  return release
}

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
