import { z } from 'zod'

export const ServiceStatus = z.object({ status: z.literal('online') })

const counter = z.int().nonnegative()
export const ProgressSnapshot = z.object({
  version: counter,
  chat: counter,
  delegations: counter,
  artifacts: counter,
  memories: counter,
  notifications: counter,
  channels: counter,
  browser: counter,
})
export type ProgressSnapshot = z.infer<typeof ProgressSnapshot>
export type ProgressDomain = Exclude<keyof ProgressSnapshot, 'version'>

export const Credentials = z.strictObject({ password: z.string().min(12).max(256) })
export const Profile = z.strictObject({
  name: z.string().trim().min(1).max(40),
  avatar: z.enum(['🌿', '🌰', '🌙', '🪐', '🐈']),
  nickname: z.string().trim().max(40),
  // 用户本人写的长期回答要求，只由用户在设置中编辑；省略时保留原值
  instructions: z.string().trim().max(3000).optional(),
})
export const Session = z.object({
  initialized: z.boolean(),
  profile: Profile.nullable(),
})

export function normalizeModelBase(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 512) return null
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (url.username || url.password || url.hash || url.search) return null
  const host = url.hostname.toLowerCase()
  const bareHost = host.replace(/^\[|\]$/g, '')
  if (
    !bareHost ||
    bareHost === '::' ||
    bareHost === 'metadata.google.internal' ||
    /^0(?:\.\d{1,3}){3}$/.test(bareHost) ||
    /^169\.254(?:\.\d{1,3}){2}$/.test(bareHost) ||
    /^::ffff:(?:a9fe:[0-9a-f]{1,4}|0+:0*)$/i.test(bareHost) ||
    /^fe[89ab][0-9a-f]:/i.test(bareHost)
  )
    return null
  const loopback =
    host === '127.0.0.1' || host === 'localhost' || host === '[::1]'
  if (url.protocol === 'http:' && !loopback) return null
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  let normalized = url.toString().replace(/\/+$/, '')
  for (const suffix of ['/chat/completions', '/embeddings', '/rerank', '/audio/transcriptions']) {
    if (normalized.endsWith(suffix)) {
      normalized = normalized.slice(0, -suffix.length).replace(/\/+$/, '')
      break
    }
  }
  return normalized
}

export const RetrievalCorpusScopes = z.strictObject({
  memory: z.boolean().default(true),
  history: z.boolean().default(false),
  library: z.boolean().default(false),
})
export type RetrievalCorpusScopes = z.infer<typeof RetrievalCorpusScopes>

export const RetrievalRuntimeStatus = z.enum([
  'lexical_only',
  'local_loading',
  'local_ready',
  'cloud_ready',
  'degraded',
])
export type RetrievalRuntimeStatus = z.infer<typeof RetrievalRuntimeStatus>

export const CorpusCoverageInfo = z.object({
  totalSources: z.number().int().nonnegative(),
  partialSources: z.number().int().nonnegative(),
  totalChunks: z.number().int().nonnegative(),
  vectorizedChunks: z.number().int().nonnegative(),
})
export type CorpusCoverageInfo = z.infer<typeof CorpusCoverageInfo>

export const EmbeddingConfig = z.strictObject({
  reuseMainProvider: z.boolean().default(false),
  embeddingBase: z.string().trim().max(512).optional(),
  embeddingModel: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9._:@/-]{1,128}$/),
  embeddingKey: z
    .string()
    .trim()
    .max(1024)
    .refine((v) => v === '' || /^[!-~]{1,1024}$/.test(v))
    .optional(),
  outboundScopes: RetrievalCorpusScopes.optional(),
})
export type EmbeddingConfig = z.infer<typeof EmbeddingConfig>

