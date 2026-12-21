import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingMessage, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { chromium } from 'playwright-core'
import { expect } from 'vitest'
import { assertSafeSandboxMounts, startSandboxProxy } from '../apps/server/src/modules/sandbox/index.js'

const execFileAsync = promisify(execFile)
export const MiB = 1024 * 1024
export const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
export const PASSWORD = 'v2-acceptance-passphrase'

export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
export const SERVER_ENTRY = join(REPO_ROOT, 'apps', 'server', 'dist', 'main.js')
export const WEB_INDEX = join(REPO_ROOT, 'apps', 'web', 'dist', 'index.html')
export const BLUE_MP4_PATH = join(REPO_ROOT, 'experiments', 'attachments', 'blue.mp4')

export type ChatMessage = {
  role: string
  content: unknown
  tool_calls?: { id: string; function?: { name?: string; arguments?: string } }[]
  tool_call_id?: string
}

export type CapturedModelCall = {
  tools: string[]
  messages: ChatMessage[]
  raw: string
}

export type ToolPlan = {
  name: string
  args: Record<string, unknown>
}

export function resolveChromeBinary(): string | undefined {
  const bundled = chromium.executablePath()
  if (bundled && existsSync(bundled)) return bundled
  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : [
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/usr/bin/google-chrome',
          '/usr/bin/google-chrome-stable',
        ]
  return candidates.find((candidate) => existsSync(candidate))
}

export async function readBody(req: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = []
  for await (const chunk of req) {
    parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(parts)
}

export async function listenLocal(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error('failed to bind local server')
  return `http://127.0.0.1:${addr.port}`
}

export function ssePayload(delta: Record<string, unknown>, finishReason: 'tool_calls' | 'stop'): string {
  return (
    'data: ' +
    JSON.stringify({
      id: `v2-acc-${randomUUID()}`,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: 'v2-acceptance-model',
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    }) +
    '\n\ndata: [DONE]\n\n'
  )
}

export async function readProcessRssMiB(pid: number): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync('ps', ['-o', 'rss=', '-p', String(pid)], {
      timeout: 2500,
    })
    const kib = Number.parseInt(stdout.trim(), 10)
    return Number.isFinite(kib) && kib > 0 ? kib / 1024 : null
  } catch {
    return null
  }
}

export function percentile(values: readonly number[], p: number): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]!
}

export function walkRelativeFiles(root: string, prefix = ''): string[] {
  const out: string[] = []
  const dir = prefix ? join(root, prefix) : root
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...walkRelativeFiles(root, rel))
    else out.push(rel)
  }
  return out
}

function writeVarint(out: number[], raw: bigint): void {
  let val = BigInt.asUintN(64, raw)
  while (val >= 0x80n) {
    out.push(Number(val & 0x7fn) | 0x80)
    val >>= 7n
  }
  out.push(Number(val))
}

export function encodeFeishuPbbp2Event(seqId: bigint, payloadJson: string): Buffer {
  const enc = new TextEncoder()
  const out: number[] = []
  const writeBytes = (field: number, bytes: Uint8Array) => {
    writeVarint(out, BigInt((field << 3) | 2))
    writeVarint(out, BigInt(bytes.byteLength))
    for (const b of bytes) out.push(b)
  }
  const writeHeader = (k: string, v: string) => {
    const h: number[] = []
    const kb = enc.encode(k)
    const vb = enc.encode(v)
    writeVarint(h, 0x0an)
    writeVarint(h, BigInt(kb.byteLength))
    for (const b of kb) h.push(b)
    writeVarint(h, 0x12n)
    writeVarint(h, BigInt(vb.byteLength))
    for (const b of vb) h.push(b)
    writeBytes(5, Uint8Array.from(h))
  }
  writeVarint(out, 0x08n)
  writeVarint(out, seqId)
  writeVarint(out, 0x10n)
  writeVarint(out, seqId + 10n)
  writeVarint(out, 0x18n)
  writeVarint(out, 42n)
  writeVarint(out, 0x20n)
  writeVarint(out, 1n)
  writeHeader('type', 'event')
  writeHeader('sum', '1')
  writeHeader('seq', '0')
  writeBytes(8, enc.encode(payloadJson))
  const payload = Buffer.from(out)
  if (payload.byteLength < 126) {
    return Buffer.concat([Buffer.from([0x82, payload.byteLength]), payload])
  }
  const header = Buffer.alloc(4)
  header[0] = 0x82
  header[1] = 126
  header.writeUInt16BE(payload.byteLength, 2)
  return Buffer.concat([header, payload])
}

