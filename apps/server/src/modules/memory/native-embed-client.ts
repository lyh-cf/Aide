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

export type OnnxEncoderManifest = {
  readonly modelKey: string
  readonly repo: string
  readonly repoDir: string
  readonly dim: number
  readonly pooling: 'mean' | 'cls'
  readonly queryPrefix: string
  readonly docPrefix: string
  readonly maxChunkBatch: number
  readonly maxShortBatch: number
}

export const BGE_ZH_MANIFEST: OnnxEncoderManifest = {
  modelKey: 'local:bge-base-zh-v1.5-q8',
  repo: 'Xenova/bge-base-zh-v1.5',
  repoDir: join('Xenova', 'bge-base-zh-v1.5'),
  dim: 768,
  pooling: 'cls',
  queryPrefix: '为这个句子生成表示以用于检索相关文章：',
  docPrefix: '',
  maxChunkBatch: 4,
  maxShortBatch: 8,
}

export const MINILM_MANIFEST: OnnxEncoderManifest = {
  modelKey: 'local:minilm-l12-q8',
  repo: 'Xenova/paraphrase-multilingual-MiniLM-L12-v2',
  repoDir: join('Xenova', 'paraphrase-multilingual-MiniLM-L12-v2'),
  dim: 384,
  pooling: 'mean',
  queryPrefix: '',
  docPrefix: '',
  maxChunkBatch: 4,
  maxShortBatch: 8,
}

export const ONNX_MODEL_KEY = MINILM_MANIFEST.modelKey
export const DEFAULT_ONNX_MODEL_KEY = BGE_ZH_MANIFEST.modelKey

const ONNX_MANIFESTS: readonly OnnxEncoderManifest[] = [BGE_ZH_MANIFEST, MINILM_MANIFEST]

function manifestRequiredFiles(m: OnnxEncoderManifest): string[] {
  return [
    join(m.repoDir, 'onnx', 'model_quantized.onnx'),
    join(m.repoDir, 'config.json'),
    join(m.repoDir, 'tokenizer.json'),
    join(m.repoDir, 'tokenizer_config.json'),
  ]
}

export function hasManifestWeights(modelDir: string | null | undefined, manifest: OnnxEncoderManifest): boolean {
  if (!modelDir) return false
  return manifestRequiredFiles(manifest).every((rel) => existsSync(join(modelDir, rel)))
}

export function resolveLocalOnnxManifest(modelDir?: string | null): OnnxEncoderManifest {
  const override = process.env.AIDE_ONNX_MODEL?.trim().toLowerCase()
  if (override === 'minilm' || override === MINILM_MANIFEST.modelKey) return MINILM_MANIFEST
  if (override === 'bge' || override === BGE_ZH_MANIFEST.modelKey) return BGE_ZH_MANIFEST
  if (modelDir) {
    if (hasManifestWeights(modelDir, BGE_ZH_MANIFEST)) return BGE_ZH_MANIFEST
    // Preserve seamless zero-download compatibility when legacy MiniLM weights are already installed.
    if (hasManifestWeights(modelDir, MINILM_MANIFEST)) return MINILM_MANIFEST
  }
  return BGE_ZH_MANIFEST
}

export function getOnnxManifestByModelKey(modelKey?: string | null): OnnxEncoderManifest | null {
  if (!modelKey) return null
  return ONNX_MANIFESTS.find((m) => m.modelKey === modelKey) ?? null
}

export function isKnownOnnxModelKey(modelKey?: string | null): boolean {
  return getOnnxManifestByModelKey(modelKey) !== null
}

export function activeOnnxModelKey(modelDir?: string | null): string {
  return resolveLocalOnnxManifest(modelDir).modelKey
}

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
  setCachedEmbedding(`${modelKey}::query::${query.trim()}`, emb)
  return emb
}

