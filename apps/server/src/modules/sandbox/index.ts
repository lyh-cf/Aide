import type Database from 'better-sqlite3'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { MediaRef, SandboxStatus, safeSandboxFileName } from '@aide/contracts'
import type { AttachmentService } from '../attachments/index.js'
import { assertSafeSandboxMounts, type SandboxMountSpec } from './mounts.js'
import {
  attachStdioProxyBridge,
  isForbiddenSandboxHostname,
  isPublicSandboxAddress,
  resolvePublicProxyTarget,
  startSandboxProxy,
  type ProxyLookup,
  type SandboxProxy,
  type SandboxProxyOptions,
  type StdioProxyBridgeHandle,
} from './proxy.js'

export {
  assertSafeSandboxMounts,
  attachStdioProxyBridge,
  isForbiddenSandboxHostname,
  isPublicSandboxAddress,
  resolvePublicProxyTarget,
  startSandboxProxy,
  type ProxyLookup,
  type SandboxMountSpec,
  type SandboxProxy,
  type SandboxProxyOptions,
  type StdioProxyBridgeHandle,
}

export const DEFAULT_SANDBOX_IMAGE = 'python:3.12-slim'
export const FALLBACK_SANDBOX_IMAGES = [
  'python:3.12-slim',
  'python:3',
  'python@sha256:4c47124a8391cb7a9f571164147d154777cf012a4ece5f86097130d7a4478111',
] as const
export const SANDBOX_IDLE_MS = 15 * 60 * 1000
export const DEFAULT_SANDBOX_FOREGROUND_WAIT_MS = 30_000
export const MAX_SANDBOX_TIMEOUT_SEC = 300
export const DEFAULT_SANDBOX_TIMEOUT_SEC = 120
const MAX_CAPTURE_BYTES = 256 * 1024

