import { spawn, spawnSync, type ChildProcessByStdio } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface, type Interface as ReadlineInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'

export type ParsedTokenVector = {
  token: string
  weight: number
  lang: number
  vec: Float32Array
}

export type ParsedEmbedding = {
  kind: 'colbert_local' | 'cloud_dense' | 'ngram_fallback' | 'onnx_dense'
  dim: number
  dense: Float32Array
  tokens: ParsedTokenVector[]
  modelKey: string
  latin?: string
  isPlace?: boolean
  isPerson?: boolean
}

export const ONNX_MODEL_KEY = 'local:minilm-l12-q8'
const ONNX_REPO_DIR = join('Xenova', 'paraphrase-multilingual-MiniLM-L12-v2')
const ONNX_REQUIRED_FILES = [
  join(ONNX_REPO_DIR, 'onnx', 'model_quantized.onnx'),
  join(ONNX_REPO_DIR, 'config.json'),
  join(ONNX_REPO_DIR, 'tokenizer.json'),
  join(ONNX_REPO_DIR, 'tokenizer_config.json'),
]

export type RawOnnxResponse = {
  id?: number | null
  ok: boolean
  available: boolean
  dim: number
  vectors: string[]
  error?: string
}

const executablePath = fileURLToPath(new URL('../../../dist/text-embed', import.meta.url))

export type RawNativeResponse = {
  id?: number | null
  ok: boolean
  available: boolean
  dim: number
  items: {
    dense: string
    tokens: string[]
    weights: number[]
    langs: number[]
    vecs: string
    latin?: string
    isPlace?: boolean
    isPerson?: boolean
  }[]
}

type PendingServeJob = {
  resolve: (parsed: RawNativeResponse | null) => void
  timer: ReturnType<typeof setTimeout>
}

type ServeChild = ChildProcessByStdio<Writable, Readable, null>
type ServePipe = { ref?(): void; unref?(): void }

let serveChild: ServeChild | null = null
let serveRl: ReadlineInterface | null = null
let nextServeReqId = 0
const servePending = new Map<number, PendingServeJob>()
export let localAvailability: 'unknown' | 'available' | 'unavailable' = 'unknown'

export const queryEmbeddingCache = new Map<string, ParsedEmbedding>()
const MAX_QUERY_CACHE = 512

export function setCachedEmbedding(cacheKey: string, value: ParsedEmbedding) {
  if (queryEmbeddingCache.has(cacheKey)) queryEmbeddingCache.delete(cacheKey)
  queryEmbeddingCache.set(cacheKey, value)
  if (queryEmbeddingCache.size > MAX_QUERY_CACHE) {
    const oldest = queryEmbeddingCache.keys().next().value
    if (oldest !== undefined) queryEmbeddingCache.delete(oldest)
  }
}

export function clearQueryEmbeddingCache() {
  queryEmbeddingCache.clear()
}

export function getLocalEmbedderPid(): number | null {
  return serveChild?.pid ?? null
}

export function cacheCloudQueryEmbedding(query: string, modelKey: string, vec: Float32Array) {
  const emb: ParsedEmbedding = {
    kind: 'cloud_dense',
    dim: vec.length,
    dense: vec,
    tokens: [],
    modelKey,
  }
  setCachedEmbedding(`${modelKey}::${query.trim()}`, emb)
  return emb
}

export function getCachedCloudQueryEmbedding(query: string, modelKey: string): ParsedEmbedding | null {
  return queryEmbeddingCache.get(`${modelKey}::${query.trim()}`) ?? null
}

function drainServeQueueWithNull() {
  for (const job of servePending.values()) {
    clearTimeout(job.timer)
    job.resolve(null)
  }
  servePending.clear()
}

function parseRawNativeLine(line: string | null): RawNativeResponse | null {
  if (!line) return null
  try {
    const parsed = JSON.parse(line) as RawNativeResponse
    if (parsed.available === false) {
      localAvailability = 'unavailable'
      return null
    }
    localAvailability = 'available'
    return parsed.ok ? parsed : null
  } catch {
    return null
  }
}

function setChildRef(child: ServeChild, active: boolean) {
  const method = active ? 'ref' : 'unref'
  child[method]()
  for (const pipe of [child.stdin, child.stdout]) (pipe as ServePipe)[method]?.()
}