export function getCachedCloudQueryEmbedding(query: string, modelKey: string): ParsedEmbedding | null {
  return queryEmbeddingCache.get(`${modelKey}::query::${query.trim()}`) ?? null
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
  payload: { ping?: boolean; texts?: string[] },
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
        if (serveChild === child) shutdownLocalEmbedder()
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
  if (localAvailability === 'available' && serveChild && serveChild.exitCode === null) return true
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

// --- Serialized Priority-Queued ONNX Worker Runtime (2 GiB VPS safe) ---
type PendingOnnxJob = {
  resolve: (parsed: RawOnnxResponse | null) => void
  timer: ReturnType<typeof setTimeout>
}

type QueuedOnnxTask = {
  priority: 'foreground' | 'background'
  signal?: AbortSignal
  run: () => Promise<RawOnnxResponse | null>
  resolve: (parsed: RawOnnxResponse | null) => void
}

let onnxChild: ServeChild | null = null
let onnxRl: ReadlineInterface | null = null
let onnxChildDir: string | null = null
let onnxChildModelKey: string | null = null
let onnxChildIdleMs = 180_000
let onnxNextReqId = 0
let onnxRuntimeUnavailable = false
const onnxPending = new Map<number, PendingOnnxJob>()
const onnxDownloadingDirs = new Set<string>()
const onnxTaskQueue: QueuedOnnxTask[] = []
let onnxActive = false
let backgroundPausePredicate: (() => boolean) | null = null

export function setOnnxBackgroundPausePredicate(fn: (() => boolean) | null) {
  backgroundPausePredicate = fn
}

export function isOnnxBackgroundPaused(): boolean {
  return Boolean(backgroundPausePredicate?.())
}

export function isOnnxDownloading(modelDir?: string | null): boolean {
  return Boolean(modelDir && onnxDownloadingDirs.has(modelDir))
}

export function hasLocalOnnxWeights(modelDir?: string | null): boolean {
  if (!modelDir) return false
  return hasManifestWeights(modelDir, resolveLocalOnnxManifest(modelDir))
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

// Pass only minimal runtime & proxy env vars into the ONNX worker (never inherit app secrets).
function buildWorkerEnv(
  modelDir: string,
  manifest: OnnxEncoderManifest,
  idleMs: number,
  allowDownload: boolean,
): Record<string, string> {
  const env: Record<string, string> = {
    AIDE_ONNX_MODEL_DIR: modelDir,
    AIDE_ONNX_MODEL_REPO: manifest.repo,
    AIDE_ONNX_POOLING: manifest.pooling,
    AIDE_ONNX_DIM: String(manifest.dim),
    AIDE_ONNX_QUERY_PREFIX: manifest.queryPrefix,
    AIDE_ONNX_DOC_PREFIX: manifest.docPrefix,
    AIDE_ONNX_IDLE_MS: String(idleMs),
    AIDE_ONNX_ALLOW_DOWNLOAD: allowDownload ? '1' : '0',
  }
  const allowedKeys = [
    'PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'NODE_ENV', 'NODE_OPTIONS',
    'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
    'NODE_USE_ENV_PROXY', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'AIDE_ONNX_MIRROR_HOST',
  ]
  for (const k of allowedKeys) {
    const val = process.env[k]
    if (val !== undefined) env[k] = val
  }
  return env
}

function stopChildWaitExit(child: ServeChild): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(killTimer)
      setChildRef(child, false)
      resolve()
    }
    const killTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {}
      setChildRef(child, false)
      resolve()
    }, 1_000)
    // Keep the child ref'd until it exits so standalone processes do not exit(0) mid-await.
    child.ref()
    child.once('exit', done)
    try {
      child.stdin.end()
    } catch {}
    try {
      child.kill('SIGTERM')
    } catch {}
  })
}