export type DockerExecResult = {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

export type DockerRunner = (
  args: string[],
  options: { timeoutMs: number; stdin?: string; signal?: AbortSignal },
) => Promise<DockerExecResult>

export type SandboxOutputFile = {
  id: string
  name: string
  mime: string
  size: number
  url: string
}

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

export const IN_CONTAINER_STDIO_PROXY = [
  'import os, pathlib, socket, struct, sys, threading',
  'out_lock = threading.Lock()',
  'stdout_raw = sys.stdout.buffer',
  'stdin_raw = sys.stdin.buffer',
  'conns = {}',
  'conns_lock = threading.Lock()',
  'next_id = 0',
  'def send_frame(ftype, cid, data=b""):',
  '    hdr = struct.pack(">BII", ftype, cid, len(data))',
  '    with out_lock:',
  '        try:',
  '            stdout_raw.write(hdr)',
  '            if data:',
  '                stdout_raw.write(data)',
  '            stdout_raw.flush()',
  '        except OSError:',
  '            pass',
  'def safe_close(sock):',
  '    try:',
  '        sock.close()',
  '    except OSError:',
  '        pass',
  'def pump_client(cid, cli):',
  '    try:',
  '        while True:',
  '            chunk = cli.recv(32768)',
  '            if not chunk:',
  '                send_frame(3, cid)',
  '                break',
  '            send_frame(2, cid, chunk)',
  '    except OSError:',
  '        send_frame(4, cid)',
  'def read_exact(n):',
  '    buf = bytearray()',
  '    while len(buf) < n:',
  '        part = stdin_raw.read(n - len(buf))',
  '        if not part:',
  '            return None',
  '        buf.extend(part)',
  '    return bytes(buf)',
  'srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)',
  'srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)',
  'srv.bind(("127.0.0.1", 0))',
  'srv.listen(64)',
  'port = srv.getsockname()[1]',
  'port_file = pathlib.Path(os.environ.get("AIDE_PROXY_PORT_FILE", "/tmp/.aide-proxy-port"))',
  'try:',
  '    port_file.write_text(str(port), encoding="ascii")',
  'except OSError:',
  '    pass',
  'send_frame(0, 0, str(port).encode("ascii"))',
  'def accept_loop():',
  '    global next_id',
  '    while True:',
  '        try:',
  '            cli, _ = srv.accept()',
  '        except OSError:',
  '            break',
  '        with conns_lock:',
  '            next_id += 1',
  '            cid = next_id',
  '            conns[cid] = cli',
  '        send_frame(1, cid)',
  '        threading.Thread(target=pump_client, args=(cid, cli), daemon=True).start()',
  'threading.Thread(target=accept_loop, daemon=True).start()',
  'while True:',
  '    hdr = read_exact(9)',
  '    if hdr is None:',
  '        break',
  '    ftype, cid, length = struct.unpack(">BII", hdr)',
  '    payload = read_exact(length) if length > 0 else b""',
  '    if payload is None:',
  '        break',
  '    with conns_lock:',
  '        cli = conns.get(cid)',
  '    if cli is None:',
  '        continue',
  '    if ftype == 2:',
  '        try:',
  '            cli.sendall(payload)',
  '        except OSError:',
  '            with conns_lock:',
  '                conns.pop(cid, None)',
  '            safe_close(cli)',
  '            send_frame(4, cid)',
  '    elif ftype == 3:',
  '        try:',
  '            cli.shutdown(socket.SHUT_WR)',
  '        except OSError:',
  '            pass',
  '    elif ftype == 4:',
  '        with conns_lock:',
  '            conns.pop(cid, None)',
  '        try:',
  '            cli.shutdown(socket.SHUT_WR)',
  '        except OSError:',
  '            pass',
  '        t = threading.Timer(0.05, safe_close, args=(cli,))',
  '        t.daemon = True',
  '        t.start()',
  'safe_close(srv)',
  'with conns_lock:',
  '    active = list(conns.values())',
  '    conns.clear()',
  'for cli in active:',
  '    safe_close(cli)',
].join('\n')

export const IN_CONTAINER_GUARD = [
  'import os, pathlib, subprocess, sys',
  'lang, timeout_s = sys.argv[1], float(sys.argv[2])',
  'raw_port = sys.argv[3] if len(sys.argv) > 3 else "0"',
  'work_dir = pathlib.Path(os.environ.get("AIDE_WORK_DIR", "/work"))',
  'code = sys.stdin.read()',
  'try:',
  '    relay_port = int(raw_port)',
  'except ValueError:',
  '    relay_port = 0',
  'if relay_port <= 0:',
  '    port_file = pathlib.Path(os.environ.get("AIDE_PROXY_PORT_FILE", "/tmp/.aide-proxy-port"))',
  '    if port_file.is_file():',
  '        try:',
  '            relay_port = int(port_file.read_text(encoding="ascii").strip())',
  '        except ValueError:',
  '            relay_port = 0',
  'script = work_dir / (".aide_exec.py" if lang == "python" else ".aide_exec.sh")',
  'script.write_text(code, encoding="utf-8")',
  'env = dict(os.environ)',
  'if relay_port > 0:',
  '    proxy_url = f"http://127.0.0.1:{relay_port}"',
  '    for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):',
  '        env[key] = proxy_url',
  'env.pop("NO_PROXY", None)',
  'env.pop("no_proxy", None)',
  'cmd = [sys.executable, "-I", "-B", str(script)] if lang == "python" else ["/bin/sh", str(script)]',
  'try:',
  '    res = subprocess.run(cmd, cwd=str(work_dir), env=env, timeout=timeout_s)',
  '    sys.exit(res.returncode)',
  'except subprocess.TimeoutExpired:',
  '    sys.stderr.write(f"\\n[Aide Sandbox] 执行超过 {int(timeout_s)} 秒上限，已终止。\\n")',
  '    sys.exit(124)',
].join('\n')

function defaultPathEnv(): string {
  const current = process.env.PATH ?? ''
  const parts = new Set(current.split(':').filter(Boolean))
  for (const dir of ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']) parts.add(dir)
  return [...parts].join(':')
}

function detectDockerHost(): string | undefined {
  if (process.env.DOCKER_HOST?.trim()) return process.env.DOCKER_HOST.trim()
  const userHome = homedir()
  const candidates = [
    join(userHome, '.orbstack', 'run', 'docker.sock'),
    join(userHome, '.docker', 'run', 'docker.sock'),
    '/var/run/docker.sock',
  ]
  for (const sock of candidates) {
    if (existsSync(sock)) return `unix://${sock}`
  }
  return undefined
}

function createDefaultDockerRunner(dockerConfigDir: string): DockerRunner {
  mkdirSync(dockerConfigDir, { recursive: true, mode: 0o700 })
  return (args, { timeoutMs, stdin, signal }) =>
    new Promise<DockerExecResult>((resolve) => {
      if (signal?.aborted) {
        return resolve({ code: null, stdout: '', stderr: '已取消', timedOut: false })
      }
      const dockerHost = detectDockerHost()
      const env: NodeJS.ProcessEnv = {
        PATH: defaultPathEnv(),
        HOME: dockerConfigDir,
        LC_ALL: 'C',
        ...(dockerHost ? { DOCKER_HOST: dockerHost } : {}),
      }
      const child = spawn('docker', ['--config', dockerConfigDir, ...args], {
        cwd: dockerConfigDir,
        env,
        stdio: [stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      let timedOut = false
      const killChild = () => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }
      const timer = setTimeout(() => {
        timedOut = true
        killChild()
      }, timeoutMs)
      const onAbort = () => killChild()
      signal?.addEventListener('abort', onAbort, { once: true })

      child.on('error', (err) => {
        stderr += err.message
      })
      child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
        if (Buffer.byteLength(stdout, 'utf8') < MAX_CAPTURE_BYTES) {
          stdout += chunk.slice(0, MAX_CAPTURE_BYTES)
        }
      })
      child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
        if (Buffer.byteLength(stderr, 'utf8') < MAX_CAPTURE_BYTES) {
          stderr += chunk.slice(0, MAX_CAPTURE_BYTES)
        }
      })
      if (stdin !== undefined && child.stdin) {
        child.stdin.on('error', () => {})
        child.stdin.end(stdin, 'utf8')
      }
      child.once('close', (code) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve({ code, stdout, stderr, timedOut })
      })
    })
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel)
}

