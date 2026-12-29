import { createInterface } from 'node:readline'

const MODEL_REPO = 'Xenova/paraphrase-multilingual-MiniLM-L12-v2'
const IDLE_MS = Math.max(1_000, Number(process.env.AIDE_ONNX_IDLE_MS) || 180_000)
const MODEL_DIR = process.env.AIDE_ONNX_MODEL_DIR || ''
const ALLOW_DOWNLOAD = process.env.AIDE_ONNX_ALLOW_DOWNLOAD === '1'
const MIRROR_HOST = process.env.AIDE_ONNX_MIRROR_HOST || 'https://hf-mirror.com/'

type FeatureExtractor = (
  input: string[],
  options: { pooling: 'mean'; normalize: true },
) => Promise<{ data: Float32Array; dims: number[] }>

type TransformersModule = {
  env: {
    cacheDir: string
    localModelPath: string
    allowRemoteModels: boolean
    allowLocalModels: boolean
    remoteHost: string
    backends?: { onnx?: { wasm?: { numThreads?: number } } }
  }
  pipeline: (
    task: 'feature-extraction',
    model: string,
    options: Record<string, unknown>,
  ) => Promise<FeatureExtractor>
}

let extractorPromise: Promise<FeatureExtractor> | null = null
let idleTimer: ReturnType<typeof setTimeout> | null = null
let inFlight = 0

function clearIdleTimer() {
  if (idleTimer) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
}

function scheduleIdleTimer() {
  clearIdleTimer()
  if (inFlight > 0) return
  idleTimer = setTimeout(() => {
    if (inFlight === 0) process.exit(0)
  }, IDLE_MS)
  idleTimer.unref?.()
}

async function loadExtractor(allowRemote: boolean): Promise<FeatureExtractor> {
  const pkg = '@huggingface/transformers'
  const mod = (await import(pkg)) as unknown as TransformersModule
  if (MODEL_DIR) {
    mod.env.cacheDir = MODEL_DIR
    mod.env.localModelPath = MODEL_DIR
  }
  mod.env.allowLocalModels = true
  mod.env.allowRemoteModels = allowRemote
  if (mod.env.backends?.onnx?.wasm) {
    mod.env.backends.onnx.wasm.numThreads = 1
  }
  const opts = {
    dtype: 'q8',
    local_files_only: !allowRemote,
    session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 },
  }
  try {
    return await mod.pipeline('feature-extraction', MODEL_REPO, opts)
  } catch (err) {
    if (!allowRemote) throw err
    mod.env.remoteHost = MIRROR_HOST
    return await mod.pipeline('feature-extraction', MODEL_REPO, opts)
  }
}

function getExtractor(allowRemote: boolean): Promise<FeatureExtractor> {
  if (!extractorPromise) {
    extractorPromise = loadExtractor(allowRemote).catch((err) => {
      extractorPromise = null
      throw err
    })
  }
  return extractorPromise
}

function writeReply(payload: Record<string, unknown>) {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
scheduleIdleTimer()

rl.on('line', (line) => {
  void (async () => {
    let req: { id?: number; ping?: boolean; download?: boolean; texts?: string[] }
    try {
      req = JSON.parse(line) as { id?: number; ping?: boolean; download?: boolean; texts?: string[] }
    } catch {
      return
    }
    const id = typeof req.id === 'number' ? req.id : null
    inFlight++
    clearIdleTimer()
    try {
      const extractor = await getExtractor(Boolean(req.download || ALLOW_DOWNLOAD))
      if (req.ping || req.download) {
        writeReply({ id, ok: true, available: true, dim: 384, vectors: [] })
        return
      }
      const texts = Array.isArray(req.texts) ? req.texts.map((t) => String(t)) : []
      if (!texts.length) {
        writeReply({ id, ok: true, available: true, dim: 384, vectors: [] })
        return
      }
      const out = await extractor(texts, { pooling: 'mean', normalize: true })
      const dim = out.dims[out.dims.length - 1] ?? 384
      const vectors: string[] = new Array(texts.length)
      for (let i = 0; i < texts.length; i++) {
        const slice = out.data.subarray(i * dim, (i + 1) * dim)
        const buf = Buffer.allocUnsafe(dim * 4)
        for (let j = 0; j < dim; j++) buf.writeFloatLE(slice[j] ?? 0, j * 4)
        vectors[i] = buf.toString('base64')
      }
      writeReply({ id, ok: true, available: true, dim, vectors })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      writeReply({ id, ok: false, available: false, error: message })
    } finally {
      inFlight = Math.max(0, inFlight - 1)
      scheduleIdleTimer()
    }
  })()
})

rl.on('close', () => {
  process.exit(0)
})
