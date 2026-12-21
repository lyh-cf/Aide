import { spawn, spawnSync, type ChildProcessByStdio } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createInterface, type Interface as ReadlineInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { keywordFeatures } from '../../keywords.js'

export type ParsedTokenVector = {
  token: string
  weight: number
  lang: number
  vec: Float32Array
}

export type ParsedEmbedding = {
  kind: 'colbert_local' | 'cloud_dense' | 'ngram_fallback'
  dim: number
  dense: Float32Array
  tokens: ParsedTokenVector[]
  modelKey: string
}

export const LOCAL_MODEL_KEY = 'local:nl300'
export const FALLBACK_MODEL_KEY = 'fallback:ngram256'
const FALLBACK_DIM = 256
const HALF_LIFE_DAYS = 30
const DAY_MS = 86_400_000

const executablePath = fileURLToPath(new URL('../../../dist/text-embed', import.meta.url))

type RawNativeResponse = {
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
  }[]
}

type PendingServeJob = {
  resolve: (parsed: RawNativeResponse | null) => void
  timer: ReturnType<typeof setTimeout>
}

let serveChild: ChildProcessByStdio<Writable, Readable, null> | null = null
let serveRl: ReadlineInterface | null = null
let nextServeReqId = 0
const servePending = new Map<number, PendingServeJob>()
let localAvailability: 'unknown' | 'available' | 'unavailable' = 'unknown'

const queryEmbeddingCache = new Map<string, ParsedEmbedding>()
const MAX_QUERY_CACHE = 512

function setCachedEmbedding(cacheKey: string, value: ParsedEmbedding) {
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

function ensureServeChild(): ChildProcessByStdio<Writable, Readable, null> | null {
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
    child.unref()
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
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
      if (servePending.size === 0) {
        child.unref()
      }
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

async function invokeNativeAsync(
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
    child.ref()
    servePending.set(reqId, job)
    try {
      child.stdin.write(`${JSON.stringify({ id: reqId, ...payload })}\n`)
    } catch {
      servePending.delete(reqId)
      clearTimeout(job.timer)
      if (servePending.size === 0) child.unref()
      resolve(null)
    }
  })
}

function invokeOneShotSync(payload: {
  ping?: boolean
  texts?: string[]
}): RawNativeResponse | null {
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

function base64ToFloat32(b64: string, count: number): Float32Array {
  if (!b64 || count <= 0) return new Float32Array(0)
  const buf = Buffer.from(b64, 'base64')
  const out = new Float32Array(count)
  const maxFloats = Math.min(count, Math.floor(buf.byteLength / 4))
  for (let i = 0; i < maxFloats; i++) {
    out[i] = buf.readFloatLE(i * 4)
  }
  return out
}

function buildFallbackNgramEmbedding(text: string): ParsedEmbedding {
  const vec = new Float32Array(FALLBACK_DIM)
  const normalized = text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, ' ').trim()
  const compact = normalized.replace(/\s+/g, '')
  for (let n = 2; n <= 3; n++) {
    for (let i = 0; i + n <= compact.length; i++) {
      const gram = compact.slice(i, i + n)
      let h = 2166136261
      for (let c = 0; c < gram.length; c++) {
        h ^= gram.charCodeAt(c)
        h = Math.imul(h, 16777619)
      }
      const bucket = (h >>> 0) % FALLBACK_DIM
      const sign = (h & 1) === 0 ? 1 : -1
      vec[bucket] = (vec[bucket] ?? 0) + sign * (n === 3 ? 1.2 : 1.0)
    }
  }
  let normSq = 0
  for (let i = 0; i < FALLBACK_DIM; i++) normSq += vec[i]! * vec[i]!
  if (normSq > 1e-12) {
    const inv = 1 / Math.sqrt(normSq)
    for (let i = 0; i < FALLBACK_DIM; i++) vec[i] = vec[i]! * inv
  }
  return {
    kind: 'ngram_fallback',
    dim: FALLBACK_DIM,
    dense: vec,
    tokens: [],
    modelKey: FALLBACK_MODEL_KEY,
  }
}