export type ProxyBridgeSession = {
  port: number
  alive: () => boolean
  close: () => Promise<void>
}

export type ProxyBridgeSpawner = (input: {
  containerId: string
  hostProxyPort: number
  signal?: AbortSignal
}) => Promise<ProxyBridgeSession>

function createDefaultProxyBridgeSpawner(dockerConfigDir: string): ProxyBridgeSpawner {
  mkdirSync(dockerConfigDir, { recursive: true, mode: 0o700 })
  return async ({ containerId, hostProxyPort, signal }) => {
    if (signal?.aborted) {
      throw Error('沙盒代理桥接已取消')
    }
    const dockerHost = detectDockerHost()
    const env: NodeJS.ProcessEnv = {
      PATH: defaultPathEnv(),
      HOME: dockerConfigDir,
      LC_ALL: 'C',
      ...(dockerHost ? { DOCKER_HOST: dockerHost } : {}),
    }
    const child = spawn(
      'docker',
      [
        '--config',
        dockerConfigDir,
        'exec',
        '-i',
        '--user=65534:65534',
        '--workdir=/work',
        containerId,
        'python3',
        '-I',
        '-B',
        '-S',
        '-u',
        '-c',
        IN_CONTAINER_STDIO_PROXY,
      ],
      {
        cwd: dockerConfigDir,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    )
    child.unref()
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < 4096) stderr += chunk
    })
    const bridge = attachStdioProxyBridge(child.stdin, child.stdout, hostProxyPort, 8000)
    const killChild = () => {
      bridge.close()
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
      }
    }
    const onAbort = () => killChild()
    signal?.addEventListener('abort', onAbort, { once: true })
    child.once('exit', () => bridge.close())

    let port: number
    try {
      port = await bridge.readyPort
    } catch (error) {
      signal?.removeEventListener('abort', onAbort)
      killChild()
      const detail = stderr.trim()
      throw Error(
        `启动沙盒容器内代理桥接失败：${detail || (error instanceof Error ? error.message : '未知错误')}`,
      )
    }
    signal?.removeEventListener('abort', onAbort)
    return {
      port,
      alive: () => child.exitCode === null && child.signalCode === null,
      close: async () => {
        killChild()
        if (child.exitCode === null && child.signalCode === null) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 500)
            t.unref?.()
            child.once('close', () => {
              clearTimeout(t)
              resolve()
            })
          })
        }
      },
    }
  }
}

type SessionState = {
  runId: string
  topic: number
  containerId: string
  stagingDir: string
  inputsDir: string
  outputsDir: string
  proxyBridge: ProxyBridgeSession
  stagedFiles: Map<string, string>
  lastUsed: number
}

export type SandboxOptions = {
  runner?: DockerRunner
  proxyBridgeSpawner?: ProxyBridgeSpawner
  stagingRoot?: string
  idleTimeoutMs?: number
  probeCacheMs?: number
  foregroundWaitMs?: number
  proxyOptions?: SandboxProxyOptions
  userHome?: string
}

