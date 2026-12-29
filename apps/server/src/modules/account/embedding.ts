import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import {
  EmbeddingConfig,
  EmbeddingInfo,
  RetrievalCorpusScopes,
  normalizeModelBase,
  type CorpusCoverageInfo,
  type RetrievalRuntimeStatus,
} from '@aide/contracts'
import type { FetchLike } from './model.js'
import { redactSecrets } from '../../inference-guard.js'
import { collectForbiddenSecrets } from './secrets.js'

export type RetrievalScopeName = 'memory' | 'history' | 'library'

const DEFAULT_OUTBOUND_SCOPES: RetrievalCorpusScopes = {
  memory: true,
  history: false,
  library: false,
}

const StoredEmbeddingSecret = z.object({
  reuseMainProvider: z.boolean().default(false),
  embeddingBase: z.string().optional(),
  embeddingModel: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9._:@/-]{1,128}$/),
  embeddingKey: z
    .string()
    .trim()
    .regex(/^[!-~]{1,1024}$/)
    .optional(),
  outboundScopes: RetrievalCorpusScopes.optional(),
})

type MainConnection = () => { base: string; model: string; key: string } | null

export type EmbeddingRuntimeInspector = () => {
  localAvailable: boolean
  runtimeStatus: RetrievalRuntimeStatus
  activeModel: string | null
  coverage?: {
    memory: CorpusCoverageInfo
    history: CorpusCoverageInfo
    library: CorpusCoverageInfo
  }
}

