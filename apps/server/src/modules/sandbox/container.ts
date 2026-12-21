import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { attachStdioProxyBridge } from './proxy.js'

const MAX_CAPTURE_BYTES = 256 * 1024

export type DockerExecResult = {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

export type DockerRunner = (
  args: string[],
  options: { timeoutMs: number; stdin?: string; keepStdinOpen?: boolean; signal?: AbortSignal },
) => Promise<DockerExecResult>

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

// PID 1 owns the idle deadline and adopts descendants if a supervisor itself dies.
export const LEASE_WATCHDOG = `
import os, signal, sys, time
ttl = float(sys.argv[1])
path = "/tmp/.aide-lease"
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
last = time.monotonic()
stamp = None
while time.monotonic() - last < ttl:
    try:
        while os.waitpid(-1, os.WNOHANG)[0]:
            pass
    except ChildProcessError:
        pass
    try:
        value = os.lstat(path).st_mtime_ns
        if value != stamp:
            stamp, last = value, time.monotonic()
    except FileNotFoundError:
        pass
    time.sleep(min(1, ttl / 4))
`

// One JSON line carries the script. The open remainder of stdin is a disconnect signal.
export const IN_CONTAINER_GUARD = String.raw`
import ctypes, json, os, select, signal, subprocess, sys, tempfile, time
lang, timeout_s, relay_port = sys.argv[1], float(sys.argv[2]), int(sys.argv[3])
code = json.loads(sys.stdin.buffer.readline())
env = dict(os.environ)
if relay_port <= 0:
    sys.exit("沙盒代理未就绪")
for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
    env[key] = f"http://127.0.0.1:{relay_port}"
env.pop("NO_PROXY", None)
env.pop("no_proxy", None)
lease = "/tmp/.aide-lease"
def touch():
    with open(lease, "a"):
        os.utime(lease, None, follow_symlinks=False)
touch()
# Become a child subreaper so grandchildren can be waited synchronously.
if ctypes.CDLL(None).prctl(36, 1, 0, 0, 0) != 0:
    sys.exit("无法启用沙盒子进程回收")
with tempfile.NamedTemporaryFile(dir="/work", mode="w", encoding="utf-8", delete=False) as script:
    script.write(code)
cmd = [sys.executable, "-I", "-B", script.name] if lang == "python" else ["/bin/sh", script.name]
proc = subprocess.Popen(cmd, env=env, stdin=subprocess.DEVNULL, start_new_session=True)
deadline = time.monotonic() + timeout_s
reason = None
try:
    while proc.poll() is None:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            reason = 124
            break
        if select.select([0], [], [], min(0.05, remaining))[0] and not os.read(0, 1):
            reason = 125
            break
        touch()
finally:
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    proc.wait()
    while True:
        try:
            if os.waitpid(-1, os.WNOHANG)[0]:
                continue
            # Also reap children which created their own session.
            with open(f"/proc/self/task/{os.getpid()}/children") as children:
                for pid in children.read().split():
                    try:
                        os.kill(int(pid), signal.SIGKILL)
                    except ProcessLookupError:
                        pass
            time.sleep(0.005)
        except ChildProcessError:
            break
    touch()
    try:
        os.unlink(script.name)
    except FileNotFoundError:
        pass
if reason == 124:
    print(f"[Aide Sandbox] 执行超过 {int(timeout_s)} 秒上限，已终止。", file=sys.stderr)
sys.exit(reason if reason else proc.returncode)
`

export const sandboxUser =
  process.platform === 'linux' && process.getuid?.() ? `${process.getuid()}:${process.getgid!()}` : '65534:65534'

function defaultPathEnv(): string {
  const current = process.env.PATH ?? ''
  const parts = new Set(current.split(':').filter(Boolean))
  for (const dir of ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']) parts.add(dir)
  return [...parts].join(':')
}

export function detectDockerHost(): string | undefined {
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

export function createDockerRunner(dockerConfigDir: string): DockerRunner {
  mkdirSync(dockerConfigDir, { recursive: true, mode: 0o700 })
  return (args, { timeoutMs, stdin, keepStdinOpen, signal }) =>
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
        if (keepStdinOpen) child.stdin.write(stdin, 'utf8')
        else child.stdin.end(stdin, 'utf8')
      }
      child.once('close', (code) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve({ code, stdout, stderr, timedOut })
      })
    })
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

export function createProxyBridgeSpawner(dockerConfigDir: string): ProxyBridgeSpawner {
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
        `--user=${sandboxUser}`,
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
      throw Error(`启动沙盒容器内代理桥接失败：${detail || (error instanceof Error ? error.message : '未知错误')}`)
    }
    signal?.removeEventListener('abort', onAbort)
    return {
      port,
      alive: () => child.exitCode === null && child.signalCode === null,
      close: async () => {
        child.ref()
        killChild()
        if (child.exitCode === null && child.signalCode === null) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 500)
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

export function createContainerArgs(config: {
  image: string
  imageReady: boolean
  homeTag: string
  owner: string
  runId: string
  inputsDir: string
  outputsDir: string
  idleTimeoutMs: number
}) {
  const { image, imageReady, homeTag, owner, runId, inputsDir, outputsDir, idleTimeoutMs } = config
  const shortRunTag = runId.replace(/-/g, '').slice(0, 10)
  return [
    'create',
    imageReady ? '--pull=never' : '--pull=missing',
    '--rm',
    '--name',
    `aide-sbx-${shortRunTag}`,
    '--label',
    'aide.sandbox=1',
    '--label',
    `aide.sandbox.home=${homeTag}`,
    '--label',
    `aide.sandbox.run=${runId}`,
    '--label',
    `aide.sandbox.owner=${owner}`,
    '--network=none',
    '--ipc=none',
    '--read-only',
    `--user=${sandboxUser}`,
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--pids-limit=64',
    '--memory=1024m',
    '--memory-swap=1024m',
    '--cpus=1',
    '--tmpfs',
    `/work:rw,noexec,nosuid,nodev,size=128m,uid=${sandboxUser.split(':')[0]},gid=${sandboxUser.split(':')[1]},mode=0700`,
    '--tmpfs',
    `/tmp:rw,noexec,nosuid,nodev,size=128m,uid=${sandboxUser.split(':')[0]},gid=${sandboxUser.split(':')[1]},mode=0700`,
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
    'python3',
    '-I',
    '-B',
    '-S',
    '-c',
    LEASE_WATCHDOG,
    String(idleTimeoutMs / 1000),
  ]
}

export async function listContainers(docker: DockerRunner, label: string) {
  const result = await docker(
    [
      'container',
      'ls',
      '-a',
      '--no-trunc',
      '--filter',
      'label=aide.sandbox=1',
      '--filter',
      `label=${label}`,
      '--format',
      '{{.ID}} {{.Label "aide.sandbox.run"}}',
    ],
    { timeoutMs: 4000 },
  )
  return result.stdout
    .trim()
    .split('\n')
    .flatMap((line) => {
      const [id, run] = line.trim().split(' ')
      return id && run && /^[a-f0-9]{64}$/i.test(id) ? [{ id, run }] : []
    })
}
