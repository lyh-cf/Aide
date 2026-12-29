import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import { RerankConfig, RerankInfo, RetrievalCorpusScopes, normalizeModelBase } from '@aide/contracts'
import type { FetchLike } from './model.js'
import type { RetrievalScopeName } from './embedding.js'
import { redactSecrets } from '../../inference-guard.js'
import { collectForbiddenSecrets } from './secrets.js'

const DEFAULT_OUTBOUND_SCOPES: RetrievalCorpusScopes = {
  memory: true,
  history: false,
  library: false,
}

const DEFAULT_TIMEOUT_MS = 2500
const DEFAULT_ABSTAIN_THRESHOLD = 0.15

const StoredRerankSecret = z.object({
  reuseMainProvider: z.boolean().default(false),
  rerankBase: z.string().optional(),
  rerankModel: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9._:@/-]{1,128}$/),
  rerankKey: z
    .string()
    .trim()
    .regex(/^[!-~]{1,1024}$/)
    .optional(),
  outboundScopes: RetrievalCorpusScopes.optional(),
  timeoutMs: z.number().int().min(500).max(10000).optional(),
})

type MainConnection = () => { base: string; model: string; key: string } | null

export type RerankOutcome =
  | { ok: true; scores: number[]; model: string; threshold: number }
  | { ok: false; fallback: true }