function decodeNativeBatchItems(
  native: RawNativeResponse | null,
  uncachedTexts: readonly string[],
): ParsedEmbedding[] {
  const decoded: ParsedEmbedding[] = new Array(uncachedTexts.length)
  if (native && native.items.length === uncachedTexts.length) {
    const dim = native.dim
    for (let k = 0; k < uncachedTexts.length; k++) {
      const raw = native.items[k]!
      const dense = base64ToFloat32(raw.dense, dim)
      const tokenCount = raw.tokens.length
      const flatVecs = base64ToFloat32(raw.vecs, tokenCount * dim)
      const tokens: ParsedTokenVector[] = new Array(tokenCount)
      for (let t = 0; t < tokenCount; t++) {
        tokens[t] = {
          token: raw.tokens[t]!,
          weight: raw.weights[t] ?? 1,
          lang: raw.langs[t] ?? 0,
          vec: flatVecs.subarray(t * dim, (t + 1) * dim),
        }
      }
      const parsed: ParsedEmbedding = {
        kind: 'colbert_local',
        dim,
        dense,
        tokens,
        modelKey: LOCAL_MODEL_KEY,
      }
      setCachedEmbedding(`${LOCAL_MODEL_KEY}::${uncachedTexts[k]!}`, parsed)
      decoded[k] = parsed
    }
  } else {
    for (let k = 0; k < uncachedTexts.length; k++) {
      const fallback = buildFallbackNgramEmbedding(uncachedTexts[k]!)
      if (localAvailability === 'unavailable') {
        setCachedEmbedding(`${LOCAL_MODEL_KEY}::${uncachedTexts[k]!}`, fallback)
      }
      decoded[k] = fallback
    }
  }
  return decoded
}

export function peekCachedLocalEmbedding(text: string): ParsedEmbedding | null {
  return queryEmbeddingCache.get(`${LOCAL_MODEL_KEY}::${text.trim()}`) ?? null
}

export async function embedLocalBatchAsync(texts: string[]): Promise<ParsedEmbedding[]> {
  if (!texts.length) return []
  const out: (ParsedEmbedding | null)[] = new Array(texts.length).fill(null)
  const uncachedIndices: number[] = []
  const uncachedTexts: string[] = []

  for (let i = 0; i < texts.length; i++) {
    const trimmed = texts[i]!.trim()
    const key = `${LOCAL_MODEL_KEY}::${trimmed}`
    const hit = queryEmbeddingCache.get(key)
    if (hit) {
      out[i] = hit
    } else {
      uncachedIndices.push(i)
      uncachedTexts.push(trimmed)
    }
  }

  if (uncachedTexts.length > 0) {
    const native = await invokeNativeAsync({ texts: uncachedTexts })
    const decoded = decodeNativeBatchItems(native, uncachedTexts)
    for (let k = 0; k < uncachedIndices.length; k++) {
      out[uncachedIndices[k]!] = decoded[k]!
    }
  }

  return out as ParsedEmbedding[]
}

export async function embedLocalTextAsync(text: string): Promise<ParsedEmbedding> {
  const batch = await embedLocalBatchAsync([text])
  return batch[0]!
}

export function embedLocalBatchSync(texts: string[]): ParsedEmbedding[] {
  if (!texts.length) return []
  const out: (ParsedEmbedding | null)[] = new Array(texts.length).fill(null)
  const uncachedIndices: number[] = []
  const uncachedTexts: string[] = []

  for (let i = 0; i < texts.length; i++) {
    const trimmed = texts[i]!.trim()
    const key = `${LOCAL_MODEL_KEY}::${trimmed}`
    const hit = queryEmbeddingCache.get(key)
    if (hit) {
      out[i] = hit
    } else {
      uncachedIndices.push(i)
      uncachedTexts.push(trimmed)
    }
  }

  if (uncachedTexts.length > 0) {
    const native = invokeOneShotSync({ texts: uncachedTexts })
    const decoded = decodeNativeBatchItems(native, uncachedTexts)
    for (let k = 0; k < uncachedIndices.length; k++) {
      out[uncachedIndices[k]!] = decoded[k]!
    }
  }

  return out as ParsedEmbedding[]
}

export function embedLocalTextSync(text: string): ParsedEmbedding {
  return embedLocalBatchSync([text])[0]!
}