function ensureServeChild(): ServeChild | null {
  if (localAvailability === 'unavailable') return null
  if (process.platform !== 'darwin' || !existsSync(executablePath)) {
    localAvailability = 'unavailable'
    return null
  }
  if (serveChild && serveChild.exitCode === null && serveChild.stdin.writable) {
    return serveChild
  }
  try {
    const child = spawn(executablePath, ['--serve'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { PATH: '/usr/bin:/bin' },
    })
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    setChildRef(child, false)
    const teardown = () => {
      if (serveChild === child) {
        serveChild = null
        serveRl = null
        drainServeQueueWithNull()
      }
      rl.close()
    }
    child.on('error', teardown)
    child.on('exit', teardown)
    child.stdin.on('error', () => {})
    rl.on('line', (line) => {
      let raw: RawNativeResponse | null = null
      try {
        raw = JSON.parse(line) as RawNativeResponse
      } catch {
        return
      }
      if (typeof raw?.id !== 'number') return
      const job = servePending.get(raw.id)
      if (job) {
        servePending.delete(raw.id)
        clearTimeout(job.timer)
        if (raw.available === false) {
          localAvailability = 'unavailable'
          job.resolve(null)
        } else {
          localAvailability = 'available'
          job.resolve(raw.ok ? raw : null)
        }
      }
      if (servePending.size === 0) setChildRef(child, false)
    })
    serveChild = child
    serveRl = rl
    return child
  } catch {
    localAvailability = 'unavailable'
    return null
  }
}

export async function invokeNativeAsyncForTest(
  payload: { ping?: boolean; texts?: string[] },
  timeoutMs = 2500,
): Promise<RawNativeResponse | null> {
  return invokeNativeAsync(payload, timeoutMs)
}

export async function invokeNativeAsync(
  payload: {
    ping?: boolean
    texts?: string[]
  },
  timeoutMs = 2500,
): Promise<RawNativeResponse | null> {
  const child = ensureServeChild()
  if (!child || !child.stdin.writable) return null
  const reqId = ++nextServeReqId
  return new Promise<RawNativeResponse | null>((resolve) => {
    const job: PendingServeJob = {
      resolve,
      timer: setTimeout(() => {
        if (!servePending.delete(reqId)) return
        if (serveChild === child) {
          shutdownLocalEmbedder()
        }
        resolve(null)
      }, timeoutMs),
    }
    job.timer.unref?.()
    servePending.set(reqId, job)
    if (servePending.size === 1) setChildRef(child, true)
    try {
      child.stdin.write(`${JSON.stringify({ id: reqId, ...payload })}\n`)
    } catch {
      servePending.delete(reqId)
      clearTimeout(job.timer)
      if (servePending.size === 0) setChildRef(child, false)
      resolve(null)
    }
  })
}

export function invokeOneShotSync(payload: { ping?: boolean; texts?: string[] }): RawNativeResponse | null {
  if (localAvailability === 'unavailable') return null
  if (process.platform !== 'darwin' || !existsSync(executablePath)) {
    localAvailability = 'unavailable'
    return null
  }
  try {
    const res = spawnSync(executablePath, [], {
      input: `${JSON.stringify(payload)}\n`,
      encoding: 'utf8',
      timeout: 3000,
      env: { PATH: '/usr/bin:/bin' },
    })
    if (res.status !== 0 || !res.stdout) return null
    const firstLine = res.stdout.trim().split('\n')[0] ?? null
    return parseRawNativeLine(firstLine)
  } catch {
    return null
  }
}

export async function warmLocalSemanticAsync(): Promise<boolean> {
  if (localAvailability === 'available' && serveChild && serveChild.exitCode === null) {
    return true
  }
  if (localAvailability === 'unavailable') return false
  const pong = await invokeNativeAsync({ ping: true })
  return Boolean(pong?.available)
}

export function shutdownLocalEmbedder() {
  const child = serveChild
  serveChild = null
  if (serveRl) {
    serveRl.close()
    serveRl = null
  }
  drainServeQueueWithNull()
  if (child && child.exitCode === null) {
    setChildRef(child, false)
    try {
      child.stdin.end()
    } catch {}
    child.kill()
  }
}

export function isLocalSemanticAvailable(): boolean {
  if (localAvailability === 'available') return true
  if (localAvailability === 'unavailable') return false
  const pong = invokeOneShotSync({ ping: true })
  return Boolean(pong?.available)
}

type PendingOnnxJob = {
  resolve: (parsed: RawOnnxResponse | null) => void
  timer: ReturnType<typeof setTimeout>
}

let onnxChild: ServeChild | null = null
let onnxRl: ReadlineInterface | null = null
let onnxChildDir: string | null = null
let onnxChildIdleMs = 180_000
let onnxNextReqId = 0
let onnxRuntimeUnavailable = false
const onnxPending = new Map<number, PendingOnnxJob>()
const onnxDownloadingDirs = new Set<string>()

export function hasLocalOnnxWeights(modelDir?: string | null): boolean {
  if (!modelDir) return false
  return ONNX_REQUIRED_FILES.every((rel) => existsSync(join(modelDir, rel)))
}

export function isOnnxSemanticReady(modelDir?: string | null): boolean {
  if (onnxRuntimeUnavailable || !modelDir) return false
  return hasLocalOnnxWeights(modelDir)
}

export function getOnnxEmbedderPid(): number | null {
  return onnxChild?.pid ?? null
}

function drainOnnxQueueWithNull() {
  for (const job of onnxPending.values()) {
    clearTimeout(job.timer)
    job.resolve(null)
  }
  onnxPending.clear()
}