async function ensureOnnxChildAsync(
  modelDir: string,
  manifest: OnnxEncoderManifest,
  options: { allowDownload?: boolean; idleMs?: number } = {},
): Promise<ServeChild | null> {
  if (onnxRuntimeUnavailable) return null
  const requestedIdleMs = options.idleMs !== undefined ? Math.max(1_000, options.idleMs) : undefined
  const idleMs = requestedIdleMs ?? (Number(process.env.AIDE_ONNX_IDLE_MS) || 180_000)
  if (onnxChild && onnxChild.exitCode === null && onnxChild.stdin.writable) {
    if (
      onnxChildDir === modelDir &&
      onnxChildModelKey === manifest.modelKey &&
      (requestedIdleMs === undefined || onnxChildIdleMs === requestedIdleMs)
    ) {
      return onnxChild
    }
    const prev = onnxChild
    shutdownOnnxEmbedder()
    await stopChildWaitExit(prev)
  }
  const cmd = resolveOnnxWorkerCommand()
  if (!cmd) {
    onnxRuntimeUnavailable = true
    return null
  }
  try {
    const child = spawn(cmd.command, cmd.args, {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: buildWorkerEnv(modelDir, manifest, idleMs, Boolean(options.allowDownload)),
    })
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    setChildRef(child, false)
    const teardown = () => {
      if (onnxChild === child) {
        onnxChild = null
        onnxRl = null
        onnxChildDir = null
        onnxChildModelKey = null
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
    onnxChildModelKey = manifest.modelKey
    onnxChildIdleMs = idleMs
    return child
  } catch {
    onnxRuntimeUnavailable = true
    return null
  }
}

async function pumpOnnxQueue() {
  if (onnxActive) return
  onnxActive = true
  try {
    while (onnxTaskQueue.length > 0) {
      // Foreground tasks always run before background backfill tasks.
      const fgIdx = onnxTaskQueue.findIndex((t) => t.priority === 'foreground')
      const idx = fgIdx >= 0 ? fgIdx : 0
      const task = onnxTaskQueue.splice(idx, 1)[0]!
      if (task.signal?.aborted || (task.priority === 'background' && isOnnxBackgroundPaused())) {
        task.resolve(null)
        continue
      }
      try {
        task.resolve(await task.run())
      } catch {
        task.resolve(null)
      }
    }
  } finally {
    onnxActive = false
  }
}

export function invokeOnnxAsync(
  modelDir: string,
  payload: { ping?: boolean; download?: boolean; texts?: string[]; role?: 'query' | 'document' },
  options: {
    timeoutMs?: number
    allowDownload?: boolean
    idleMs?: number
    priority?: 'foreground' | 'background'
    signal?: AbortSignal
    manifest?: OnnxEncoderManifest
  } = {},
): Promise<RawOnnxResponse | null> {
  const priority = options.priority ?? (payload.download ? 'background' : 'foreground')
  if (options.signal?.aborted) return Promise.resolve(null)
  if (priority === 'background' && isOnnxBackgroundPaused()) return Promise.resolve(null)
  // Bound queue depth so background bursts never starve foreground latency or balloon memory.
  if (priority === 'background' && onnxTaskQueue.length >= 24) return Promise.resolve(null)

  const manifest = options.manifest ?? resolveLocalOnnxManifest(modelDir)
  const timeoutMs =
    options.timeoutMs ??
    (payload.download ? 180_000 : priority === 'background' ? 30_000 : 15_000)

  return new Promise<RawOnnxResponse | null>((resolve) => {
    onnxTaskQueue.push({
      priority,
      signal: options.signal,
      resolve,
      run: async () => {
        const child = await ensureOnnxChildAsync(modelDir, manifest, {
          allowDownload: options.allowDownload,
          idleMs: options.idleMs,
        })
        if (!child || !child.stdin.writable || options.signal?.aborted) return null
        const reqId = ++onnxNextReqId
        return new Promise<RawOnnxResponse | null>((done) => {
          const onAbort = () => {
            if (!onnxPending.delete(reqId)) return
            clearTimeout(job.timer)
            if (onnxPending.size === 0) setChildRef(child, false)
            done(null)
          }
          const job: PendingOnnxJob = {
            resolve: (res) => {
              options.signal?.removeEventListener('abort', onAbort)
              done(res)
            },
            timer: setTimeout(() => {
              if (!onnxPending.delete(reqId)) return
              options.signal?.removeEventListener('abort', onAbort)
              if (onnxChild === child) shutdownOnnxEmbedder()
              done(null)
            }, timeoutMs),
          }
          job.timer.unref?.()
          options.signal?.addEventListener('abort', onAbort, { once: true })
          onnxPending.set(reqId, job)
          if (onnxPending.size === 1) setChildRef(child, true)
          try {
            child.stdin.write(`${JSON.stringify({ id: reqId, ...payload })}\n`)
          } catch {
            onnxPending.delete(reqId)
            clearTimeout(job.timer)
            options.signal?.removeEventListener('abort', onAbort)
            if (onnxPending.size === 0) setChildRef(child, false)
            done(null)
          }
        })
      },
    })
    void pumpOnnxQueue()
  })
}

export function triggerOnnxModelDownload(modelDir: string): void {
  if (onnxRuntimeUnavailable || !modelDir || hasLocalOnnxWeights(modelDir) || onnxDownloadingDirs.has(modelDir)) return
  const manifest = resolveLocalOnnxManifest(modelDir)
  onnxDownloadingDirs.add(modelDir)
  void invokeOnnxAsync(
    modelDir,
    { download: true },
    { allowDownload: true, timeoutMs: 180_000, priority: 'background', manifest },
  ).finally(() => {
    onnxDownloadingDirs.delete(modelDir)
  })
}

export function shutdownOnnxEmbedder() {
  const child = onnxChild
  onnxChild = null
  onnxChildDir = null
  onnxChildModelKey = null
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
