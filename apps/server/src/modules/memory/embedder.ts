import { keywordFeatures } from '../../keywords.js'
import { wordSegmentTokens } from '../retrieval/index.js'
import {
  base64ToFloat32,
  dotFloat32,
  FALLBACK_MODEL_KEY,
  LOCAL_MODEL_KEY,
} from './embedding-codec.js'
export {
  deserializeEmbedding,
  dotFloat32,
  FALLBACK_MODEL_KEY,
  LOCAL_MODEL_KEY,
  serializeEmbedding,
  validStoredEmbedding,
} from './embedding-codec.js'
import {
  invokeNativeAsync,
  invokeOneShotSync,
  invokeOnnxAsync,
  isOnnxSemanticReady,
  localAvailability,
  ONNX_MODEL_KEY,
  queryEmbeddingCache,
  resolveLocalOnnxManifest,
  setCachedEmbedding,
  type ParsedEmbedding,
  type ParsedTokenVector,
  type RawNativeResponse,
} from './native-embed-client.js'
export {
  activeOnnxModelKey,
  BGE_ZH_MANIFEST,
  cacheCloudQueryEmbedding,
  clearQueryEmbeddingCache,
  DEFAULT_ONNX_MODEL_KEY,
  getCachedCloudQueryEmbedding,
  getLocalEmbedderPid,
  getOnnxEmbedderPid,
  getOnnxManifestByModelKey,
  hasLocalOnnxWeights,
  invokeNativeAsyncForTest,
  isKnownOnnxModelKey,
  isLocalSemanticAvailable,
  isOnnxDownloading,
  isOnnxSemanticReady,
  MINILM_MANIFEST,
  ONNX_MODEL_KEY,
  resolveLocalOnnxManifest,
  setOnnxBackgroundPausePredicate,
  shutdownLocalEmbedder,
  shutdownOnnxEmbedder,
  triggerOnnxModelDownload,
  warmLocalSemanticAsync,
  type OnnxEncoderManifest,
  type ParsedEmbedding,
  type ParsedTokenVector,
} from './native-embed-client.js'

const FALLBACK_DIM = 256
const HALF_LIFE_DAYS = 30
const DAY_MS = 86_400_000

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

export function peekCachedOnnxEmbedding(
  text: string,
  role: 'query' | 'document' = 'query',
  modelKey: string = ONNX_MODEL_KEY,
): ParsedEmbedding | null {
  return queryEmbeddingCache.get(`${modelKey}::${role}::${text.trim()}`) ?? null
}

export async function embedOnnxBatchAsync(
  texts: string[],
  modelDir: string,
  {
    cache = true,
    idleMs,
    role = 'document',
    priority = 'foreground',
    signal,
  }: {
    cache?: boolean
    idleMs?: number
    role?: 'query' | 'document'
    priority?: 'foreground' | 'background'
    signal?: AbortSignal
  } = {},
): Promise<ParsedEmbedding[] | null> {
  if (!texts.length) return []
  if (!isOnnxSemanticReady(modelDir)) return null
  const manifest = resolveLocalOnnxManifest(modelDir)
  const out: (ParsedEmbedding | null)[] = new Array(texts.length).fill(null)
  const uncachedIndices: number[] = []
  const uncachedTexts: string[] = []
  for (let i = 0; i < texts.length; i++) {
    const trimmed = texts[i]!.trim()
    const hit = peekCachedOnnxEmbedding(trimmed, role, manifest.modelKey)
    if (hit) out[i] = hit
    else {
      uncachedIndices.push(i)
      uncachedTexts.push(trimmed)
    }
  }
  if (uncachedTexts.length > 0) {
    const maxLen = uncachedTexts.reduce((m, t) => Math.max(m, t.length), 0)
    const microBatch = maxLen >= 180 ? manifest.maxChunkBatch : manifest.maxShortBatch
    for (let offset = 0; offset < uncachedTexts.length; offset += microBatch) {
      if (signal?.aborted) return null
      const slice = uncachedTexts.slice(offset, offset + microBatch)
      const raw = await invokeOnnxAsync(
        modelDir,
        { texts: slice, role },
        { idleMs, priority, signal, manifest },
      )
      if (!raw || raw.vectors.length !== slice.length || raw.dim !== manifest.dim) return null
      for (let k = 0; k < slice.length; k++) {
        const dense = base64ToFloat32(raw.vectors[k]!, raw.dim)
        const parsed: ParsedEmbedding = { kind: 'onnx_dense', dim: raw.dim, dense, tokens: [], modelKey: manifest.modelKey }
        if (cache) setCachedEmbedding(`${manifest.modelKey}::${role}::${slice[k]!}`, parsed)
        out[uncachedIndices[offset + k]!] = parsed
      }
    }
  }
  return out as ParsedEmbedding[]
}