export function serializeEmbedding(emb: ParsedEmbedding): Buffer {
  const kindByte = emb.kind === 'colbert_local' ? 1 : emb.kind === 'cloud_dense' ? 2 : 3
  const dim = emb.dim
  const tokenCount = emb.kind === 'colbert_local' ? emb.tokens.length : 0
  const tokenBufs = tokenCount > 0 ? emb.tokens.map((t) => Buffer.from(t.token, 'utf8')) : []
  const tokenBytesTotal = tokenBufs.reduce((sum, b) => sum + 2 + b.byteLength, 0)
  const totalBytes =
    8 +
    dim * 4 +
    (tokenCount > 0 ? tokenCount * 4 + tokenCount + tokenCount * dim * 4 + tokenBytesTotal : 0)

  const buf = Buffer.allocUnsafe(totalBytes)
  buf[0] = 0x41
  buf[1] = 0x45
  buf[2] = 1
  buf[3] = kindByte
  buf.writeUInt16LE(dim, 4)
  buf.writeUInt16LE(tokenCount, 6)

  let offset = 8
  for (let i = 0; i < dim; i++) {
    buf.writeFloatLE(emb.dense[i] ?? 0, offset)
    offset += 4
  }

  if (tokenCount > 0) {
    for (let t = 0; t < tokenCount; t++) {
      buf.writeFloatLE(emb.tokens[t]!.weight, offset)
      offset += 4
    }
    for (let t = 0; t < tokenCount; t++) {
      buf[offset++] = emb.tokens[t]!.lang & 0xff
    }
    for (let t = 0; t < tokenCount; t++) {
      const v = emb.tokens[t]!.vec
      for (let i = 0; i < dim; i++) {
        buf.writeFloatLE(v[i] ?? 0, offset)
        offset += 4
      }
    }
    for (let t = 0; t < tokenCount; t++) {
      const tb = tokenBufs[t]!
      buf.writeUInt16LE(tb.byteLength, offset)
      offset += 2
      tb.copy(buf, offset)
      offset += tb.byteLength
    }
  }

  return buf
}

export function deserializeEmbedding(blob: Buffer | Uint8Array | null | undefined, modelKey: string | null): ParsedEmbedding | null {
  if (!blob || blob.byteLength < 12) return null
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength)
  if (buf[0] !== 0x41 || buf[1] !== 0x45 || buf[2] !== 1) return null
  const kindByte = buf[3]
  const dim = buf.readUInt16LE(4)
  const tokenCount = buf.readUInt16LE(6)
  if (dim < 8 || dim > 8192) return null
  const minExpected = 8 + dim * 4 + (tokenCount > 0 ? tokenCount * 4 + tokenCount + tokenCount * dim * 4 : 0)
  if (buf.byteLength < minExpected) return null

  let offset = 8
  const dense = new Float32Array(dim)
  for (let i = 0; i < dim; i++) {
    dense[i] = buf.readFloatLE(offset)
    offset += 4
  }

  const tokens: ParsedTokenVector[] = []
  if (tokenCount > 0 && kindByte === 1) {
    const weights = new Float32Array(tokenCount)
    for (let t = 0; t < tokenCount; t++) {
      weights[t] = buf.readFloatLE(offset)
      offset += 4
    }
    const langs = new Uint8Array(tokenCount)
    for (let t = 0; t < tokenCount; t++) {
      langs[t] = buf[offset++]!
    }
    const allVecs = new Float32Array(tokenCount * dim)
    for (let i = 0; i < tokenCount * dim; i++) {
      allVecs[i] = buf.readFloatLE(offset)
      offset += 4
    }
    for (let t = 0; t < tokenCount; t++) {
      if (offset + 2 > buf.byteLength) return null
      const len = buf.readUInt16LE(offset)
      offset += 2
      if (offset + len > buf.byteLength) return null
      const tokenStr = buf.toString('utf8', offset, offset + len)
      offset += len
      tokens.push({
        token: tokenStr,
        weight: weights[t]!,
        lang: langs[t]!,
        vec: allVecs.subarray(t * dim, (t + 1) * dim),
      })
    }
  }

  const kind: ParsedEmbedding['kind'] =
    kindByte === 1 ? 'colbert_local' : kindByte === 2 ? 'cloud_dense' : 'ngram_fallback'
  const resolvedKey =
    modelKey ?? (kind === 'colbert_local' ? LOCAL_MODEL_KEY : kind === 'ngram_fallback' ? FALLBACK_MODEL_KEY : 'cloud:unknown')

  return {
    kind,
    dim,
    dense,
    tokens,
    modelKey: resolvedKey,
  }
}