export async function spawnCompiledServer(
  homeDir: string,
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<{
  child: ChildProcess
  pid: number
  origin: string
  logs: () => string
  stop: (signal?: NodeJS.Signals) => Promise<void>
}> {
  if (homeDir.includes('.aide')) {
    throw Error(`Refusing unsafe AIDE_HOME path: ${homeDir}`)
  }
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      PORT: '0',
      AIDE_HOME: homeDir,
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let logs = ''
  child.stdout?.on('data', (chunk) => {
    logs += String(chunk)
  })
  child.stderr?.on('data', (chunk) => {
    logs += String(chunk)
  })
  const origin = await Promise.race([
    once(child.stdout!, 'data').then(([chunk]) => String(chunk).trim().split('\n')[0]!.trim()),
    once(child, 'exit').then(([code, sig]) => {
      throw Error(`Compiled server exited early (code=${code}, sig=${sig}): ${logs}`)
    }),
  ])
  expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
  expect(origin).not.toBe('http://127.0.0.1:3765')
  const pid = child.pid!
  expect(pid).toBeGreaterThan(0)
  return {
    child,
    pid,
    origin,
    logs: () => logs,
    async stop(signal: NodeJS.Signals = 'SIGTERM') {
      if (child.exitCode === null && !child.signalCode) {
        const exited = once(child, 'exit').catch(() => {})
        child.kill(signal)
        await Promise.race([
          exited,
          new Promise((r) => setTimeout(r, 3500)).then(() => {
            if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
          }),
        ])
        await exited
      }
    },
  }
}

export function extractUserText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (part && typeof part === 'object' && 'type' in part) {
          const typed = part as { type?: string; text?: string }
          if (typed.type === 'text' && typeof typed.text === 'string') return typed.text
        }
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

export function hasImageUrlPart(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.some(
      (part) =>
        Boolean(part && typeof part === 'object' && (part as { type?: string }).type === 'image_url'),
    )
  )
}

export async function streamUploadLargeMp4(input: {
  origin: string
  cookie: string
  totalBytes: number
  baseMp4: Buffer
}): Promise<{
  status: number
  file: { id: string; name: string; type: string; bytes: number; digest: string }
  expectedDigest: string
  uploadDurationMs: number
}> {
  const { origin, cookie, totalBytes, baseMp4 } = input
  const remaining = totalBytes - baseMp4.byteLength
  if (remaining < 16) throw Error('totalBytes must exceed baseMp4 length by at least 16 bytes')

  const freeHeader = Buffer.alloc(8)
  freeHeader.writeUInt32BE(remaining, 0)
  freeHeader.write('free', 4, 'ascii')

  const fillerChunk = Buffer.alloc(64 * 1024, 0x5a)
  const hash = createHash('sha256')
  const url = new URL('/api/private/attachments', origin)
  const startedAt = performance.now()

  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname,
        method: 'POST',
        headers: {
          origin,
          cookie,
          'content-type': 'video/mp4',
          'x-aide-filename': encodeURIComponent('field-108mb.mp4'),
          'content-length': String(totalBytes),
        },
      },
      async (res) => {
        try {
          const body = (await readBody(res)).toString('utf8')
          const uploadDurationMs = performance.now() - startedAt
          const parsed = JSON.parse(body) as {
            id: string
            name: string
            type: string
            bytes: number
            digest: string
          }
          resolve({
            status: res.statusCode ?? 0,
            file: parsed,
            expectedDigest: hash.digest('hex'),
            uploadDurationMs,
          })
        } catch (err) {
          reject(err)
        }
      },
    )
    req.on('error', reject)

    void (async () => {
      try {
        hash.update(baseMp4)
        req.write(baseMp4)
        hash.update(freeHeader)
        req.write(freeHeader)

        let left = remaining - freeHeader.byteLength
        let chunksSent = 0
        while (left > 0) {
          const slice = left >= fillerChunk.byteLength ? fillerChunk : fillerChunk.subarray(0, left)
          hash.update(slice)
          const canContinue = req.write(slice)
          left -= slice.byteLength
          chunksSent += 1
          if (!canContinue) {
            await once(req, 'drain')
          } else if (chunksSent % 24 === 0) {
            await new Promise((r) => setTimeout(r, 2))
          }
        }
        req.end()
      } catch (err) {
        req.destroy(err instanceof Error ? err : Error(String(err)))
        reject(err)
      }
    })()
  })
}