export function embeddingAccess(
  home: string,
  mainConnection: MainConnection,
  customFetch: FetchLike = fetch,
  checkLocalAvailable: () => boolean = () => process.platform === 'darwin',
) {
  const defaultBase =
    normalizeModelBase(process.env.AIDE_MODEL_BASE ?? 'https://api.openai.com/v1') ??
    'https://api.openai.com/v1'
  const file = join(home, 'embedding.secret')
  let runtimeInspector: EmbeddingRuntimeInspector | null = null

  function setRuntimeInspector(inspector: EmbeddingRuntimeInspector | null) {
    runtimeInspector = inspector
  }

  function readSaved() {
    if (!existsSync(file)) return null
    try {
      const parsed = StoredEmbeddingSecret.safeParse(JSON.parse(readFileSync(file, 'utf8')))
      return parsed.success ? parsed.data : null
    } catch {
      return null
    }
  }

  function outboundScopes(): RetrievalCorpusScopes {
    const saved = readSaved()
    return saved?.outboundScopes ?? { ...DEFAULT_OUTBOUND_SCOPES }
  }

  function connection(): { base: string; model: string; key: string } | null {
    const saved = readSaved()
    if (!saved) return null
    if (saved.reuseMainProvider) {
      const main = mainConnection()
      if (!main) return null
      return { base: main.base, model: saved.embeddingModel, key: main.key }
    }
    const base = saved.embeddingBase ? normalizeModelBase(saved.embeddingBase) : null
    if (!base || !saved.embeddingKey) return null
    return { base, model: saved.embeddingModel, key: saved.embeddingKey }
  }

  function allowsCorpus(corpus: RetrievalScopeName, options?: { incognito?: boolean }): boolean {
    if (options?.incognito) return false
    if (!connection()) return false
    return outboundScopes()[corpus] === true
  }

  function info(): EmbeddingInfo {
    const saved = readSaved()
    const conn = connection()
    const main = mainConnection()
    const baseDisplay = saved?.reuseMainProvider
      ? (main?.base ?? defaultBase)
      : (saved?.embeddingBase ? (normalizeModelBase(saved.embeddingBase) ?? defaultBase) : (main?.base ?? defaultBase))
    const inspected = runtimeInspector?.()
    const localAvailable = inspected ? inspected.localAvailable : checkLocalAvailable()
    const runtimeStatus: RetrievalRuntimeStatus = inspected
      ? inspected.runtimeStatus
      : conn
        ? 'cloud_ready'
        : localAvailable
          ? 'local_ready'
          : 'lexical_only'
    const activeModel = inspected
      ? inspected.activeModel
      : conn
        ? `cloud:${conn.model}`
        : localAvailable
          ? 'local:nl300'
          : null
    return EmbeddingInfo.parse({
      mode: conn ? 'cloud' : 'local',
      configured: Boolean(conn),
      reuseMainProvider: Boolean(saved?.reuseMainProvider),
      embeddingBase: baseDisplay,
      embeddingModel: saved?.embeddingModel ?? null,
      localAvailable,
      outboundScopes: outboundScopes(),
      runtimeStatus,
      activeModel,
      ...(inspected?.coverage ? { coverage: inspected.coverage } : {}),
    })
  }

  function resolveCandidate(config: EmbeddingConfig) {
    const saved = readSaved()
    const scopes = config.outboundScopes ?? saved?.outboundScopes ?? { ...DEFAULT_OUTBOUND_SCOPES }
    if (config.reuseMainProvider) {
      const main = mainConnection()
      if (!main) return 400 as const
      return {
        reuseMainProvider: true,
        targetBase: main.base,
        key: main.key,
        model: config.embeddingModel,
        outboundScopes: scopes,
      }
    }
    const rawBase = config.embeddingBase ?? saved?.embeddingBase ?? defaultBase
    const targetBase = normalizeModelBase(rawBase)
    if (!targetBase) return 422 as const
    const savedBase = saved?.embeddingBase ? normalizeModelBase(saved.embeddingBase) : null
    const key =
      config.embeddingKey ||
      (!saved?.reuseMainProvider && savedBase === targetBase ? (saved?.embeddingKey ?? '') : '')
    if (!key) return 400 as const
    return {
      reuseMainProvider: false,
      targetBase,
      key,
      model: config.embeddingModel,
      outboundScopes: scopes,
    }
  }

  async function requestEmbeddings(
    target: { base: string; model: string; key: string },
    texts: string[],
    signal: AbortSignal,
  ): Promise<{ status: number; vectors: Float32Array[] | null }> {
    try {
      const res = await customFetch(`${target.base}/embeddings`, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: {
          Authorization: `Bearer ${target.key}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          model: target.model,
          input: texts,
        }),
      })
      if (!res.ok) {
        await res.body?.cancel()
        if (res.status === 401 || res.status === 403) return { status: 403, vectors: null }
        return { status: 502, vectors: null }
      }
      const payload = (await res.json()) as {
        data?: { index?: number; embedding?: unknown }[]
      }
      if (!Array.isArray(payload?.data) || payload.data.length !== texts.length) {
        return { status: 502, vectors: null }
      }
      // Enforce strict 0..N-1 index bijection to prevent silent misalignment across chunks or memories.
      const seen = new Set<number>()
      const slots: (Float32Array | null)[] = new Array(texts.length).fill(null)
      let expectedDim = 0
      const items = payload.data
      for (let pos = 0; pos < items.length; pos++) {
        const entry = items[pos]!
        const idx = typeof entry.index === 'number' ? entry.index : pos
        if (!Number.isInteger(idx) || idx < 0 || idx >= texts.length || seen.has(idx)) {
          return { status: 502, vectors: null }
        }
        seen.add(idx)
        if (!Array.isArray(entry.embedding) || entry.embedding.length < 8 || entry.embedding.length > 8192) {
          return { status: 502, vectors: null }
        }
        if (expectedDim === 0) expectedDim = entry.embedding.length
        else if (entry.embedding.length !== expectedDim) return { status: 502, vectors: null }
        const vec = new Float32Array(expectedDim)
        let normSq = 0
        for (let i = 0; i < expectedDim; i++) {
          const v = Number(entry.embedding[i])
          if (!Number.isFinite(v)) return { status: 502, vectors: null }
          vec[i] = v
          normSq += v * v
        }
        if (normSq <= 1e-12) return { status: 502, vectors: null }
        const inv = 1 / Math.sqrt(normSq)
        for (let i = 0; i < expectedDim; i++) vec[i] = vec[i]! * inv
        slots[idx] = vec
      }
      if (seen.size !== texts.length || slots.some((v) => !v)) {
        return { status: 502, vectors: null }
      }
      return { status: 200, vectors: slots as Float32Array[] }
    } catch {
      return { status: signal.aborted ? 504 : 502, vectors: null }
    }
  }

  async function verify(config: EmbeddingConfig, valid: () => boolean) {
    const resolved = resolveCandidate(config)
    if (typeof resolved === 'number') return resolved
    const signal = AbortSignal.timeout(Number(process.env.AIDE_MODEL_TIMEOUT ?? 15000))
    const checked = await requestEmbeddings(
      { base: resolved.targetBase, model: resolved.model, key: resolved.key },
      ['ping'],
      signal,
    )
    if (checked.status !== 200 || !checked.vectors) return checked.status as 403 | 502 | 504
    if (!valid()) return 401 as const
    const tmp = `${file}.${randomUUID()}`
    const toStore = resolved.reuseMainProvider
      ? {
          reuseMainProvider: true,
          embeddingModel: resolved.model,
          outboundScopes: resolved.outboundScopes,
        }
      : {
          reuseMainProvider: false,
          embeddingBase: resolved.targetBase,
          embeddingModel: resolved.model,
          embeddingKey: resolved.key,
          outboundScopes: resolved.outboundScopes,
        }
    writeFileSync(tmp, JSON.stringify(toStore), { mode: 0o600, flag: 'wx', flush: true })
    renameSync(tmp, file)
    return 204 as const
  }

  function clear() {
    rmSync(file, { force: true })
  }

  async function embed(
    texts: string[],
    signal?: AbortSignal,
    options?: { corpus?: RetrievalScopeName; incognito?: boolean },
  ): Promise<{ modelKey: string; vectors: Float32Array[] } | null> {
    if (!texts.length) return null
    if (options?.incognito) return null
    if (options?.corpus && !allowsCorpus(options.corpus)) return null
    const conn = connection()
    if (!conn) return null
    const secrets = collectForbiddenSecrets(home, conn.key)
    const safe = texts.map((text) => redactSecrets(text, secrets))
    if (texts.length === 1 && safe[0] !== texts[0]) return null
    const timeoutSignal = AbortSignal.timeout(8000)
    const activeSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    const res = await requestEmbeddings(conn, safe, activeSignal)
    if (res.status !== 200 || !res.vectors) return null
    return {
      modelKey: `cloud:${conn.base}|${conn.model}`,
      vectors: res.vectors,
    }
  }

  return {
    connection,
    outboundScopes,
    allowsCorpus,
    setRuntimeInspector,
    info,
    verify,
    clear,
    embed,
  }
}

export type EmbeddingAccess = ReturnType<typeof embeddingAccess>