export function dotFloat32(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length)
  let sum = 0
  for (let i = 0; i < len; i++) {
    sum += a[i]! * b[i]!
  }
  return sum
}

export function scoreVectorSimilarity(
  queryEmb: ParsedEmbedding,
  docEmb: ParsedEmbedding,
  tokenDocFreq?: ReadonlyMap<string, number>,
  corpusSize = 1,
): number {
  if (
    queryEmb.kind === 'cloud_dense' &&
    docEmb.kind === 'cloud_dense' &&
    queryEmb.dim === docEmb.dim &&
    queryEmb.modelKey === docEmb.modelKey
  ) {
    const raw = dotFloat32(queryEmb.dense, docEmb.dense)
    return raw <= 0.2 ? 0 : Math.min(1, (raw - 0.2) / 0.8)
  }

  if (queryEmb.kind === 'colbert_local' && docEmb.kind === 'colbert_local' && queryEmb.dim === docEmb.dim) {
    if (!queryEmb.tokens.length || !docEmb.tokens.length) return 0
    let weightedSum = 0
    let weightTotal = 0
    let minHeavy = 1.0
    let hasHeavy = false
    let missedLatin = false
    for (const qt of queryEmb.tokens) {
      let best = 0
      for (const dt of docEmb.tokens) {
        if (qt.token === dt.token && qt.lang === dt.lang) {
          const exactScore = Math.min(1.0, 0.45 + 0.55 * dt.weight)
          if (exactScore > best) best = exactScore
          continue
        }
        if (qt.lang !== dt.lang) continue
        const rawDot = dotFloat32(qt.vec, dt.vec)
        if (rawDot <= 0.05) continue
        const hinged = (rawDot - 0.05) / 0.95
        const s = hinged * Math.min(1.0, 0.55 + 0.45 * dt.weight)
        if (s > best) best = s
      }
      if (qt.lang === 1 && best === 0) {
        missedLatin = true
      }
      const df = tokenDocFreq?.get(qt.token) ?? 0
      const idf = Math.log((corpusSize + 1) / (df + 1)) + 1
      const w = qt.weight * idf
      weightedSum += w * best
      weightTotal += w
      if (qt.token.length >= 2 && qt.weight >= 0.75) {
        hasHeavy = true
        if (best < minHeavy) minHeavy = best
      }
    }
    const maxSim = weightTotal > 0 ? weightedSum / weightTotal : 0
    if (!hasHeavy) minHeavy = maxSim
    let score = Math.min(1, 0.62 * maxSim + 0.38 * minHeavy)
    if (missedLatin) score *= 0.55
    return score
  }

  if (queryEmb.dim === docEmb.dim && queryEmb.dense.length > 0) {
    const raw = dotFloat32(queryEmb.dense, docEmb.dense)
    return raw <= 0.15 ? 0 : Math.min(1, (raw - 0.15) / 0.85)
  }

  return 0
}

export function computeRecencyDecay(validFrom: number, now: number, tier: 'core' | 'episodic'): number {
  if (tier === 'core') return 1.0
  const ageDays = Math.max(0, now - validFrom) / DAY_MS
  return Math.pow(2, -ageDays / HALF_LIFE_DAYS)
}

export function normalizeSemanticText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

export function scorePairwiseSimilarity(
  aFeatures: ReadonlySet<string>,
  aEmb: ParsedEmbedding | null,
  bFeatures: ReadonlySet<string>,
  bEmb: ParsedEmbedding | null,
): number {
  let inter = 0
  for (const tok of aFeatures) {
    if (bFeatures.has(tok)) inter++
  }
  const union = aFeatures.size + bFeatures.size - inter
  const jaccard = union > 0 ? inter / union : 0

  let vecSim = 0
  if (aEmb && bEmb && aEmb.dim === bEmb.dim && aEmb.kind === bEmb.kind && aEmb.dense.length > 0) {
    vecSim = Math.max(0, dotFloat32(aEmb.dense, bEmb.dense))
  }
  return Math.max(jaccard, vecSim * 0.85)
}

export type HybridCandidateInput<T> = {
  item: T
  id: string
  text: string
  triggers: readonly string[]
  tier: 'core' | 'episodic'
  validFrom: number
  importance: number
  embedding: ParsedEmbedding | null
  ftsBoost?: number
  pinnedBoost?: number
}

