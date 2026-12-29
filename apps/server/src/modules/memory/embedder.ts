import { keywordFeatures } from '../../keywords.js'
import {
  ONNX_MODEL_KEY,
  invokeNativeAsync,
  invokeOneShotSync,
  invokeOnnxAsync,
  isOnnxSemanticReady,
  localAvailability,
  queryEmbeddingCache,
  setCachedEmbedding,
  type ParsedEmbedding,
  type ParsedTokenVector,
  type RawNativeResponse,
} from './native-embed-client.js'
export {
  ONNX_MODEL_KEY,
  clearQueryEmbeddingCache,
  getLocalEmbedderPid,
  getOnnxEmbedderPid,
  hasLocalOnnxWeights,
  invokeNativeAsyncForTest,
  isLocalSemanticAvailable,
  isOnnxSemanticReady,
  shutdownLocalEmbedder,
  shutdownOnnxEmbedder,
  triggerOnnxModelDownload,
  warmLocalSemanticAsync,
  cacheCloudQueryEmbedding,
  getCachedCloudQueryEmbedding,
  type ParsedEmbedding,
  type ParsedTokenVector,
} from './native-embed-client.js'

export const LOCAL_MODEL_KEY = 'local:nl300'
export const FALLBACK_MODEL_KEY = 'fallback:ngram256'
const FALLBACK_DIM = 256
const HALF_LIFE_DAYS = 30
const DAY_MS = 86_400_000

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
  const normalized = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, ' ')
    .trim()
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

function decodeNativeBatchItems(native: RawNativeResponse | null, uncachedTexts: readonly string[], cache: boolean): ParsedEmbedding[] {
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
        ...(raw.latin !== undefined ? { latin: raw.latin } : {}),
        ...(raw.isPlace !== undefined ? { isPlace: raw.isPlace } : {}),
        ...(raw.isPerson !== undefined ? { isPerson: raw.isPerson } : {}),
      }
      if (cache) setCachedEmbedding(`${LOCAL_MODEL_KEY}::${uncachedTexts[k]!}`, parsed)
      decoded[k] = parsed
    }
  } else {
    for (let k = 0; k < uncachedTexts.length; k++) {
      const fallback = buildFallbackNgramEmbedding(uncachedTexts[k]!)
      if (cache && localAvailability === 'unavailable') {
        setCachedEmbedding(`${LOCAL_MODEL_KEY}::${uncachedTexts[k]!}`, fallback)
      }
      decoded[k] = fallback
    }
  }
  return decoded
}

export function peekCachedLocalEmbedding(text: string): ParsedEmbedding | null {
  const hit = queryEmbeddingCache.get(`${LOCAL_MODEL_KEY}::${text.trim()}`)
  if (hit?.modelKey === FALLBACK_MODEL_KEY && localAvailability !== 'unavailable') return null
  return hit ?? null
}

export function peekCachedOnnxEmbedding(text: string): ParsedEmbedding | null {
  return queryEmbeddingCache.get(`${ONNX_MODEL_KEY}::${text.trim()}`) ?? null
}

export async function embedOnnxBatchAsync(
  texts: string[],
  modelDir: string,
  { cache = true, idleMs }: { cache?: boolean; idleMs?: number } = {},
): Promise<ParsedEmbedding[] | null> {
  if (!texts.length) return []
  if (!isOnnxSemanticReady(modelDir)) return null
  const out: (ParsedEmbedding | null)[] = new Array(texts.length).fill(null)
  const uncachedIndices: number[] = []
  const uncachedTexts: string[] = []
  for (let i = 0; i < texts.length; i++) {
    const trimmed = texts[i]!.trim()
    const hit = peekCachedOnnxEmbedding(trimmed)
    if (hit) out[i] = hit
    else {
      uncachedIndices.push(i)
      uncachedTexts.push(trimmed)
    }
  }
  if (uncachedTexts.length > 0) {
    const raw = await invokeOnnxAsync(modelDir, { texts: uncachedTexts }, { idleMs })
    if (!raw || raw.vectors.length !== uncachedTexts.length) return null
    for (let k = 0; k < uncachedTexts.length; k++) {
      const dense = base64ToFloat32(raw.vectors[k]!, raw.dim)
      const parsed: ParsedEmbedding = {
        kind: 'onnx_dense',
        dim: raw.dim,
        dense,
        tokens: [],
        modelKey: ONNX_MODEL_KEY,
      }
      if (cache) setCachedEmbedding(`${ONNX_MODEL_KEY}::${uncachedTexts[k]!}`, parsed)
      out[uncachedIndices[k]!] = parsed
    }
  }
  return out as ParsedEmbedding[]
}

export async function embedOnnxTextAsync(
  text: string,
  modelDir: string,
  options?: { cache?: boolean; idleMs?: number },
): Promise<ParsedEmbedding | null> {
  const batch = await embedOnnxBatchAsync([text], modelDir, options)
  return batch?.[0] ?? null
}