export const EmbeddingInfo = z.object({
  mode: z.enum(['local', 'cloud']),
  configured: z.boolean(),
  reuseMainProvider: z.boolean(),
  embeddingBase: z.string(),
  embeddingModel: z.string().nullable(),
  localAvailable: z.boolean(),
  outboundScopes: RetrievalCorpusScopes.default({ memory: true, history: false, library: false }),
  runtimeStatus: RetrievalRuntimeStatus.default('lexical_only'),
  activeModel: z.string().nullable().default(null),
  coverage: z
    .object({
      memory: CorpusCoverageInfo,
      history: CorpusCoverageInfo,
      library: CorpusCoverageInfo,
    })
    .optional(),
})
export type EmbeddingInfo = z.infer<typeof EmbeddingInfo>

export const RerankConfig = z.strictObject({
  reuseMainProvider: z.boolean().default(false),
  rerankBase: z.string().trim().max(512).optional(),
  rerankModel: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9._:@/-]{1,128}$/),
  rerankKey: z
    .string()
    .trim()
    .max(1024)
    .refine((v) => v === '' || /^[!-~]{1,1024}$/.test(v))
    .optional(),
  outboundScopes: RetrievalCorpusScopes.optional(),
  timeoutMs: z.number().int().min(500).max(10000).optional(),
})
export type RerankConfig = z.infer<typeof RerankConfig>

export const RerankInfo = z.object({
  mode: z.enum(['off', 'cloud']),
  configured: z.boolean(),
  reuseMainProvider: z.boolean(),
  rerankBase: z.string(),
  rerankModel: z.string().nullable(),
  outboundScopes: RetrievalCorpusScopes.default({ memory: true, history: false, library: false }),
  timeoutMs: z.number().int().min(500).max(10000).default(2500),
})
export type RerankInfo = z.infer<typeof RerankInfo>

export const SttConfig = z.strictObject({
  reuseMainProvider: z.boolean().default(false),
  sttBase: z.string().trim().max(512).optional(),
  sttModel: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9._:@/-]{1,128}$/)
    .default('whisper-1'),
  sttKey: z
    .string()
    .trim()
    .max(1024)
    .refine((v) => v === '' || /^[!-~]{1,1024}$/.test(v))
    .optional(),
})
export type SttConfig = z.infer<typeof SttConfig>

export const SttInfo = z.object({
  mode: z.enum(['off', 'cloud']),
  configured: z.boolean(),
  reuseMainProvider: z.boolean(),
  sttBase: z.string(),
  sttModel: z.string().nullable(),
  localAvailable: z.boolean(),
})
export type SttInfo = z.infer<typeof SttInfo>

export const ModelConfig = z.strictObject({
  base: z.string().trim().min(1).max(512).optional(),
  model: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9._:@/-]{1,128}$/),
  key: z
    .string()
    .trim()
    .max(1024)
    .refine((v) => v === '' || /^[!-~]{1,1024}$/.test(v))
    .optional(),
  callMaxUsd: z.number().positive().max(100).nullable().optional(),
})
export const ModelListRequest = ModelConfig.pick({
  base: true,
  key: true,
}).required({ base: true })
export const ModelList = z.object({ models: z.array(ModelConfig.shape.model) })

// 模型调用失败的类别与给用户看的说明
export const ModelFailure = z.object({
  kind: z.enum(['auth', 'model', 'rate', 'server', 'network', 'timeout', 'config', 'other']),
  message: z.string(),
})
export type ModelFailure = z.infer<typeof ModelFailure>

export const ModelInfo = z.object({
  base: z.string(),
  model: z.string().nullable(),
  callMaxUsd: z.number().positive().max(100).nullable().optional(),
  // 最近一次模型调用失败的原因；之后成功调用或重新保存配置后为 null
  failure: ModelFailure.nullable().default(null),
})

export const SearchConfig = z.strictObject({
  key: z.string().trim().regex(/^[!-~]{8,256}$/),
})
export const SearchInfo = z.object({
  provider: z.enum(['tavily', 'keyless']),
  mode: z.enum(['tavily', 'keyless']).default('keyless'),
  configured: z.boolean(),
  keylessReady: z.boolean().default(true),
  last: z.object({ at: z.number(), ok: z.boolean(), message: z.string().nullable() }).nullable(),
})
export type SearchInfo = z.infer<typeof SearchInfo>