export type HybridScoredItem<T> = {
  item: T
  id: string
  lexicalScore: number
  vectorScore: number
  triggerScore: number
  hybridRelevance: number
  recencyDecay: number
  importanceFactor: number
  finalScore: number
}

export function scoreHybridCandidates<T>(
  candidates: readonly HybridCandidateInput<T>[],
  query: string,
  queryEmb: ParsedEmbedding,
  now: number,
): {
  scored: (HybridScoredItem<T> & { features: Set<string>; embedding: ParsedEmbedding | null })[]
} {
  if (!candidates.length) return { scored: [] }
  const qFeatures = keywordFeatures(query)
  const qNorm = normalizeSemanticText(query)
  const queryNumbers = query.match(/\b\d{2,}\b/g) ?? []
  const queryLatinTokens = queryEmb.tokens.filter((t) => t.lang === 1).map((t) => t.token)
  const docFeatures = candidates.map((c) =>
    keywordFeatures(c.triggers.length ? `${c.text} ${c.triggers.join(' ')}` : c.text),
  )

  const bigramDf = new Map<string, number>()
  for (const feats of docFeatures) {
    for (const f of feats) {
      if (qFeatures.has(f)) bigramDf.set(f, (bigramDf.get(f) ?? 0) + 1)
    }
  }

  const tokenDf = new Map<string, number>()
  for (const c of candidates) {
    if (!c.embedding?.tokens.length) continue
    const seen = new Set<string>()
    for (const t of c.embedding.tokens) {
      if (!seen.has(t.token)) {
        seen.add(t.token)
        tokenDf.set(t.token, (tokenDf.get(t.token) ?? 0) + 1)
      }
    }
  }

  const nDocs = candidates.length
  const featureSpec = (f: string) => (f.length >= 3 && /^[a-z0-9]/i.test(f) ? 2.2 : 1.0)
  let maxLexWeight = 0
  for (const f of qFeatures) {
    maxLexWeight += (Math.log((nDocs + 1) / ((bigramDf.get(f) ?? 0) + 1)) + 1) * featureSpec(f)
  }

  const scored = candidates.map((c, idx) => {
    const feats = docFeatures[idx]!
    let lexSum = 0
    for (const f of qFeatures) {
      if (feats.has(f)) {
        lexSum += (Math.log((nDocs + 1) / ((bigramDf.get(f) ?? 0) + 1)) + 1) * featureSpec(f)
      }
    }
    let lexicalScore = maxLexWeight > 0 ? lexSum / maxLexWeight : 0
    if (qNorm.length >= 2) {
      const dNorm = normalizeSemanticText(c.text)
      if (dNorm.includes(qNorm) || (dNorm.length >= 4 && qNorm.includes(dNorm))) {
        lexicalScore = Math.min(1, lexicalScore + 0.35)
      }
    }
    if (c.ftsBoost && c.ftsBoost > 0) {
      lexicalScore = Math.min(1, Math.max(lexicalScore, Math.min(0.85, c.ftsBoost / 12)))
    }

    let vectorScore = c.embedding
      ? scoreVectorSimilarity(queryEmb, c.embedding, tokenDf, nDocs)
      : 0
    const docCombinedLower = (
      c.triggers.length ? `${c.text} ${c.triggers.join(' ')}` : c.text
    ).toLowerCase()
    const missedNumbers =
      queryNumbers.length > 0 && queryNumbers.every((num) => !docCombinedLower.includes(num))
    const missedLatinLex =
      queryLatinTokens.length > 0 &&
      queryLatinTokens.every((tok) => !docCombinedLower.includes(tok))
    if (missedNumbers) {
      vectorScore *= 0.55
    }
    if (missedNumbers || missedLatinLex) {
      lexicalScore *= 0.55
    }

    let triggerScore = 0
    if (c.triggers.length > 0 && qNorm.length >= 2) {
      for (const trig of c.triggers) {
        const tNorm = normalizeSemanticText(trig)
        if (!tNorm) continue
        if (qNorm.includes(tNorm) || tNorm.includes(qNorm)) {
          triggerScore = Math.max(triggerScore, 0.92)
          continue
        }
        const tFeats = keywordFeatures(trig)
        if (tFeats.size > 0) {
          let hit = 0
          for (const f of tFeats) if (qFeatures.has(f)) hit++
          triggerScore = Math.max(triggerScore, (hit / tFeats.size) * 0.8)
        }
      }
    }

    const baseHybrid = 0.74 * vectorScore + 0.26 * lexicalScore
    const hybridRelevance = Math.min(
      1.0,
      Math.max(baseHybrid, 0.85 * triggerScore + 0.15 * baseHybrid) +
        (lexicalScore >= 0.55 ? 0.1 : 0) +
        (c.pinnedBoost ?? 0),
    )

    const recencyDecay = computeRecencyDecay(c.validFrom, now, c.tier)
    const clampedImp = Math.min(10, Math.max(1, Math.round(c.importance || 5)))
    const importanceFactor = clampedImp / 5
    const finalScore = hybridRelevance * recencyDecay * importanceFactor

    return {
      item: c.item,
      id: c.id,
      lexicalScore,
      vectorScore,
      triggerScore,
      hybridRelevance,
      recencyDecay,
      importanceFactor,
      finalScore,
      features: feats,
      embedding: c.embedding,
      inputOrder: idx,
    }
  })

  scored.sort((a, b) => {
    const diff = b.finalScore - a.finalScore
    return Math.abs(diff) > 1e-12 ? diff : a.inputOrder - b.inputOrder
  })
  return { scored }
}