export async function embedLocalBatchAsync(texts: string[], { cache = true } = {}): Promise<ParsedEmbedding[]> {
  if (!texts.length) return []
  const out: (ParsedEmbedding | null)[] = new Array(texts.length).fill(null)
  const uncachedIndices: number[] = []
  const uncachedTexts: string[] = []

  for (let i = 0; i < texts.length; i++) {
    const trimmed = texts[i]!.trim()
    const hit = peekCachedLocalEmbedding(trimmed)
    if (hit) {
      out[i] = hit
    } else {
      uncachedIndices.push(i)
      uncachedTexts.push(trimmed)
    }
  }

  if (uncachedTexts.length > 0) {
    const native = await invokeNativeAsync({ texts: uncachedTexts })
    const decoded = decodeNativeBatchItems(native, uncachedTexts, cache)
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
    const hit = peekCachedLocalEmbedding(trimmed)
    if (hit) {
      out[i] = hit
    } else {
      uncachedIndices.push(i)
      uncachedTexts.push(trimmed)
    }
  }

  if (uncachedTexts.length > 0) {
    const native = invokeOneShotSync({ texts: uncachedTexts })
    const decoded = decodeNativeBatchItems(native, uncachedTexts, true)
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
  const kindByte =
    emb.kind === 'colbert_local' ? 1 : emb.kind === 'cloud_dense' ? 2 : emb.kind === 'onnx_dense' ? 4 : 3
  const dim = emb.dim
  const tokenCount = emb.kind === 'colbert_local' ? emb.tokens.length : 0
  const tokenBufs = tokenCount > 0 ? emb.tokens.map((t) => Buffer.from(t.token, 'utf8')) : []
  const tokenBytesTotal = tokenBufs.reduce((sum, b) => sum + 2 + b.byteLength, 0)
  const totalBytes =
    8 + dim * 4 + (tokenCount > 0 ? tokenCount * 4 + tokenCount + tokenCount * dim * 4 + tokenBytesTotal : 0)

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

// Scans can validate a stored vector without allocating every dense and token vector.
function embeddingLayout(
  blob: Buffer | Uint8Array | null | undefined,
  modelKey: string | null,
) {
  if (!(blob instanceof Uint8Array) || blob.byteLength < 12) return null
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength)
  if (buf[0] !== 0x41 || buf[1] !== 0x45 || buf[2] !== 1) return null
  const kindByte = buf[3]
  const dim = buf.readUInt16LE(4)
  const tokenCount = buf.readUInt16LE(6)
  if (dim < 8 || dim > 8192 || !kindByte || kindByte > 4 || (kindByte !== 1 && tokenCount)) return null
  const expectedKind =
    modelKey === LOCAL_MODEL_KEY ? 1 : modelKey === FALLBACK_MODEL_KEY ? 3 : modelKey === ONNX_MODEL_KEY ? 4 : 2
  if (modelKey !== null && kindByte !== expectedKind) return null
  let end = 8 + dim * 4 + tokenCount * (5 + dim * 4)
  for (let i = 0; i < tokenCount; i++) {
    if (end + 2 > buf.byteLength) return null
    end += 2 + buf.readUInt16LE(end)
  }
  return end === buf.byteLength ? { buf, kindByte, dim, tokenCount } : null
}

export function validStoredEmbedding(blob: Buffer | null, modelKey: string) {
  return embeddingLayout(blob, modelKey) !== null
}

export function deserializeEmbedding(
  blob: Buffer | Uint8Array | null | undefined,
  modelKey: string | null,
): ParsedEmbedding | null {
  const layout = embeddingLayout(blob, modelKey)
  if (!layout) return null
  const { buf, kindByte, dim, tokenCount } = layout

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
      const len = buf.readUInt16LE(offset)
      offset += 2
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
    kindByte === 1 ? 'colbert_local' : kindByte === 2 ? 'cloud_dense' : kindByte === 4 ? 'onnx_dense' : 'ngram_fallback'
  const resolvedKey =
    modelKey ??
    (kind === 'colbert_local'
      ? LOCAL_MODEL_KEY
      : kind === 'onnx_dense'
        ? ONNX_MODEL_KEY
        : kind === 'ngram_fallback'
          ? FALLBACK_MODEL_KEY
          : 'cloud:unknown')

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
  if (queryEmb.kind !== docEmb.kind || queryEmb.modelKey !== docEmb.modelKey || queryEmb.dim !== docEmb.dim)
    return 0
  if (queryEmb.kind === 'cloud_dense') {
    const raw = dotFloat32(queryEmb.dense, docEmb.dense)
    return raw <= 0.2 ? 0 : Math.min(1, (raw - 0.2) / 0.8)
  }
  if (queryEmb.kind === 'onnx_dense') {
    const raw = dotFloat32(queryEmb.dense, docEmb.dense)
    return raw <= 0.22 ? 0 : Math.min(1, (raw - 0.22) / 0.78)
  }

  if (queryEmb.kind === 'colbert_local') {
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

  if (queryEmb.dense.length > 0) {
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
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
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
  if (aEmb && bEmb && aEmb.dim === bEmb.dim && aEmb.kind === bEmb.kind && aEmb.modelKey === bEmb.modelKey && aEmb.dense.length > 0) {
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
  memoryKind?: 'durable' | 'ephemeral'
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
  const word = /[a-z0-9]+(?:[._/-][a-z0-9]+)*/gi
  const identifiers = new Set((query.match(word) ?? [])
    .filter(token => /[._/-]|[a-z][A-Z]|^[A-Z]{3,}$|[a-zA-Z]\d|\d[a-zA-Z]|^\d{3,}$/.test(token))
    .map(token => token.toLowerCase()))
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
    const docCombinedLower = (c.triggers.length ? `${c.text} ${c.triggers.join(' ')}` : c.text).toLowerCase()
    // Exact identifiers can be outside the FTS token budget or joined to adjacent CJK text.
    const exact = identifiers.size && docCombinedLower.match(word)?.some(token => identifiers.has(token))
    lexicalScore = Math.max(lexicalScore, exact ? 0.85 : Math.min(0.85, (c.ftsBoost ?? 0) / 12))

    let vectorScore = c.embedding ? scoreVectorSimilarity(queryEmb, c.embedding, tokenDf, nDocs) : 0
    const missedNumbers = queryNumbers.length > 0 && queryNumbers.every((num) => !docCombinedLower.includes(num))
    const missedLatinLex = queryLatinTokens.length > 0 && queryLatinTokens.every((tok) => !docCombinedLower.includes(tok))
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

    const kind = c.memoryKind ?? (c.tier === 'core' ? 'durable' : 'ephemeral')
    const ageDays = Math.max(0, now - c.validFrom) / DAY_MS
    const recencyDecay = kind === 'durable' ? 1.0 : computeRecencyDecay(c.validFrom, now, c.tier)
    const clampedImp = Math.min(10, Math.max(1, Math.round(c.importance || 5)))
    const importanceFactor = kind === 'durable' ? 0.85 + 0.03 * clampedImp : clampedImp / 5
    const recencyBoost =
      kind === 'durable' && hybridRelevance > 0
        ? (c.tier === 'core' ? 0.01 * Math.pow(2, -ageDays / 180) : 0.04 * Math.pow(2, -ageDays / 90))
        : 0
    const finalScore =
      hybridRelevance > 0 ? hybridRelevance * recencyDecay * importanceFactor + recencyBoost : 0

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
  const positiveFloor = minRel > 0 ? minRel : 0.065
  const positive = scored.filter((c) => c.hybridRelevance >= positiveFloor && c.finalScore > 0)
  const zeroFill = minRel === 0
    ? scored.filter(c => !(c.hybridRelevance >= positiveFloor && c.finalScore > 0))
    : []
  // Without full semantic coverage even the strongest lexical match may be below the floor.
  const rankedFill = zeroFill.some(c => c.finalScore > 0 && (!c.embedding || c.embedding.kind === 'ngram_fallback'))
  if (!rankedFill)
    zeroFill.sort((a, b) => (a.inputOrder ?? 0) - (b.inputOrder ?? 0))

  const totalEligible = positive.length + zeroFill.length
  if (totalEligible === 0) {
    return { selected: [], omitted: scored.length > 0 && minRel === 0 }
  }

  const chosen: (typeof scored)[number][] = []
  let usedChars = 0
  let skippedForBudget = false

  if (positive.length > 0) {
    const topScore = Math.max(...positive.map((c) => c.finalScore), 1e-9)
    // The selected set only grows. Each candidate needs one comparison with the latest addition.
    const pool = positive.map(candidate => ({ candidate, maxDupSim: 0 }))
    while (pool.length > 0 && chosen.length < maxItems) {
      const latest = chosen.at(-1)
      let bestIdx = -1
      let bestMmr = -Infinity

      for (let i = 0; i < pool.length; i++) {
        const entry = pool[i]!
        const cand = entry.candidate
        const needed = cand.renderedLength + (chosen.length > 0 ? 1 : 0)
        if (usedChars + needed > options.budgetChars) {
          skippedForBudget = true
          continue
        }
        const normRel = cand.finalScore / topScore
        if (latest) {
          const sim = scorePairwiseSimilarity(cand.features, cand.embedding, latest.features, latest.embedding)
          entry.maxDupSim = Math.max(entry.maxDupSim, sim)
        }
        const mmr = latest ? lambda * normRel - (1 - lambda) * entry.maxDupSim : normRel
        if (mmr > bestMmr) {
          bestMmr = mmr
          bestIdx = i
        }
      }

      if (bestIdx < 0) break
      const picked = pool.splice(bestIdx, 1)[0]!.candidate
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
        // With no match, keep a contiguous recent history instead of preferring older short notes.
        if (!rankedFill) break
        continue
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
