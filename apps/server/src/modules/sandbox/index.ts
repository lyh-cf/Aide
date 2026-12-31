import type Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { SandboxStatus } from '@aide/contracts'
import { trackSecrets } from '../../inference-guard.js'
import { collectForbiddenSecrets } from '../account/index.js'
import type { AttachmentService } from '../attachments/index.js'
import { assertSafeExtraReadPaths, assertSafeSandboxMounts, assertSafeStagingRoot, type SandboxMountSpec } from './mounts.js'
import {
  attachStdioProxyBridge,
  isAllowedEgressHost,
  isForbiddenSandboxHostname,
  isPublicSandboxAddress,
  resolvePublicProxyTarget,
  startSandboxProxy,
  type ProxyLookup,
  type SandboxEgressMode,
  type SandboxEgressPolicy,
  type SandboxProxy,
  type SandboxProxyOptions,
  type StdioProxyBridgeHandle,
} from './proxy.js'

import type { ArtifactService } from '../artifacts/index.js'
import { DEFAULT_SANDBOX_IMAGE, ensureSandboxImage, runtimeProbe } from './image.js'
import {
  IN_CONTAINER_GUARD,
  createContainerArgs,
  listContainers,
  createDockerRunner,
  createProxyBridgeSpawner,
  sandboxUser,
  type ProxyBridgeSession,
  type DockerRunner,
} from './container.js'
import {
  inputPlan,
  stageInputFiles,
  ingestOutputs,
  snapshotOutputs,
  SandboxOutputLimit,
  type InputScope,
  type SandboxOutputFile,
} from './staging.js'

export {
  assertSafeSandboxMounts,
  attachStdioProxyBridge,
  isAllowedEgressHost,
  isForbiddenSandboxHostname,
  isPublicSandboxAddress,
  resolvePublicProxyTarget,
  startSandboxProxy,
  type ProxyLookup,
  type SandboxEgressMode,
  type SandboxEgressPolicy,
  type SandboxMountSpec,
  type SandboxProxy,
  type SandboxProxyOptions,
  type StdioProxyBridgeHandle,
}

export { DEFAULT_SANDBOX_IMAGE, assertSafeExtraReadPaths, type DockerRunner, type SandboxOutputFile }
export { IN_CONTAINER_GUARD, IN_CONTAINER_STDIO_PROXY } from './container.js'

export const SANDBOX_IDLE_MS = 15 * 60 * 1000
export const DEFAULT_SANDBOX_FOREGROUND_WAIT_MS = 30_000
export const MAX_SANDBOX_TIMEOUT_SEC = 300
export const DEFAULT_SANDBOX_TIMEOUT_SEC = 120
export type SandboxCompletedResult = {
  ok: boolean
  timedOut: boolean
  exitCode: number | null
  stdout: string
  stderr: string
  outputs: SandboxOutputFile[]
}

export type SandboxExecResult = {
  ok: boolean
  degraded: boolean
  timedOut: boolean
  backgrounded?: boolean
  jobId?: string
  completion?: Promise<SandboxCompletedResult>
  exitCode: number | null
  stdout: string
  stderr: string
  outputs: SandboxOutputFile[]
  message?: string
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel)
}

type SessionState = {
  runId: string
  containerId: string
  stagingDir: string
  inputsDir: string
  outputsDir: string
  proxy: SandboxProxy
  proxyBridge: ProxyBridgeSession
  stagedFiles: Map<string, string>
  lastUsed: number
}

export type SandboxOptions = {
  runner?: DockerRunner
  stagingRoot?: string
  idleTimeoutMs?: number
  probeCacheMs?: number
  foregroundWaitMs?: number
  proxyOptions?: SandboxProxyOptions
  userHome?: string
}

type SandboxConfig = SandboxOptions & {
  db: Database.Database
  home: string
  attachments: AttachmentService
  artifacts?: ArtifactService
}

type Execution = InputScope &
  (
    | {
        language: 'python' | 'sh'
        code: string
      }
    | { command: readonly string[] }
  ) & {
    timeoutSeconds?: number | null
    background?: boolean
    foregroundWaitMs?: number
    egressPolicy?: SandboxEgressPolicy
  }