export function mmrSelectWithBudget<T>(
  scored: readonly (HybridScoredItem<T> & {
    features: Set<string>
    embedding: ParsedEmbedding | null
    renderedLength: number
    inputOrder?: number
  })[],
  options: {
    budgetChars: number
    limit?: number
    minRelevance?: number
    lambda?: number
  },
): { selected: HybridScoredItem<T>[]; omitted: boolean } {
  const lambda = options.lambda ?? 0.75
  const minRel = options.minRelevance ?? 0
  const maxItems = options.limit ?? Infinity
  const positiveFloor = Math.max(minRel, 0.065)
  const positive = scored.filter((c) => c.hybridRelevance >= positiveFloor && c.finalScore > 0)
  const zeroFill =
    minRel === 0
      ? [...scored.filter((c) => !(c.hybridRelevance >= positiveFloor && c.finalScore > 0))].sort(
          (a, b) => (a.inputOrder ?? 0) - (b.inputOrder ?? 0),
        )
      : []

  const totalEligible = positive.length + zeroFill.length
  if (totalEligible === 0) {
    return { selected: [], omitted: scored.length > 0 && minRel === 0 }
  }

  const chosen: (typeof scored)[number][] = []
  let usedChars = 0
  let skippedForBudget = false

  if (positive.length > 0) {
    const topScore = Math.max(...positive.map((c) => c.finalScore), 1e-9)
    const pool = [...positive]
    while (pool.length > 0 && chosen.length < maxItems) {
      let bestIdx = -1
      let bestMmr = -Infinity

      for (let i = 0; i < pool.length; i++) {
        const cand = pool[i]!
        const needed = cand.renderedLength + (chosen.length > 0 ? 1 : 0)
        if (usedChars + needed > options.budgetChars) {
          skippedForBudget = true
          continue
        }
        const normRel = cand.finalScore / topScore
        let maxDupSim = 0
        for (const prev of chosen) {
          const sim = scorePairwiseSimilarity(
            cand.features,
            cand.embedding,
            prev.features,
            prev.embedding,
          )
          if (sim > maxDupSim) maxDupSim = sim
        }
        const mmr = chosen.length === 0 ? normRel : lambda * normRel - (1 - lambda) * maxDupSim
        if (mmr > bestMmr) {
          bestMmr = mmr
          bestIdx = i
        }
      }

      if (bestIdx < 0) break
      const picked = pool.splice(bestIdx, 1)[0]!
      usedChars += picked.renderedLength + (chosen.length > 0 ? 1 : 0)
      chosen.push(picked)
    }
  }

  if (zeroFill.length > 0 && chosen.length < maxItems) {
    for (const cand of zeroFill) {
      if (chosen.length >= maxItems) break
      const needed = cand.renderedLength + (chosen.length > 0 ? 1 : 0)
      if (usedChars + needed > options.budgetChars) {
        skippedForBudget = true
        break
      }
      usedChars += needed
      chosen.push(cand)
    }
  }

  return {
    selected: chosen,
    omitted: skippedForBudget || chosen.length < totalEligible,
  }
}