export async function embedOnnxTextAsync(
  text: string,
  modelDir: string,
  options?: { cache?: boolean; idleMs?: number; role?: 'query' | 'document'; priority?: 'foreground' | 'background'; signal?: AbortSignal },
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

export function scoreVectorSimilarity(
  queryEmb: ParsedEmbedding,
  docEmb: ParsedEmbedding,
  tokenDocFreq?: ReadonlyMap<string, number>,
  corpusSize = 1,
): number {
  if (queryEmb.kind === 'ngram_fallback' || docEmb.kind === 'ngram_fallback') return 0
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
  if (
    aEmb && bEmb && aEmb.kind !== 'ngram_fallback' &&
    aEmb.dim === bEmb.dim && aEmb.kind === bEmb.kind && aEmb.modelKey === bEmb.modelKey && aEmb.dense.length > 0
  ) {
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
  const queryLatinTokens = (queryEmb.tokens ?? []).filter((t) => t.lang === 1).map((t) => t.token)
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

  const queryWords = wordSegmentTokens(query).filter((w) => w.length >= 2)

  type PreScored = {
    c: HybridCandidateInput<T>
    idx: number
    feats: Set<string>
    rawLexical: number
    lexicalScore: number
    vectorScore: number
    rawVecDot: number
    triggerScore: number
    exactHit: boolean
    ftsBoost: number
    docCombinedLower: string
  }

  const pre: PreScored[] = candidates.map((c, idx) => {
    const feats = docFeatures[idx]!
    let lexSum = 0
    for (const f of qFeatures) {
      if (feats.has(f)) {
        lexSum += (Math.log((nDocs + 1) / ((bigramDf.get(f) ?? 0) + 1)) + 1) * featureSpec(f)
      }
    }
    let rawLexical = maxLexWeight > 0 ? lexSum / maxLexWeight : 0
    if (qNorm.length >= 2) {
      const dNorm = normalizeSemanticText(c.text)
      if (dNorm.includes(qNorm) || (dNorm.length >= 4 && qNorm.includes(dNorm))) {
        rawLexical = Math.min(1, rawLexical + 0.35)
      }
    }
    const docCombinedLower = (c.triggers.length ? `${c.text} ${c.triggers.join(' ')}` : c.text).toLowerCase()
    // Exact identifiers can be outside the FTS token budget or joined to adjacent CJK text.
    const exactHit = Boolean(identifiers.size && docCombinedLower.match(word)?.some(token => identifiers.has(token)))
    let lexicalScore = Math.max(rawLexical, exactHit ? 0.85 : Math.min(0.85, (c.ftsBoost ?? 0) / 12))

    const rawVecDot =
      c.embedding &&
      queryEmb.kind !== 'ngram_fallback' &&
      c.embedding.kind !== 'ngram_fallback' &&
      c.embedding.kind === queryEmb.kind &&
      c.embedding.modelKey === queryEmb.modelKey &&
      c.embedding.dim === queryEmb.dim &&
      c.embedding.dense.length > 0
        ? dotFloat32(queryEmb.dense, c.embedding.dense)
        : 0
    let vectorScore = c.embedding ? scoreVectorSimilarity(queryEmb, c.embedding, tokenDf, nDocs) : 0
    const missedNumbers = queryNumbers.length > 0 && queryNumbers.every((num) => !docCombinedLower.includes(num))
    const missedLatinLex = queryLatinTokens.length > 0 && queryLatinTokens.every((tok) => !docCombinedLower.includes(tok))
    if (missedNumbers) vectorScore *= 0.55
    if (missedNumbers || missedLatinLex) {
      rawLexical *= 0.55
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
    return { c, idx, feats, rawLexical, lexicalScore, vectorScore, rawVecDot, triggerScore, exactHit, ftsBoost: c.ftsBoost ?? 0, docCombinedLower }
  })

  // Model-agnostic 2-channel gated RRF ranks for dense encoders (invariant to cosine offset/scale across BGE/MiniLM/Cloud).
  const isDenseModel = queryEmb.kind === 'onnx_dense' || queryEmb.kind === 'cloud_dense'
  const vecRankMap = new Map<string, number>()
  const lexRankMap = new Map<string, number>()
  if (isDenseModel && nDocs >= 4) {
    const withVec = pre
      .filter((p) => p.vectorScore > 0 || p.rawVecDot > 0.18)
      .sort((a, b) => b.vectorScore - a.vectorScore || b.rawVecDot - a.rawVecDot)
    for (let i = 0; i < Math.min(100, withVec.length); i++) vecRankMap.set(withVec[i]!.c.id, i + 1)
    const minWordHits = Math.min(2, Math.max(1, queryWords.length))
    const withLex = pre
      .filter((p) => {
        if (p.rawLexical <= 0 && p.ftsBoost <= 0 && !p.exactHit) return false
        if (p.exactHit || p.rawLexical >= 0.45) return true
        let hits = 0
        for (const w of queryWords) if (p.docCombinedLower.includes(w)) hits++
        return hits >= minWordHits
      })
      .sort((a, b) => (b.ftsBoost || b.rawLexical * 12) - (a.ftsBoost || a.rawLexical * 12))
    for (let i = 0; i < Math.min(100, withLex.length); i++) lexRankMap.set(withLex[i]!.c.id, i + 1)
  }

  const RRF_K = 20
  const RRF_MAX = 1 / (RRF_K + 1) + 0.45 / (RRF_K + 1)
  const useDenseRrf = isDenseModel && nDocs >= 4 && vecRankMap.size > 0

  const scored = pre.map((p) => {
    const { c, idx, feats, rawLexical, lexicalScore, vectorScore, triggerScore, exactHit } = p
    const linearHybrid = 0.74 * vectorScore + 0.26 * lexicalScore
    let baseHybrid = linearHybrid
    if (useDenseRrf && (vectorScore > 0 || rawLexical > 0 || exactHit || lexRankMap.has(c.id))) {
      const vr = vecRankMap.get(c.id)
      const lr = lexRankMap.get(c.id)
      const rrfRaw =
        (vr ? 1.0 / (RRF_K + vr) : 0) +
        (lr ? 0.45 / (RRF_K + lr) : 0) +
        (exactHit ? 0.85 / (RRF_K + 1) : 0)
      const rrfNorm = Math.min(1.0, rrfRaw / RRF_MAX)
      baseHybrid = rrfNorm * Math.min(1.0, 0.45 + 0.55 * Math.max(vectorScore, rawLexical, exactHit ? 1 : 0))
    }

    // Separate relevance admission from business scope boost: pinnedBoost never admits 0-relevance candidates.
    const lexBonus = useDenseRrf ? (exactHit || rawLexical >= 0.55 ? 0.1 : 0) : (lexicalScore >= 0.55 ? 0.1 : 0)
    const hybridRelevance = Math.min(
      1.0,
      Math.max(baseHybrid, 0.85 * triggerScore + 0.15 * baseHybrid) + lexBonus,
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
    const scopeRankBoost = hybridRelevance > 0 ? (c.pinnedBoost ?? 0) : 0
    const finalScore =
      hybridRelevance > 0 ? hybridRelevance * recencyDecay * importanceFactor + recencyBoost + scopeRankBoost : 0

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