function resolveOnnxWorkerCommand(): { command: string; args: string[] } | null {
  const isTs = import.meta.url.endsWith('.ts')
  const workerPath = fileURLToPath(new URL(isTs ? './onnx-embed-worker.ts' : './onnx-embed-worker.js', import.meta.url))
  if (!existsSync(workerPath)) return null
  return isTs
    ? { command: process.execPath, args: ['--import', 'tsx', workerPath] }
    : { command: process.execPath, args: [workerPath] }
}

function ensureOnnxChild(modelDir: string, options: { allowDownload?: boolean; idleMs?: number } = {}): ServeChild | null {
  if (onnxRuntimeUnavailable) return null
  const idleMs = Math.max(1_000, options.idleMs ?? (Number(process.env.AIDE_ONNX_IDLE_MS) || 180_000))
  if (onnxChild && onnxChild.exitCode === null && onnxChild.stdin.writable) {
    if (onnxChildDir === modelDir && onnxChildIdleMs === idleMs) return onnxChild
    shutdownOnnxEmbedder()
  }
  const cmd = resolveOnnxWorkerCommand()
  if (!cmd) {
    onnxRuntimeUnavailable = true
    return null
  }
  try {
    const child = spawn(cmd.command, cmd.args, {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: {
        ...process.env,
        AIDE_ONNX_MODEL_DIR: modelDir,
        AIDE_ONNX_IDLE_MS: String(idleMs),
        AIDE_ONNX_ALLOW_DOWNLOAD: options.allowDownload ? '1' : '0',
      },
    })
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    setChildRef(child, false)
    const teardown = () => {
      if (onnxChild === child) {
        onnxChild = null
        onnxRl = null
        onnxChildDir = null
        drainOnnxQueueWithNull()
      }
      rl.close()
    }
    child.on('error', teardown)
    child.on('exit', teardown)
    child.stdin.on('error', () => {})
    rl.on('line', (line) => {
      let raw: RawOnnxResponse | null = null
      try {
        raw = JSON.parse(line) as RawOnnxResponse
      } catch {
        return
      }
      if (typeof raw?.id !== 'number') return
      const job = onnxPending.get(raw.id)
      if (job) {
        onnxPending.delete(raw.id)
        clearTimeout(job.timer)
        if (raw.available === false && raw.error && /Cannot find package|ERR_MODULE_NOT_FOUND/i.test(raw.error)) {
          onnxRuntimeUnavailable = true
        }
        job.resolve(raw.ok ? raw : null)
      }
      if (onnxPending.size === 0) setChildRef(child, false)
    })
    onnxChild = child
    onnxRl = rl
    onnxChildDir = modelDir
    onnxChildIdleMs = idleMs
    return child
  } catch {
    onnxRuntimeUnavailable = true
    return null
  }
}

export async function invokeOnnxAsync(
  modelDir: string,
  payload: { ping?: boolean; download?: boolean; texts?: string[] },
  options: { timeoutMs?: number; allowDownload?: boolean; idleMs?: number } = {},
): Promise<RawOnnxResponse | null> {
  const child = ensureOnnxChild(modelDir, { allowDownload: options.allowDownload, idleMs: options.idleMs })
  if (!child || !child.stdin.writable) return null
  const reqId = ++onnxNextReqId
  const timeoutMs = options.timeoutMs ?? (payload.download ? 120_000 : 10_000)
  return new Promise<RawOnnxResponse | null>((resolve) => {
    const job: PendingOnnxJob = {
      resolve,
      timer: setTimeout(() => {
        if (!onnxPending.delete(reqId)) return
        if (onnxChild === child) shutdownOnnxEmbedder()
        resolve(null)
      }, timeoutMs),
    }
    job.timer.unref?.()
    onnxPending.set(reqId, job)
    if (onnxPending.size === 1) setChildRef(child, true)
    try {
      child.stdin.write(`${JSON.stringify({ id: reqId, ...payload })}\n`)
    } catch {
      onnxPending.delete(reqId)
      clearTimeout(job.timer)
      if (onnxPending.size === 0) setChildRef(child, false)
      resolve(null)
    }
  })
}

export function triggerOnnxModelDownload(modelDir: string): void {
  if (onnxRuntimeUnavailable || !modelDir || hasLocalOnnxWeights(modelDir) || onnxDownloadingDirs.has(modelDir)) return
  onnxDownloadingDirs.add(modelDir)
  void invokeOnnxAsync(modelDir, { download: true }, { allowDownload: true, timeoutMs: 180_000 }).finally(() => {
    onnxDownloadingDirs.delete(modelDir)
  })
}

export function shutdownOnnxEmbedder() {
  const child = onnxChild
  onnxChild = null
  onnxChildDir = null
  if (onnxRl) {
    onnxRl.close()
    onnxRl = null
  }
  drainOnnxQueueWithNull()
  if (child && child.exitCode === null) {
    setChildRef(child, false)
    try {
      child.stdin.end()
    } catch {}
    child.kill()
  }
}