export function openSandbox(
  db: Database.Database,
  home: string,
  attachments: AttachmentService,
  options: SandboxOptions = {},
) {
  const baseTmp = existsSync('/tmp') ? realpathSync('/tmp') : realpathSync(tmpdir())
  const homeTag = createHash('sha256').update(home).digest('hex').slice(0, 12)
  const rawStagingRoot = options.stagingRoot ?? join(baseTmp, `aide-sbx-${homeTag}`)
  mkdirSync(rawStagingRoot, { recursive: true, mode: 0o700 })
  chmodSync(rawStagingRoot, 0o700)
  const stagingRoot = realpathSync(rawStagingRoot)
  const dockerConfigDir = join(stagingRoot, '.docker-client')
  mkdirSync(dockerConfigDir, { recursive: true, mode: 0o700 })

  const runDocker = options.runner ?? createDefaultDockerRunner(dockerConfigDir)
  const spawnProxyBridge: ProxyBridgeSpawner =
    options.proxyBridgeSpawner ??
    (options.runner
      ? async () => ({ port: 0, alive: () => true, close: async () => {} })
      : createDefaultProxyBridgeSpawner(dockerConfigDir))
  const idleTimeoutMs = options.idleTimeoutMs ?? SANDBOX_IDLE_MS
  const probeCacheMs = options.probeCacheMs ?? 10_000
  const defaultForegroundWaitMs = options.foregroundWaitMs ?? DEFAULT_SANDBOX_FOREGROUND_WAIT_MS
  const sessions = new Map<number, SessionState>()
  const sessionLocks = new Map<number, Promise<void>>()
  const backgroundControllers = new Set<AbortController>()
  const backgroundCompletions = new Set<Promise<unknown>>()

  let proxy: SandboxProxy | null = null
  let cachedProbe: {
    at: number
    available: boolean
    runtime: 'orbstack' | 'docker' | 'unavailable'
    version: string | null
    image: string
    imageReady: boolean
    message: string
  } | null = null

  async function probeRuntime(refresh = false) {
    const now = Date.now()
    if (!refresh && cachedProbe && now - cachedProbe.at < probeCacheMs) {
      return cachedProbe
    }
    const configuredImage = process.env.AIDE_SANDBOX_IMAGE?.trim() || DEFAULT_SANDBOX_IMAGE
    const info = await runDocker(['info', '--format', '{{json .}}'], { timeoutMs: 2500 })
    if (info.code !== 0 || !info.stdout.trim()) {
      cachedProbe = {
        at: now,
        available: false,
        runtime: 'unavailable',
        version: null,
        image: configuredImage,
        imageReady: false,
        message:
          '未检测到正在运行的 Docker 或 OrbStack 守护进程。日常对话、看图、联网搜索、内置文档解析（PDF/Word/Excel/CSV）与音视频关键帧拆解均正常可用；启动 OrbStack 或 Docker Desktop 后即可启用容器沙盒。',
      }
      return cachedProbe
    }
    let version: string | null = null
    let osName = ''
    try {
      const parsed = JSON.parse(info.stdout.trim()) as {
        ServerVersion?: string
        OperatingSystem?: string
        Name?: string
      }
      version = parsed.ServerVersion ?? null
      osName = `${parsed.OperatingSystem ?? ''} ${parsed.Name ?? ''}`.toLowerCase()
    } catch {}
    const detectedHost = (detectDockerHost() ?? '').toLowerCase()
    const runtime: 'orbstack' | 'docker' =
      osName.includes('orbstack') || detectedHost.includes('orbstack') ? 'orbstack' : 'docker'

    const candidates = process.env.AIDE_SANDBOX_IMAGE?.trim()
      ? [configuredImage]
      : [...FALLBACK_SANDBOX_IMAGES]
    let chosenImage = configuredImage
    let imageReady = false
    for (const candidate of candidates) {
      const img = await runDocker(['image', 'inspect', '--format', '{{.Id}}', candidate], {
        timeoutMs: 2000,
      })
      if (img.code === 0 && img.stdout.trim()) {
        chosenImage = candidate
        imageReady = true
        break
      }
    }

    cachedProbe = {
      at: now,
      available: true,
      runtime,
      version,
      image: chosenImage,
      imageReady,
      message: `${runtime === 'orbstack' ? 'OrbStack' : 'Docker'} 容器运行时就绪${version ? `（v${version}）` : ''}，镜像 ${chosenImage}${imageReady ? ' 已缓存' : ' 将在首次执行时拉取'}。`,
    }
    return cachedProbe
  }

  async function status(opts: { refresh?: boolean } = {}): Promise<SandboxStatus> {
    const current = await probeRuntime(Boolean(opts.refresh))
    return SandboxStatus.parse({
      available: current.available,
      runtime: current.runtime,
      version: current.version,
      image: current.image,
      imageReady: current.imageReady,
      activeContainers: sessions.size,
      proxyRunning: proxy !== null,
      message: current.message,
    })
  }

  async function removeContainerSafe(containerId: string | null | undefined) {
    if (!containerId || !/^[a-f0-9]{12,64}$/i.test(containerId)) return
    await runDocker(['container', 'rm', '--force', '--volumes', containerId], { timeoutMs: 5000 }).catch(
      () => {},
    )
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
    const staleRows = db
      .prepare("SELECT id, containerId, stagingDir FROM sandbox_runs WHERE state IN ('starting', 'active')")
      .all() as { id: string; containerId: string | null; stagingDir: string }[]
    const liveIds = new Set([...sessions.values()].map((s) => s.runId))
    const runtime = await probeRuntime(false)
    let cleaned = 0

    for (const row of staleRows) {
      if (liveIds.has(row.id)) continue
      if (runtime.available && row.containerId) {
        await removeContainerSafe(row.containerId)
      }
      removeStagingSafe(row.stagingDir)
      db.prepare("UPDATE sandbox_runs SET state='stopped', lastUsed=? WHERE id=?").run(Date.now(), row.id)
      cleaned++
    }

    if (runtime.available) {
      const listed = await runDocker(
        [
          'container',
          'ls',
          '-aq',
          '--no-trunc',
          '--filter',
          `label=aide.sandbox.home=${homeTag}`,
        ],
        { timeoutMs: 4000 },
      )
      if (listed.code === 0 && listed.stdout.trim()) {
        const activeContainerIds = new Set([...sessions.values()].map((s) => s.containerId))
        for (const id of listed.stdout.trim().split('\n').map((s) => s.trim())) {
          if (id && !activeContainerIds.has(id)) {
            await removeContainerSafe(id)
            cleaned++
          }
        }
      }
    }
    return cleaned
  }

  async function destroySession(topic: number) {
    const existing = sessions.get(topic)
    if (!existing) return
    sessions.delete(topic)
    await existing.proxyBridge.close().catch(() => {})
    await removeContainerSafe(existing.containerId)
    removeStagingSafe(existing.stagingDir)
    if (db.open) {
      db.prepare("UPDATE sandbox_runs SET state='stopped', lastUsed=? WHERE id=?").run(
        Date.now(),
        existing.runId,
      )
    }
  }

  async function reapIdle(now = Date.now()): Promise<number> {
    const expiredTopics: number[] = []
    for (const [topic, session] of sessions.entries()) {
      if (sessionLocks.has(topic)) continue
      if (now - session.lastUsed >= idleTimeoutMs) {
        expiredTopics.push(topic)
      }
    }
    for (const topic of expiredTopics) {
      await destroySession(topic)
    }
    return expiredTopics.length
  }

  const reaperTimer = setInterval(() => {
    void reapIdle().catch(() => {})
  }, Math.min(60_000, Math.max(500, Math.floor(idleTimeoutMs / 2))))
  reaperTimer.unref()

  void reconcileOrphans().catch(() => {})

  function collectTopicFiles(topic: number, extras: readonly MediaRef[] = []): MediaRef[] {
    const seen = new Map<string, MediaRef>()
    if (db.open) {
      const rows = db
        .prepare('SELECT files FROM turns WHERE topic=? ORDER BY rowid ASC')
        .pluck()
        .all(topic) as (string | null)[]
      for (const raw of rows) {
        if (!raw) continue
        try {
          const parsed = MediaRef.array().safeParse(JSON.parse(raw))
          if (parsed.success) {
            for (const item of parsed.data) seen.set(item.id, item)
          }
        } catch {}
      }
    }
    for (const item of extras) seen.set(item.id, item)
    return [...seen.values()]
  }

  function stageInputFiles(session: SessionState, files: readonly MediaRef[]) {
    const usedNames = new Set<string>()
    for (const ref of files) {
      const safeName = safeSandboxFileName(ref.name, usedNames)
      if (session.stagedFiles.get(safeName) === ref.id && existsSync(join(session.inputsDir, safeName))) {
        continue
      }
      const verified = attachments.verifiedPath(ref.id)
      if (!verified) continue
      const target = join(session.inputsDir, safeName)
      rmSync(target, { force: true })
      copyFileSync(verified.path, target)
      chmodSync(target, 0o444)
      session.stagedFiles.set(safeName, ref.id)
    }
  }

  async function ensureSession(
    topic: number,
    image: string,
    imageReady: boolean,
    signal?: AbortSignal,
  ): Promise<SessionState> {
    const current = sessions.get(topic)
    if (current) {
      if (current.proxyBridge.alive()) {
        const check = await runDocker(
          ['inspect', '--format', '{{.State.Running}}', current.containerId],
          { timeoutMs: 3000, signal },
        )
        if (check.code === 0 && check.stdout.trim() === 'true') {
          return current
        }
      }
      await destroySession(topic)
    }

    proxy ??= await startSandboxProxy(options.proxyOptions)

    const runId = randomUUID()
    const shortRunTag = runId.replace(/-/g, '').slice(0, 10)
    const stagingDir = join(stagingRoot, `s${topic}-${shortRunTag}`)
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
      "INSERT INTO sandbox_runs(id,topic,containerId,stagingDir,pid,state,created,lastUsed) VALUES(?,?,NULL,?,?,'starting',?,?)",
    ).run(runId, topic, stagingDir, process.pid, now, now)

    const createArgs = [
      'create',
      imageReady ? '--pull=never' : '--pull=missing',
      '--rm',
      '--label',
      'aide.sandbox=1',
      '--label',
      `aide.sandbox.home=${homeTag}`,
      '--label',
      `aide.sandbox.run=${runId}`,
      '--network=none',
      '--ipc=none',
      '--read-only',
      '--user=65534:65534',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--pids-limit=64',
      '--memory=1024m',
      '--memory-swap=1024m',
      '--cpus=1',
      '--tmpfs',
      '/work:rw,noexec,nosuid,nodev,size=128m,uid=65534,gid=65534,mode=0700',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,nodev,size=128m,uid=65534,gid=65534,mode=0700',
      '--workdir=/work',
      '--env',
      'HOME=/work',
      '--env',
      'TMPDIR=/tmp',
      '--env',
      'PYTHONUNBUFFERED=1',
      '--env',
      'LC_ALL=C.UTF-8',
      '--mount',
      `type=bind,src=${inputsDir},dst=/inputs,readonly`,
      '--mount',
      `type=bind,src=${outputsDir},dst=/outputs`,
      image,
      '/bin/sh',
      '-c',
      'sleep 1800',
    ]

    const created = await runDocker(createArgs, {
      timeoutMs: imageReady ? 10000 : 90000,
      signal,
    })
    const containerId = created.stdout.trim().split('\n').at(-1)?.trim() ?? ''
    if (created.code !== 0 || !/^[a-f0-9]{12,64}$/i.test(containerId)) {
      removeStagingSafe(stagingDir)
      db.prepare("UPDATE sandbox_runs SET state='stopped', lastUsed=? WHERE id=?").run(Date.now(), runId)
      throw Error(`创建沙盒容器失败：${created.stderr.trim() || '未返回有效容器 ID'}`)
    }

    let proxyBridge: ProxyBridgeSession | null = null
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

      const started = await runDocker(['start', containerId], { timeoutMs: 10000, signal })
      if (started.code !== 0) {
        throw Error(`启动沙盒容器失败：${started.stderr.trim() || '未知错误'}`)
      }
      proxyBridge = await spawnProxyBridge({
        containerId,
        hostProxyPort: proxy.port,
        signal,
      })
    } catch (error) {
      await proxyBridge?.close().catch(() => {})
      await removeContainerSafe(containerId)
      removeStagingSafe(stagingDir)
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
      topic,
      containerId,
      stagingDir,
      inputsDir,
      outputsDir,
      proxyBridge,
      stagedFiles: new Map(),
      lastUsed: activeAt,
    }
    sessions.set(topic, session)
    return session
  }

  function snapshotOutputs(outputsDir: string): Map<string, string> {
    const snap = new Map<string, string>()
    if (!existsSync(outputsDir)) return snap
    for (const entry of readdirSync(outputsDir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue
      try {
        const st = lstatSync(join(outputsDir, entry.name))
        if (st.isFile() && !st.isSymbolicLink()) {
          snap.set(entry.name, `${st.size}:${st.mtimeMs}`)
        }
      } catch {}
    }
    return snap
  }

  async function ingestOutputs(
    outputsDir: string,
    before: Map<string, string>,
  ): Promise<SandboxOutputFile[]> {
    const created: SandboxOutputFile[] = []
    if (!existsSync(outputsDir)) return created
    for (const entry of readdirSync(outputsDir, { withFileTypes: true })) {
      if (created.length >= 16) break
      if (entry.name.startsWith('.')) continue
      const fullPath = join(outputsDir, entry.name)
      try {
        const st = lstatSync(fullPath)
        if (!st.isFile() || st.isSymbolicLink() || st.size <= 0) continue
        const sig = `${st.size}:${st.mtimeMs}`
        if (before.get(entry.name) === sig) continue
        const saved = await attachments.saveFromPath(fullPath, entry.name)
        if (saved) {
          created.push({
            id: saved.id,
            name: saved.name,
            mime: saved.type,
            size: saved.bytes,
            url: `/api/private/attachments/${saved.id}`,
          })
        }
      } catch {}
    }
    return created
  }

  async function exec(
    input: {
      topic: number
      language: 'python' | 'sh'
      code: string
      timeoutSeconds?: number | null
      background?: boolean
      foregroundWaitMs?: number
      inputFiles?: readonly MediaRef[]
    },
    signal?: AbortSignal,
  ): Promise<SandboxExecResult> {
    const timeoutSec = Math.max(
      1,
      Math.min(
        MAX_SANDBOX_TIMEOUT_SEC,
        Math.floor(input.timeoutSeconds ?? DEFAULT_SANDBOX_TIMEOUT_SEC),
      ),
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

    const previous = sessionLocks.get(input.topic) ?? Promise.resolve()
    let releaseLock!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseLock = resolve
    })
    const chained = previous.then(() => gate)
    sessionLocks.set(input.topic, chained)
    let handedToBackground = false
    const releaseTopicLock = () => {
      releaseLock()
      if (sessionLocks.get(input.topic) === chained) {
        sessionLocks.delete(input.topic)
      }
    }
    await previous

    try {
      const session = await ensureSession(input.topic, runtime.image, runtime.imageReady, signal)
      const topicFiles = collectTopicFiles(input.topic, input.inputFiles)
      stageInputFiles(session, topicFiles)
      const beforeOutputs = snapshotOutputs(session.outputsDir)

      const execArgs = [
        'exec',
        '-i',
        '--user=65534:65534',
        '--workdir=/work',
        session.containerId,
        'python3',
        '-I',
        '-B',
        '-S',
        '-c',
        IN_CONTAINER_GUARD,
        input.language,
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
            stdin: input.code,
            signal: execController.signal,
          })
          const now = Date.now()
          session.lastUsed = now
          if (db.open) {
            db.prepare('UPDATE sandbox_runs SET lastUsed=? WHERE id=?').run(now, session.runId)
          }
          const timedOut = result.timedOut || result.code === 124
          if (result.timedOut) {
            await destroySession(input.topic)
          }
          const outputs = await ingestOutputs(session.outputsDir, beforeOutputs)
          return {
            ok: result.code === 0 && !timedOut,
            timedOut,
            exitCode: result.code,
            stdout: result.stdout,
            stderr: result.stderr,
            outputs,
          }
        } finally {
          signal?.removeEventListener('abort', onCallerAbort)
          backgroundControllers.delete(execController)
          releaseTopicLock()
        }
      }

      const completion = finishRun()
      const promoteToBackground = (): SandboxExecResult => {
        handedToBackground = true
        signal?.removeEventListener('abort', onCallerAbort)
        backgroundControllers.add(execController)
        const tracked = completion.finally(() => {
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
        releaseTopicLock()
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
    clearInterval(reaperTimer)
    for (const ctrl of backgroundControllers) {
      ctrl.abort()
    }
    backgroundControllers.clear()
    await waitForBackgroundJobs()
    for (const topic of [...sessions.keys()]) {
      await destroySession(topic)
    }
    if (proxy) {
      await proxy.close()
      proxy = null
    }
  }

  return {
    status,
    exec,
    reapIdle,
    reconcileOrphans,
    waitForBackgroundJobs,
    shutdown,
    stagingRoot,
  }
}

export type SandboxService = ReturnType<typeof openSandbox>