const localRuns = new Set<string>()

export function openSandbox(
  ...args: [SandboxConfig] | [Database.Database, string, AttachmentService, SandboxOptions?]
) {
  const config: SandboxConfig =
    args.length === 1 ? args[0] : { ...args[3], db: args[0], home: args[1], attachments: args[2] }
  const { db, home, attachments, artifacts, ...options } = config
  const baseTmp = existsSync('/tmp') ? realpathSync('/tmp') : realpathSync(tmpdir())
  const owner = randomUUID()
  const homeTag = createHash('sha256').update(home).digest('hex').slice(0, 12)
  const rawStagingRoot = options.stagingRoot ?? join(baseTmp, `aide-sbx-${homeTag}`)
  assertSafeStagingRoot(rawStagingRoot, home, options.userHome)
  mkdirSync(rawStagingRoot, { recursive: true, mode: 0o700 })
  chmodSync(rawStagingRoot, 0o700)
  const stagingRoot = realpathSync(rawStagingRoot)
  const dockerConfigDir = join(stagingRoot, '.docker-client')
  mkdirSync(dockerConfigDir, { recursive: true, mode: 0o700 })

  const runDocker = options.runner ?? createDockerRunner(dockerConfigDir)
  const spawnProxyBridge = createProxyBridgeSpawner(dockerConfigDir)
  let shuttingDown = false
  const idleTimeoutMs = options.idleTimeoutMs ?? SANDBOX_IDLE_MS
  const probeCacheMs = options.probeCacheMs ?? 10_000
  const defaultForegroundWaitMs = options.foregroundWaitMs ?? DEFAULT_SANDBOX_FOREGROUND_WAIT_MS
  const sessions = new Map<string, SessionState>()
  const sessionLocks = new Map<string, Promise<void>>()
  const activeControllers = new Set<AbortController>()
  const backgroundCompletions = new Set<Promise<unknown>>()

  let proxy: SandboxProxy | null = null
  let startingProxy: Promise<SandboxProxy> | undefined
  const { probeRuntime, invalidate } = runtimeProbe(runDocker, probeCacheMs)

  async function status(opts: boolean | { refresh?: boolean } = {}): Promise<SandboxStatus> {
    const current = await probeRuntime(typeof opts === 'boolean' ? opts : Boolean(opts.refresh))
    return SandboxStatus.parse({
      available: current.available,
      runtime: current.runtime,
      version: current.version,
      image: current.image,
      imageReady: current.imageReady,
      activeContainers: sessions.size,
      proxyRunning: proxy !== null || sessions.size > 0,
      message: current.message,
    })
  }

  async function removeContainerSafe(containerId: string | null | undefined) {
    if (!containerId || !/^[a-f0-9]{12,64}$/i.test(containerId)) return
    await runDocker(['container', 'rm', '--force', '--volumes', containerId], { timeoutMs: 5000 }).catch(() => {})
  }

  function removeStagingSafe(dir: string | null | undefined) {
    if (!dir) return
    try {
      if (isInsideRoot(stagingRoot, dir)) {
        rmSync(dir, { recursive: true, force: true })
        return
      }
      if (existsSync(dir) && !lstatSync(dir).isSymbolicLink()) {
        const realDir = realpathSync(dir)
        if (isInsideRoot(stagingRoot, realDir)) {
          rmSync(realDir, { recursive: true, force: true })
        }
      }
    } catch {}
  }

  async function reconcileOrphans(): Promise<number> {
    const runtime = await probeRuntime()
    if (!db.open || shuttingDown) return 0
    const containers = runtime.available ? await listContainers(runDocker, `aide.sandbox.home=${homeTag}`) : []
    if (!db.open) return 0
    const rows = db
      .prepare("SELECT id, pid, stagingDir FROM sandbox_runs WHERE state IN ('starting','active')")
      .all() as { id: string; pid: number; stagingDir: string }[]
    const live = new Set<string>()
    for (const row of rows) {
      if (row.pid === process.pid) {
        if (localRuns.has(row.id)) live.add(row.id)
      } else {
        try {
          process.kill(row.pid, 0)
          live.add(row.id)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') live.add(row.id)
        }
      }
    }
    for (const { id, run } of containers) {
      if (!live.has(run)) await removeContainerSafe(id)
    }
    const stale = rows.filter((row) => !live.has(row.id))
    for (const row of stale) {
      removeStagingSafe(row.stagingDir)
      if (db.open) db.prepare("UPDATE sandbox_runs SET state='stopped', lastUsed=? WHERE id=?").run(Date.now(), row.id)
    }
    return stale.length
  }

  async function destroySession(scope: string) {
    const existing = sessions.get(scope)
    if (!existing) return
    sessions.delete(scope)
    localRuns.delete(existing.runId)
    await existing.proxyBridge.close().catch(() => {})
    await existing.proxy.close().catch(() => {})
    await removeContainerSafe(existing.containerId)
    removeStagingSafe(existing.stagingDir)
    if (db.open) {
      db.prepare("UPDATE sandbox_runs SET state='stopped', lastUsed=? WHERE id=?").run(Date.now(), existing.runId)
    }
  }

  async function reapIdle(now = Date.now()): Promise<number> {
    const expiredScopes: string[] = []
    for (const [scope, session] of sessions.entries()) {
      if (sessionLocks.has(scope)) continue
      if (now - session.lastUsed >= idleTimeoutMs) {
        expiredScopes.push(scope)
      }
    }
    for (const scope of expiredScopes) {
      await destroySession(scope)
    }
    return expiredScopes.length
  }

  const reaperTimer = setInterval(
    () => {
      void reapIdle().catch(() => {})
    },
    Math.min(60_000, Math.max(500, Math.floor(idleTimeoutMs / 2))),
  )
  reaperTimer.unref()

  const startup = reconcileOrphans().catch(() => 0)

  async function ensureSession(
    scope: string,
    image: string,
    imageReady: boolean,
    signal?: AbortSignal,
  ): Promise<SessionState> {
    const current = sessions.get(scope)
    if (current) {
      if (current.proxyBridge.alive()) {
        const check = await runDocker(['inspect', '--format', '{{.State.Running}}', current.containerId], {
          timeoutMs: 3000,
          signal,
        })
        if (check.code === 0 && check.stdout.trim() === 'true') {
          return current
        }
      }
      await destroySession(scope)
    }

    if (!imageReady) {
      image = await ensureSandboxImage(runDocker)
      imageReady = !process.env.AIDE_SANDBOX_IMAGE?.trim()
      invalidate()
    }
    if (shuttingDown) throw Error('沙盒已关闭')
    proxy ??= await (startingProxy ??= startSandboxProxy(options.proxyOptions).finally(() => {
      startingProxy = undefined
    }))

    const runId = randomUUID()
    const shortRunTag = runId.replace(/-/g, '').slice(0, 10)
    const stagingDir = join(stagingRoot, `s-${shortRunTag}`)
    const inputsDir = join(stagingDir, 'inputs')
    const outputsDir = join(stagingDir, 'outputs')
    mkdirSync(inputsDir, { recursive: true, mode: 0o755 })
    mkdirSync(outputsDir, { recursive: true, mode: 0o777 })
    chmodSync(stagingDir, 0o755)
    chmodSync(inputsDir, 0o755)
    chmodSync(outputsDir, 0o777)

    const mountSpecs: SandboxMountSpec[] = [
      { source: inputsDir, target: '/inputs', readOnly: true },
      { source: outputsDir, target: '/outputs', readOnly: false },
    ]
    try {
      assertSafeSandboxMounts(mountSpecs, {
        stagingRoot,
        aideHome: home,
        userHome: options.userHome,
      })
    } catch (error) {
      removeStagingSafe(stagingDir)
      throw error
    }

    const now = Date.now()
    db.prepare(
      "INSERT INTO sandbox_runs(id,scope,containerId,stagingDir,pid,state,created,lastUsed) VALUES(?,?,NULL,?,?,'starting',?,?)",
    ).run(runId, scope, stagingDir, process.pid, now, now)

    localRuns.add(runId)
    const createArgs = createContainerArgs({
      image,
      imageReady,
      homeTag,
      owner,
      runId,
      inputsDir,
      outputsDir,
      idleTimeoutMs,
    })
    const created = await runDocker(createArgs, {
      timeoutMs: imageReady ? 10000 : 90000,
      signal,
    })
    const containerId = created.stdout.trim().split('\n').at(-1)?.trim() ?? ''
    if (created.code !== 0 || !/^[a-f0-9]{12,64}$/i.test(containerId)) {
      removeStagingSafe(stagingDir)
      localRuns.delete(runId)
      db.prepare("UPDATE sandbox_runs SET state='stopped', lastUsed=? WHERE id=?").run(Date.now(), runId)
      throw Error(`创建沙盒容器失败：${created.stderr.trim() || '未返回有效容器 ID'}`)
    }

    let proxyBridge: ProxyBridgeSession | null = null
    let sessionProxy: SandboxProxy | null = null
    try {
      const inspected = await runDocker(['inspect', '--format', '{{json .HostConfig}}', containerId], {
        timeoutMs: 5000,
        signal,
      })
      if (inspected.code !== 0) {
        throw Error('无法校验容器安全配置')
      }
      const hostConfig = JSON.parse(inspected.stdout.trim()) as {
        NetworkMode?: string
        Privileged?: boolean
        ReadonlyRootfs?: boolean
        CapDrop?: string[]
        SecurityOpt?: string[]
        Binds?: string[] | null
        Mounts?: { Type?: string; Source?: string; Target?: string; ReadOnly?: boolean }[]
      }
      if (
        hostConfig.Privileged ||
        !hostConfig.ReadonlyRootfs ||
        hostConfig.NetworkMode !== 'none' ||
        !hostConfig.CapDrop?.includes('ALL') ||
        !hostConfig.SecurityOpt?.some((opt) => opt.includes('no-new-privileges')) ||
        (hostConfig.Binds?.length ?? 0) > 0
      ) {
        throw Error('容器安全基线校验未通过')
      }
      const actualMounts: SandboxMountSpec[] = (hostConfig.Mounts ?? []).map((m) => ({
        source: String(m.Source ?? ''),
        target: String(m.Target ?? ''),
        readOnly: Boolean(m.ReadOnly),
      }))
      assertSafeSandboxMounts(actualMounts, {
        stagingRoot,
        aideHome: home,
        userHome: options.userHome,
      })

      if (
        actualMounts.some((m) => m.source !== (m.target === '/inputs' ? inputsDir : outputsDir)) ||
        hostConfig.Mounts?.some((m) => m.Type !== 'bind')
      )
        throw Error('容器实际挂载与当前会话不符')

      const started = await runDocker(['start', containerId], { timeoutMs: 10000, signal })
      if (started.code !== 0) {
        throw Error(`启动沙盒容器失败：${started.stderr.trim() || '未知错误'}`)
      }
      sessionProxy = await startSandboxProxy({
        ...options.proxyOptions,
        egressPolicy: { mode: 'none' },
      })
      proxyBridge = await spawnProxyBridge({
        containerId,
        hostProxyPort: sessionProxy.port,
        signal,
      })
    } catch (error) {
      await proxyBridge?.close().catch(() => {})
      await sessionProxy?.close().catch(() => {})
      await removeContainerSafe(containerId)
      removeStagingSafe(stagingDir)
      localRuns.delete(runId)
      db.prepare("UPDATE sandbox_runs SET state='stopped', lastUsed=? WHERE id=?").run(Date.now(), runId)
      throw error
    }

    const activeAt = Date.now()
    db.prepare("UPDATE sandbox_runs SET containerId=?, state='active', lastUsed=? WHERE id=?").run(
      containerId,
      activeAt,
      runId,
    )
    const session: SessionState = {
      runId,
      containerId,
      stagingDir,
      inputsDir,
      outputsDir,
      proxy: sessionProxy!,
      proxyBridge,
      stagedFiles: new Map(),
      lastUsed: activeAt,
    }
    sessions.set(scope, session)
    return session
  }

  // Keep the attempt's tracker on the host, separate from script input and mounts.
  async function exec(
    input: Execution, signal?: AbortSignal, secrets = trackSecrets(() => collectForbiddenSecrets(home)),
  ): Promise<SandboxExecResult> {
    if (shuttingDown) throw Error('沙盒已关闭')
    if (input.extraReadPaths?.length) inputPlan(db, home, attachments, input)
    await startup
    const language = 'language' in input ? input.language : 'sh'
    const code =
      'code' in input ? input.code : input.command.map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'").join(' ')
    const timeoutSec = Math.max(
      1,
      Math.min(MAX_SANDBOX_TIMEOUT_SEC, Math.floor(input.timeoutSeconds ?? DEFAULT_SANDBOX_TIMEOUT_SEC)),
    )
    const foregroundWaitMs = Math.max(0, input.foregroundWaitMs ?? defaultForegroundWaitMs)

    const runtime = await probeRuntime(false)
    if (!runtime.available) {
      return {
        ok: false,
        degraded: true,
        timedOut: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        outputs: [],
        message:
          '容器沙盒当前不可用：未检测到正在运行的 Docker 或 OrbStack 守护进程。请启动 OrbStack 或 Docker Desktop 后重试。为保护本机文件与密钥安全，Aide 绝不在宿主机裸环境回退执行脚本；若只需读取 PDF、Word（.docx）、Excel（.xlsx）、CSV 或文本附件，请改用 file_read 工具。',
      }
    }

    const scope =
      'topic' in input
        ? `topic:${input.topic}`
        : 'delegationRun' in input
          ? `run:${input.delegationRun}`
          : `session:${input.sessionKey}`
    const previous = sessionLocks.get(scope) ?? Promise.resolve()
    let releaseLock!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseLock = resolve
    })
    const chained = previous.then(() => gate)
    sessionLocks.set(scope, chained)
    let handedToBackground = false
    const releaseScopeLock = () => {
      releaseLock()
      if (sessionLocks.get(scope) === chained) {
        sessionLocks.delete(scope)
      }
    }
    await previous

    try {
      if (shuttingDown) throw Error('沙盒已关闭')
      const session = await ensureSession(scope, runtime.image, runtime.imageReady, signal)
      const plannedInputs = inputPlan(db, home, attachments, input)
      await stageInputFiles(session, plannedInputs)
      if (shuttingDown) throw Error('沙盒已关闭')
      secrets.refresh()
      const effectiveEgress: SandboxEgressPolicy =
        input.egressPolicy ?? (plannedInputs.size > 0 ? { mode: 'none' } : { mode: 'public' })
      session.proxy.setPolicy(effectiveEgress)
      let beforeOutputs
      try {
        beforeOutputs = snapshotOutputs(session.outputsDir, signal)
      } catch (cause) {
        if (cause instanceof SandboxOutputLimit) await destroySession(scope)
        throw cause
      }

      const execArgs = [
        'exec',
        '-i',
        `--user=${sandboxUser}`,
        '--workdir=/work',
        session.containerId,
        'python3',
        '-I',
        '-B',
        '-S',
        '-c',
        IN_CONTAINER_GUARD,
        language,
        String(timeoutSec),
        String(session.proxyBridge.port),
      ]

      const execController = new AbortController()
      const onCallerAbort = () => execController.abort()
      if (signal?.aborted) execController.abort()
      else signal?.addEventListener('abort', onCallerAbort, { once: true })

      const finishRun = async (): Promise<SandboxCompletedResult> => {
        try {
          const result = await runDocker(execArgs, {
            timeoutMs: (timeoutSec + 3) * 1000,
            stdin: JSON.stringify(code) + '\n',
            keepStdinOpen: true,
            signal: execController.signal,
          })
          const now = Date.now()
          session.lastUsed = now
          if (db.open) {
            db.prepare('UPDATE sandbox_runs SET lastUsed=? WHERE id=?').run(now, session.runId)
          }
          const timedOut = result.timedOut || result.code === 124
          if (result.timedOut || execController.signal.aborted) {
            await destroySession(scope)
          }
          const outputs = await ingestOutputs(
            attachments, session.outputsDir, beforeOutputs, secrets, [result.stdout, result.stderr], execController.signal,
          )
          // Chat and delegation calls own their own receipt and approval transaction.
          if (artifacts && !('turnId' in input) && !('delegationRun' in input))
            db.transaction(() => {
              for (const output of outputs) artifacts.registerAttachment({ attachmentId: output.id, title: output.name })
            }).immediate()
          return {
            ok: result.code === 0 && !timedOut,
            timedOut,
            exitCode: result.code,
            stdout: result.stdout,
            stderr: result.stderr,
            outputs,
          }
        } catch (cause) {
          // The directory may be too large even to enumerate. Retire the private
          // mount so a rejected batch cannot block every later call on this topic.
          if (cause instanceof SandboxOutputLimit || execController.signal.aborted) await destroySession(scope)
          throw cause
        } finally {
          session.proxy.setPolicy({ mode: 'none' })
          signal?.removeEventListener('abort', onCallerAbort)
          activeControllers.delete(execController)
          releaseScopeLock()
        }
      }

      activeControllers.add(execController)
      const completion = finishRun()
      const promoteToBackground = (): SandboxExecResult => {
        handedToBackground = true
        signal?.removeEventListener('abort', onCallerAbort)
        const tracked = completion
          .catch(() => {})
          .finally(() => {
            backgroundCompletions.delete(tracked)
          })
        backgroundCompletions.add(tracked)
        return {
          ok: true,
          degraded: false,
          timedOut: false,
          backgrounded: true,
          jobId: randomUUID(),
          completion,
          exitCode: null,
          stdout: '',
          stderr: '',
          outputs: [],
        }
      }

      if (input.background) {
        return promoteToBackground()
      }

      if (timeoutSec * 1000 > foregroundWaitMs) {
        let timer: ReturnType<typeof setTimeout> | undefined
        const raced = await Promise.race([
          completion.then((done) => ({ kind: 'done' as const, done })),
          new Promise<{ kind: 'background' }>((resolve) => {
            timer = setTimeout(() => resolve({ kind: 'background' }), foregroundWaitMs)
            timer.unref?.()
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer)
        })
        if (raced.kind === 'background' && !signal?.aborted) {
          return promoteToBackground()
        }
        if (raced.kind === 'done') {
          return {
            ...raced.done,
            degraded: false,
            backgrounded: false,
          }
        }
      }

      const settled = await completion
      return {
        ...settled,
        degraded: false,
        backgrounded: false,
      }
    } catch (error) {
      if (!handedToBackground) {
        releaseScopeLock()
      }
      throw error
    }
  }

  async function waitForBackgroundJobs() {
    while (backgroundCompletions.size > 0) {
      await Promise.allSettled([...backgroundCompletions])
    }
  }

  async function shutdown() {
    shuttingDown = true
    clearInterval(reaperTimer)
    await startup
    for (const ctrl of activeControllers) {
      ctrl.abort()
    }
    activeControllers.clear()
    await waitForBackgroundJobs()
    await Promise.allSettled(sessionLocks.values())
    for (const scope of [...sessions.keys()]) {
      await destroySession(scope)
    }
    for (const { id } of await listContainers(runDocker, `aide.sandbox.owner=${owner}`)) await removeContainerSafe(id)
    if (proxy) {
      await proxy.close()
      proxy = null
    }
  }

  return {
    status,
    exec,
    hasActiveRuns: () => activeControllers.size > 0 || sessionLocks.size > 0,
    reapIdle,
    reconcileOrphans,
    waitForBackgroundJobs,
    shutdown,
    stagingRoot,
  }
}

export type SandboxService = Omit<ReturnType<typeof openSandbox>, 'hasActiveRuns'> & {
  hasActiveRuns?: () => boolean
}