export function rerankAccess(
  home: string,
  mainConnection: MainConnection,
  customFetch: FetchLike = fetch,
) {
  const defaultBase =
    normalizeModelBase(process.env.AIDE_MODEL_BASE ?? 'https://api.openai.com/v1') ??
    'https://api.openai.com/v1'
  const file = join(home, 'rerank.secret')

  function readSaved() {
    if (!existsSync(file)) return null
    try {
      const parsed = StoredRerankSecret.safeParse(JSON.parse(readFileSync(file, 'utf8')))
      return parsed.success ? parsed.data : null
    } catch {
      return null
    }
  }

  function outboundScopes(): RetrievalCorpusScopes {
    return readSaved()?.outboundScopes ?? { ...DEFAULT_OUTBOUND_SCOPES }
  }

  function connection(): { base: string; model: string; key: string; timeoutMs: number } | null {
    const saved = readSaved()
    if (!saved) return null
    const timeoutMs = saved.timeoutMs ?? DEFAULT_TIMEOUT_MS
    if (saved.reuseMainProvider) {
      const main = mainConnection()
      if (!main) return null
      return { base: main.base, model: saved.rerankModel, key: main.key, timeoutMs }
    }
    const base = saved.rerankBase ? normalizeModelBase(saved.rerankBase) : null
    if (!base || !saved.rerankKey) return null
    return { base, model: saved.rerankModel, key: saved.rerankKey, timeoutMs }
  }

  function allowsCorpus(corpus: RetrievalScopeName, options?: { incognito?: boolean }): boolean {
    if (options?.incognito) return false
    if (!connection()) return false
    return outboundScopes()[corpus] === true
  }

  function info(): RerankInfo {
    const saved = readSaved()
    const conn = connection()
    const main = mainConnection()
    const baseDisplay = saved?.reuseMainProvider
      ? (main?.base ?? defaultBase)
      : (saved?.rerankBase ? (normalizeModelBase(saved.rerankBase) ?? defaultBase) : (main?.base ?? defaultBase))
    return RerankInfo.parse({
      mode: conn ? 'cloud' : 'off',
      configured: Boolean(conn),
      reuseMainProvider: Boolean(saved?.reuseMainProvider),
      rerankBase: baseDisplay,
      rerankModel: saved?.rerankModel ?? null,
      outboundScopes: outboundScopes(),
      timeoutMs: saved?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    })
  }

  function resolveCandidate(config: RerankConfig) {
    const saved = readSaved()
    const scopes = config.outboundScopes ?? saved?.outboundScopes ?? { ...DEFAULT_OUTBOUND_SCOPES }
    const timeoutMs = config.timeoutMs ?? saved?.timeoutMs ?? DEFAULT_TIMEOUT_MS
    if (config.reuseMainProvider) {
      const main = mainConnection()
      if (!main) return 400 as const
      return {
        reuseMainProvider: true,
        targetBase: main.base,
        key: main.key,
        model: config.rerankModel,
        outboundScopes: scopes,
        timeoutMs,
      }
    }
    const rawBase = config.rerankBase ?? saved?.rerankBase ?? defaultBase
    const targetBase = normalizeModelBase(rawBase)
    if (!targetBase) return 422 as const
    const savedBase = saved?.rerankBase ? normalizeModelBase(saved.rerankBase) : null
    const key =
      config.rerankKey ||
      (!saved?.reuseMainProvider && savedBase === targetBase ? (saved?.rerankKey ?? '') : '')
    if (!key) return 400 as const
    return {
      reuseMainProvider: false,
      targetBase,
      key,
      model: config.rerankModel,
      outboundScopes: scopes,
      timeoutMs,
    }
  }

  async function requestRerank(
    target: { base: string; model: string; key: string },
    query: string,
    documents: string[],
    signal: AbortSignal,
  ): Promise<{ status: number; scores: number[] | null }> {
    try {
      const res = await customFetch(`${target.base}/rerank`, {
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
          query,
          documents,
          top_n: documents.length,
          return_documents: false,
        }),
      })
      if (!res.ok) {
        await res.body?.cancel()
        if (res.status === 401 || res.status === 403) return { status: 403, scores: null }
        return { status: 502, scores: null }
      }
      const payload = (await res.json()) as {
        results?: { index?: number; relevance_score?: unknown; score?: unknown }[]
        data?: { index?: number; relevance_score?: unknown; score?: unknown }[]
      }
      const entries = Array.isArray(payload?.results) ? payload.results : payload?.data
      if (!Array.isArray(entries) || entries.length !== documents.length) {
        return { status: 502, scores: null }
      }
      const seen = new Set<number>()
      const rawScores = new Array<number>(documents.length)
      let needsSigmoid = false
      for (const item of entries) {
        const idx = item.index
        if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= documents.length || seen.has(idx)) {
          return { status: 502, scores: null }
        }
        const val = Number(item.relevance_score ?? item.score)
        if (!Number.isFinite(val)) return { status: 502, scores: null }
        if (val < 0 || val > 1) needsSigmoid = true
        seen.add(idx)
        rawScores[idx] = val
      }
      if (seen.size !== documents.length) return { status: 502, scores: null }
      const scores = needsSigmoid ? rawScores.map((s) => 1 / (1 + Math.exp(-s))) : rawScores
      return { status: 200, scores }
    } catch {
      return { status: signal.aborted ? 504 : 502, scores: null }
    }
  }

  async function verify(config: RerankConfig, valid: () => boolean) {
    const resolved = resolveCandidate(config)
    if (typeof resolved === 'number') return resolved
    const signal = AbortSignal.timeout(Number(process.env.AIDE_MODEL_TIMEOUT ?? 15000))
    const checked = await requestRerank(
      { base: resolved.targetBase, model: resolved.model, key: resolved.key },
      'ping',
      ['ping', 'pong'],
      signal,
    )
    if (checked.status !== 200 || !checked.scores) return checked.status as 403 | 502 | 504
    if (!valid()) return 401 as const
    const tmp = `${file}.${randomUUID()}`
    const toStore = resolved.reuseMainProvider
      ? {
          reuseMainProvider: true,
          rerankModel: resolved.model,
          outboundScopes: resolved.outboundScopes,
          timeoutMs: resolved.timeoutMs,
        }
      : {
          reuseMainProvider: false,
          rerankBase: resolved.targetBase,
          rerankModel: resolved.model,
          rerankKey: resolved.key,
          outboundScopes: resolved.outboundScopes,
          timeoutMs: resolved.timeoutMs,
        }
    writeFileSync(tmp, JSON.stringify(toStore), { mode: 0o600, flag: 'wx', flush: true })
    renameSync(tmp, file)
    return 204 as const
  }

  function clear() {
    rmSync(file, { force: true })
  }

  async function rerank(
    corpus: RetrievalScopeName,
    query: string,
    documents: string[],
    options?: { incognito?: boolean; signal?: AbortSignal },
  ): Promise<RerankOutcome> {
    if (!documents.length || options?.incognito || !allowsCorpus(corpus)) {
      return { ok: false, fallback: true }
    }
    const conn = connection()
    if (!conn) return { ok: false, fallback: true }
    const secrets = collectForbiddenSecrets(home, conn.key)
    const safeQuery = redactSecrets(query, secrets)
    // Fail-closed if the query itself carries a forbidden secret.
    if (safeQuery !== query) return { ok: false, fallback: true }
    const safeDocs = documents.map((doc) => redactSecrets(doc, secrets))
    const timeoutSignal = AbortSignal.timeout(conn.timeoutMs)
    const activeSignal = options?.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal
    const res = await requestRerank(conn, safeQuery, safeDocs, activeSignal)
    if (res.status !== 200 || !res.scores) return { ok: false, fallback: true }
    return {
      ok: true,
      scores: res.scores,
      model: conn.model,
      threshold: DEFAULT_ABSTAIN_THRESHOLD,
    }
  }

  return {
    connection,
    outboundScopes,
    allowsCorpus,
    info,
    verify,
    clear,
    rerank,
  }
}

export type RerankAccess = ReturnType<typeof rerankAccess>