export async function verifySandboxIsolation(origin: string, homeDir: string) {
  const publicUpstream = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    res.end(`PUBLIC_ALLOWED:${req.url}`)
  })
  const publicOrigin = await listenLocal(publicUpstream)
  const publicPort = Number(new URL(publicOrigin).port)
  const sandboxProxy = await startSandboxProxy({
    lookup: async (hostname) => {
      if (hostname === 'public-data.example.org') return [{ address: '93.184.216.34', family: 4 }]
      if (hostname === 'rebind-local.example.org') return [{ address: '127.0.0.1', family: 4 }]
      return [{ address: '192.168.1.20', family: 4 }]
    },
    transportEndpoint: (target) =>
      target.ip === '93.184.216.34'
        ? { host: '127.0.0.1', port: publicPort }
        : { host: target.ip, port: target.port },
  })

  async function proxyGet(targetUrl: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: sandboxProxy.port,
          method: 'GET',
          path: targetUrl,
          setHost: false,
          headers: { Host: new URL(targetUrl).host, Connection: 'close' },
        },
        async (res) => {
          const body = (await readBody(res)).toString('utf8')
          resolve({ status: res.statusCode ?? 0, body })
        },
      )
      req.on('error', reject)
      req.end()
    })
  }

  try {
    for (const blocked of [
      `${origin}/api/status`,
      'http://127.0.0.1:3765/api/status',
      'http://localhost:8080/',
      'http://host.docker.internal:8080/',
      'http://10.0.0.5/internal',
      'http://172.16.5.4/admin',
      'http://192.168.1.1/router',
      'http://169.254.169.254/latest/meta-data/',
      'http://rebind-local.example.org/secret',
      'http://lan-host.example.org/internal',
    ]) {
      const r = await proxyGet(blocked)
      expect(r.status, blocked).toBe(403)
    }
    const allowed = await proxyGet('http://public-data.example.org/dataset.csv')
    expect(allowed.status).toBe(200)
    expect(allowed.body).toBe('PUBLIC_ALLOWED:/dataset.csv')
  } finally {
    await sandboxProxy.close()
    publicUpstream.closeAllConnections()
    publicUpstream.close()
  }

  const guardTmp = mkdtempSync(join(tmpdir(), 'aide-v2-mount-guard-'))
  try {
    const fakeUserHome = join(guardTmp, 'user-home')
    const stagingRoot = join(guardTmp, 'staging')
    const validIn = join(stagingRoot, 's1', 'inputs')
    const validOut = join(stagingRoot, 's1', 'outputs')
    mkdirSync(fakeUserHome, { recursive: true })
    mkdirSync(validIn, { recursive: true })
    mkdirSync(validOut, { recursive: true })
    symlinkSync(fakeUserHome, join(stagingRoot, 's1', 'escape-link'))

    expect(() =>
      assertSafeSandboxMounts(
        [
          { source: fakeUserHome, target: '/inputs', readOnly: true },
          { source: validOut, target: '/outputs', readOnly: false },
        ],
        { stagingRoot, aideHome: homeDir, userHome: fakeUserHome },
      ),
    ).toThrow()
    expect(() =>
      assertSafeSandboxMounts(
        [
          { source: homeDir, target: '/inputs', readOnly: true },
          { source: validOut, target: '/outputs', readOnly: false },
        ],
        { stagingRoot, aideHome: homeDir, userHome: fakeUserHome },
      ),
    ).toThrow()
    expect(() =>
      assertSafeSandboxMounts(
        [
          { source: join(homeDir, 'model.secret'), target: '/inputs', readOnly: true },
          { source: validOut, target: '/outputs', readOnly: false },
        ],
        { stagingRoot, aideHome: homeDir, userHome: fakeUserHome },
      ),
    ).toThrow()
    expect(() =>
      assertSafeSandboxMounts(
        [
          {
            source: join(stagingRoot, 's1', 'escape-link'),
            target: '/inputs',
            readOnly: true,
          },
          { source: validOut, target: '/outputs', readOnly: false },
        ],
        { stagingRoot, aideHome: homeDir, userHome: fakeUserHome },
      ),
    ).toThrow()
  } finally {
    rmSync(guardTmp, { recursive: true, force: true })
  }
}
