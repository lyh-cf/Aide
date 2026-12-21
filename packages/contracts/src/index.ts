import { z } from 'zod'

export const ServiceStatus = z.object({ status: z.literal('online') })

export const Credentials = z.object({ password: z.string().min(12).max(256) })
export const Profile = z.object({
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
  if (normalized.endsWith('/chat/completions')) {
    normalized = normalized
      .slice(0, -'/chat/completions'.length)
      .replace(/\/+$/, '')
  } else if (normalized.endsWith('/embeddings')) {
    normalized = normalized
      .slice(0, -'/embeddings'.length)
      .replace(/\/+$/, '')
  }
  return normalized
}

export function normalizeChannelApiBase(raw: string): string | null {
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
  return url.toString().replace(/\/+$/, '')
}

export const EmbeddingConfig = z.object({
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
})
export type EmbeddingConfig = z.infer<typeof EmbeddingConfig>

export const EmbeddingInfo = z.object({
  mode: z.enum(['local', 'cloud']),
  configured: z.boolean(),
  reuseMainProvider: z.boolean(),
  embeddingBase: z.string(),
  embeddingModel: z.string().nullable(),
  localAvailable: z.boolean(),
})
export type EmbeddingInfo = z.infer<typeof EmbeddingInfo>

export const ModelConfig = z.object({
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

export const HistoryReference = z.object({
  kind: z.enum(['message', 'delegation', 'material', 'report']),
  id: z.string().min(1).max(200),
  version: z.string().min(1).max(200).nullable().optional(),
})
export const HistoryEvidence = z.object({
  id: z.string(),
  kind: z.enum([
    'message',
    'delegation',
    'material',
    'report',
    'memory',
    'decision',
  ]),
  objectId: z.string(),
  version: z.string().nullable(),
  delegation: z.string().nullable(),
  label: z.string(),
  snippet: z.string(),
  at: z.number().int(),
  available: z.boolean(),
  decision: z.enum(['accepted', 'rejected']).nullable(),
})
export const HistoryChoice = z.object({
  reference: HistoryReference,
  label: z.string(),
  detail: z.string(),
})
export const HistoryResult = z.object({
  status: z.enum(['resolved', 'related', 'ambiguous', 'unavailable', 'insufficient']),
  answer: z.string(),
  gap: z.string().nullable(),
  temporal: z.enum(['then', 'now', 'compare']),
  evidence: z.array(HistoryEvidence),
  choices: z.array(HistoryChoice),
})
export const MAX_ATTACHMENT_BYTES = 256 * 1024 * 1024

export const AttachmentType = z.enum([
  'image/jpeg',
  'image/png',
  'image/webp',
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'audio/mpeg',
  'audio/wav',
  'audio/mp4',
  'audio/webm',
  'audio/ogg',
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/csv',
  'text/tab-separated-values',
  'application/json',
  'application/x-ndjson',
  'text/plain',
  'text/markdown',
  'application/xml',
  'text/xml',
  'application/yaml',
  'text/yaml',
  'application/zip',
  'text/x-python',
  'text/javascript',
  'application/javascript',
  'text/typescript',
  'application/sql',
  'text/x-sql',
  'text/html',
])
export type AttachmentMime = z.infer<typeof AttachmentType>

const EXTENSION_MIMES: Record<string, AttachmentMime> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  qt: 'video/quicktime',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
  jsonl: 'application/x-ndjson',
  ndjson: 'application/x-ndjson',
  txt: 'text/plain',
  log: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  xml: 'application/xml',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  zip: 'application/zip',
  py: 'text/x-python',
  js: 'text/javascript',
  mjs: 'text/javascript',
  cjs: 'text/javascript',
  ts: 'text/typescript',
  tsx: 'text/typescript',
  mts: 'text/typescript',
  sql: 'application/sql',
  html: 'text/html',
  htm: 'text/html',
}

const MIME_ALIASES: Record<string, AttachmentMime> = {
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/x-m4a': 'audio/mp4',
  'audio/aac': 'audio/mp4',
  'application/x-zip-compressed': 'application/zip',
  'application/x-yaml': 'application/yaml',
  'text/x-yaml': 'application/yaml',
  'text/x-script.python': 'text/x-python',
  'application/x-python-code': 'text/x-python',
  'application/typescript': 'text/typescript',
  'text/sql': 'application/sql',
  'text/x-markdown': 'text/markdown',
  'application/ndjson': 'application/x-ndjson',
}

export function inferAttachmentType(name: string, rawMime?: string | null): AttachmentMime | null {
  const extMatch = /\.([a-zA-Z0-9]{1,12})$/.exec(name.trim())
  const ext = extMatch ? extMatch[1]!.toLowerCase() : ''
  const byExt = ext ? EXTENSION_MIMES[ext] ?? null : null
  const baseMime = (rawMime ?? '').split(';')[0]!.trim().toLowerCase()
  if (!baseMime || baseMime === 'application/octet-stream') return byExt
  if (baseMime === 'text/plain' && byExt && byExt !== 'text/plain') return byExt
  if (baseMime === 'video/mp2t' && ext === 'ts') return 'text/typescript'
  if (baseMime === 'application/vnd.ms-excel' && ext === 'csv') return 'text/csv'
  const aliased = MIME_ALIASES[baseMime] ?? baseMime
  const parsed = AttachmentType.safeParse(aliased)
  if (parsed.success) return parsed.data
  return null
}

export function safeSandboxFileName(name: string, used?: Set<string>): string {
  const cleaned = name
    .replace(/[/\\\x00-\x1f\x7f]+/g, '_')
    .replace(/^\.+/, '')
    .replace(/[^a-zA-Z0-9\u4e00-\u9fff._-]+/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 120) || 'input'
  if (!used) return cleaned
  if (!used.has(cleaned)) {
    used.add(cleaned)
    return cleaned
  }
  const dot = cleaned.lastIndexOf('.')
  const stem = dot > 0 ? cleaned.slice(0, dot) : cleaned
  const suffix = dot > 0 ? cleaned.slice(dot) : ''
  for (let n = 2; ; n++) {
    const candidate = `${stem.slice(0, 108)}_${n}${suffix}`
    if (!used.has(candidate)) {
      used.add(candidate)
      return candidate
    }
  }
}

export const MediaRef = z.object({
  id: z.uuid(),
  name: z.string().min(1).max(255).regex(/^[^/\\\x00-\x1f\x7f]+$/),
  mime: AttachmentType,
  size: z.number().int().positive().max(MAX_ATTACHMENT_BYTES),
  sha256: z.string().length(64).optional(),
})
export type MediaRef = z.infer<typeof MediaRef>

export const SandboxStatus = z.object({
  available: z.boolean(),
  runtime: z.enum(['orbstack', 'docker', 'unavailable']),
  version: z.string().nullable(),
  image: z.string(),
  imageReady: z.boolean(),
  activeContainers: z.number().int().nonnegative(),
  proxyRunning: z.boolean(),
  message: z.string(),
})
export type SandboxStatus = z.infer<typeof SandboxStatus>

export const ArtifactKind = z.enum(['markdown', 'image', 'data', 'file'])
export type ArtifactKind = z.infer<typeof ArtifactKind>

export const ArtifactRef = z.object({
  id: z.uuid(),
  version: z.number().int().positive(),
  kind: ArtifactKind,
  title: z.string().min(1).max(200),
  mimeType: z.string().min(1).max(160),
  size: z.number().int().nonnegative(),
  summary: z.string().max(1000).default(''),
  attachmentId: z.uuid().nullable().default(null),
})
export type ArtifactRef = z.infer<typeof ArtifactRef>

export const ArtifactVersion = z.object({
  id: z.uuid(),
  artifactId: z.uuid(),
  version: z.number().int().positive(),
  mimeType: z.string().min(1).max(160),
  content: z.string().nullable(),
  attachmentId: z.uuid().nullable(),
  size: z.number().int().nonnegative(),
  digest: z.string().length(64),
  summary: z.string().max(1000),
  turnId: z.string().nullable(),
  delegationId: z.string().nullable(),
  createdAt: z.number().int(),
})
export type ArtifactVersion = z.infer<typeof ArtifactVersion>

export const ArtifactVersionMeta = ArtifactVersion.omit({ content: true })
export type ArtifactVersionMeta = z.infer<typeof ArtifactVersionMeta>

export const ArtifactFollowupItem = z.object({
  id: z.uuid(),
  artifactId: z.uuid(),
  version: z.number().int().positive(),
  selection: z.string(),
  question: z.string(),
  answer: z.string(),
  createdAt: z.number().int(),
})
export type ArtifactFollowupItem = z.infer<typeof ArtifactFollowupItem>

export const ArtifactSummary = z.object({
  id: z.uuid(),
  kind: ArtifactKind,
  title: z.string().min(1).max(200),
  currentVersion: z.number().int().positive(),
  mimeType: z.string().min(1).max(160),
  size: z.number().int().nonnegative(),
  summary: z.string().max(1000),
  attachmentId: z.uuid().nullable(),
  turnId: z.string().nullable(),
  delegationId: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  versions: z.array(ArtifactVersionMeta).min(1),
})
export type ArtifactSummary = z.infer<typeof ArtifactSummary>

export const Artifacts = z.array(ArtifactSummary)

export const Artifact = z.object({
  id: z.uuid(),
  kind: ArtifactKind,
  title: z.string().min(1).max(200),
  currentVersion: z.number().int().positive(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  turnId: z.string().nullable(),
  delegationId: z.string().nullable(),
  versions: z.array(ArtifactVersion).min(1),
  followups: z.array(ArtifactFollowupItem).default([]),
})
export type Artifact = z.infer<typeof Artifact>

export const ArtifactAskInput = z.object({
  version: z.number().int().positive().optional(),
  selection: z.string().trim().max(8000).optional(),
  question: z.string().trim().min(1).max(8000),
})
export type ArtifactAskInput = z.infer<typeof ArtifactAskInput>

export const ArtifactReviseInput = z.object({
  version: z.number().int().positive().optional(),
  selection: z.string().trim().max(8000).optional(),
  instruction: z.string().trim().min(1).max(8000),
})
export type ArtifactReviseInput = z.infer<typeof ArtifactReviseInput>

export const ArtifactReviseResult = z.object({
  artifact: Artifact,
  version: ArtifactVersion,
})
export type ArtifactReviseResult = z.infer<typeof ArtifactReviseResult>

export const ChatImage = z.object({
  id: z.uuid(),
  mode: z.enum(['text', 'vision']).default('vision'),
  model: ModelConfig.shape.model.optional(),
  base: z.string().min(1).max(2048).optional(),
})
export const ImageText = z.object({ text: z.string().min(1).max(12000), truncated: z.boolean() })
export const MAIN_TOPIC_ID = 1
export const ChatTopic = z.object({
  id: z.number().int().positive(),
  kind: z.enum(['main', 'thread']),
  title: z.string(),
  created: z.number().int(),
  updated: z.number().int(),
  turns: z.number().int().nonnegative(),
})
export const ChatTopics = z.array(ChatTopic)
export const CreateTopicInput = z.object({
  title: z.string().trim().max(80).optional(),
})
export const RenameTopicInput = z.object({
  title: z.string().trim().min(1).max(80),
})
export const Ask = z.object({
  id: z.uuid(),
  topic: z.number().int().positive().optional(),
  image: ChatImage.optional(),
  files: z.array(MediaRef).max(16).optional(),
  question: z.string().trim().min(1).max(16000),
  memoryDisabled: z.boolean().optional(),
})
export const EditTurn = z.object({
  question: Ask.shape.question,
})
export const FeedbackRating = z.enum(['useful', 'not_useful'])
export const DeliveryFeedback = z.object({
  rating: FeedbackRating,
  note: z.string().trim().max(200),
})
// 评价一次后台交付；rating 为 null 时清除评价
export const RateDelivery = z.object({
  rating: FeedbackRating.nullable(),
  note: z.string().trim().max(200).default(''),
})
export const ToolActivity = z.object({
  tool: z.string(),
  label: z.string(),
  status: z.enum(['running', 'done', 'error']),
})
export const TurnSourceChannel = z.enum(['web', 'feishu', 'telegram'])
export type TurnSourceChannel = z.infer<typeof TurnSourceChannel>

export const Turn = Ask.extend({
  kind: z.enum(['chat', 'proposal', 'clarify', 'task']),
  sourceChannel: TurnSourceChannel.default('web'),
  files: z
    .preprocess(
      (value) => (typeof value === 'string' ? JSON.parse(value) : (value ?? [])),
      MediaRef.array(),
    )
    .default([]),
  artifacts: z
    .preprocess(
      (value) => (typeof value === 'string' ? JSON.parse(value) : (value ?? [])),
      ArtifactRef.array(),
    )
    .default([]),
  activity: z
    .preprocess(
      (value) => (typeof value === 'string' ? JSON.parse(value) : (value ?? [])),
      ToolActivity.array(),
    )
    .default([]),
  topic: z.number().int(),
  answer: z.string(),
  state: z.enum(['writing', 'done', 'interrupted']),
  memoryDisabled: z.coerce.boolean().default(false),
  created: z.coerce.number().int().default(0),
  history: HistoryResult.nullable().default(null),
  stopped: z.coerce.boolean().default(false),
  // 回答因模型服务出错而中断时，给用户看的原因与类别
  failure: z
    .preprocess(
      (value) => (typeof value === 'string' ? JSON.parse(value) : (value ?? null)),
      ModelFailure.nullable(),
    )
    .default(null),
  // 模型建议记住、等待用户确认的长期事实
  suggestions: z
    .preprocess(
      (value) => (typeof value === 'string' ? JSON.parse(value) : (value ?? [])),
      z
        .object({
          text: z.string(),
          quote: z.string(),
          state: z.enum(['pending', 'saved', 'dismissed']),
          memory: z.uuid().nullable(),
        })
        .array(),
    )
    .default([]),
  // 模型标注这一轮回答依据了的个人记忆 id，界面按当前记忆状态展示
  memories: z
    .preprocess(
      (value) => (typeof value === 'string' ? JSON.parse(value) : (value ?? [])),
      z.uuid().array(),
    )
    .default([]),
  // 还会再执行的委托的成功交付才有：用户对这次交付的评价，下一次执行会参考
  delivery: z.object({ feedback: DeliveryFeedback.nullable() }).nullable().default(null),
})
export const Timeline = z.array(Turn)
export const timelinePageSize = 60
export const TimelineQuery = z.object({
  topic: z.coerce.number().int().positive().optional(),
  start: z.coerce.number().int().nonnegative().optional(),
  limit: z.coerce.number().int().min(1).max(timelinePageSize).optional(),
  around: z.uuid().optional(),
}).refine((input) => input.start === undefined ? input.limit === undefined : input.around === undefined)
export const TimelinePage = z.object({
  topic: z.number().int().positive().default(MAIN_TOPIC_ID),
  total: z.number().int().nonnegative(),
  entries: z.array(z.object({ index: z.number().int().nonnegative(), topicStart: z.boolean(), turn: Turn })),
})
export const TimelineSearch = z.object({
  term: z.string().trim().min(1).max(16000),
  skip: z.number().int().nonnegative().default(0),
})
export const TimelineMatches = z.object({
  total: z.number().int().nonnegative(),
  items: z.array(z.object({ id: z.uuid(), topic: z.number().int().positive().default(MAIN_TOPIC_ID), created: z.number().int(), question: z.string(), answer: z.string() })),
})
export const MemoryTurnTimes = z.array(z.object({ id: z.uuid(), created: z.number().int() }))
export const SuggestionAction = z.object({
  action: z.enum(['save', 'dismiss']),
  // 用户在记住前改过的内容；不填则按建议原文记住
  text: z.string().trim().min(1).max(2000).optional(),
})

function validTimeZone(value: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(0)
    return true
  } catch {
    return false
  }
}

export const SchedulePlan = z
  .object({
    purpose: z
      .enum(['research', 'observe', 'agent'])
      .default('research'),
    kind: z.enum(['once', 'at', 'calendar', 'fixed_interval', 'after_completion']),
    timezone: z.string().trim().min(1).max(80).default('Asia/Shanghai'),
    at: z.number().int().positive().nullable().optional(),
    everyMs: z.number().int().positive().nullable().optional(),
    timeOfDay: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
      .nullable()
      .optional(),
    weekdays: z.array(z.number().int().min(0).max(6)).max(7).nullable().optional(),
    expiresAt: z.number().int().positive().nullable().optional(),
    firstBehavior: z.enum(['baseline', 'notify']).default('baseline'),
    // 用户要求立即开始，而不是指定了执行时刻
    immediate: z.boolean().optional(),
  })
  .superRefine((value, context) => {
    if (!validTimeZone(value.timezone))
      context.addIssue({
        code: 'custom',
        path: ['timezone'],
        message: '时区必须是有效的 IANA 时区',
      })
    if (value.kind === 'at' && !value.at)
      context.addIssue({ code: 'custom', path: ['at'], message: '指定时间计划需要时间' })
    if (value.kind === 'calendar' && !value.timeOfDay)
      context.addIssue({ code: 'custom', path: ['timeOfDay'], message: '日历计划需要时间' })
    if (
      (value.kind === 'fixed_interval' || value.kind === 'after_completion') &&
      !value.everyMs
    )
      context.addIssue({ code: 'custom', path: ['everyMs'], message: '持续检查需要间隔' })
  })
export const ScheduleState = SchedulePlan.extend({
  status: z.enum([
    'awaiting_access',
    'active',
    'paused',
    'cancelled',
    'future_stopped',
    'expired',
  ]),
  nextRun: z.number().int().nullable(),
  lastRun: z.number().int().nullable(),
  missed: z.number().int(),
})
export const ConfigureSchedule = z.object({ plan: SchedulePlan })

const weekdayNames = ['日', '一', '二', '三', '四', '五', '六']

/** 某个时刻在给定时区里的“12月26日 23:59”。 */
export function shortDateTime(ms: number, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('zh-CN', { timeZone, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(ms)
      .map((part) => [part.type, part.value]),
  )
  return `${parts.month}月${parts.day}日 ${parts.hour}:${parts.minute}`
}

/** 执行计划的中文描述，例如“每天 08:00”“每周一、三 09:30”“每隔 6 小时”；有结束时间时接“，到 12月26日 23:59 为止”。 */
export function describeCadence(plan: {
  kind: 'once' | 'at' | 'calendar' | 'fixed_interval' | 'after_completion'
  at?: number | null
  timeOfDay?: string | null
  weekdays?: number[] | null
  everyMs?: number | null
  expiresAt?: number | null
  timezone?: string
}) {
  const rhythm = cadence(plan)
  return plan.expiresAt && plan.kind !== 'at' && plan.kind !== 'once'
    ? `${rhythm}，到 ${shortDateTime(plan.expiresAt, plan.timezone ?? 'Asia/Shanghai')} 为止`
    : rhythm
}

function cadence(plan: Parameters<typeof describeCadence>[0]) {
  if (plan.kind === 'calendar') {
    const days = plan.weekdays?.length
      ? '每周' + [...plan.weekdays].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map((d) => weekdayNames[d]).join('、')
      : '每天'
    return `${days} ${plan.timeOfDay}`
  }
  if (plan.kind === 'fixed_interval' || plan.kind === 'after_completion') {
    const minutes = Math.round((plan.everyMs ?? 0) / 60000)
    const span =
      minutes % 1440 === 0 ? `${minutes / 1440} 天` : minutes % 60 === 0 ? `${minutes / 60} 小时` : `${minutes} 分钟`
    return (plan.kind === 'after_completion' ? '每次完成后隔 ' : '每隔 ') + span
  }
  return '执行一次'
}

export const SearchConfig = z.object({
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

export const BrowserSiteStatus = z.enum([
  'logged_in',
  'needs_login',
  'verification_required',
])
export type BrowserSiteStatus = z.infer<typeof BrowserSiteStatus>

export const BrowserSite = z.object({
  siteKey: z.string().min(1).max(120),
  label: z.string().min(1).max(120),
  domain: z.string().min(1).max(255),
  url: z.string().url().max(2000),
  preset: z.coerce.boolean().default(false),
  status: BrowserSiteStatus,
  pendingReminder: z.coerce.boolean().default(false),
  pendingReason: z.string().nullable().default(null),
  cookieCount: z.number().int().nonnegative().default(0),
  lastCheckedAt: z.number().int().nullable().default(null),
  updatedAt: z.number().int(),
})
export type BrowserSite = z.infer<typeof BrowserSite>
export const BrowserSites = z.array(BrowserSite)

export const BrowserOverview = z.object({
  sites: BrowserSites,
  activeTasks: z.number().int().nonnegative(),
  queuedTasks: z.number().int().nonnegative(),
  browserAwake: z.boolean(),
  handoffActive: z.boolean(),
  handoffSiteKey: z.string().nullable(),
})
export type BrowserOverview = z.infer<typeof BrowserOverview>

export const BrowserAddSiteInput = z.object({
  domainOrUrl: z.string().trim().min(1).max(2000),
  label: z.string().trim().max(120).optional(),
})
export type BrowserAddSiteInput = z.infer<typeof BrowserAddSiteInput>

export const BrowserHandoffInput = z
  .object({
    siteKey: z.string().trim().min(1).max(120).optional(),
    url: z.string().trim().url().max(2000).optional(),
    label: z.string().trim().max(120).optional(),
  })
  .refine((value) => Boolean(value.siteKey || value.url), '必须提供 siteKey 或 url')
export type BrowserHandoffInput = z.infer<typeof BrowserHandoffInput>

export const BrowserHandoffResult = z.object({
  site: BrowserSite,
  handoffActive: z.boolean(),
  mode: z.enum(['headed', 'mock']),
  message: z.string(),
})
export type BrowserHandoffResult = z.infer<typeof BrowserHandoffResult>

export const BrowserVerifySiteInput = z.object({
  siteKey: z.string().trim().min(1).max(120),
  checkLive: z.boolean().optional(),
})
export type BrowserVerifySiteInput = z.infer<typeof BrowserVerifySiteInput>

export function normalizeObservationUrl(
  kind: 'jobs' | 'releases',
  raw: string,
): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (kind === 'releases') {
    const shorthand = /^([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+?)(?:\.git)?$/.exec(
      trimmed,
    )
    if (shorthand) {
      return `https://api.github.com/repos/${shorthand[1]}/${shorthand[2]}/releases`
    }
    try {
      const parsed = new URL(trimmed)
      if (parsed.hostname.toLowerCase() === 'github.com') {
        const parts = parsed.pathname
          .split('/')
          .filter(Boolean)
        if (parts.length >= 2) {
          const owner = parts[0]!
          const repo = parts[1]!.replace(/\.git$/, '')
          return `https://api.github.com/repos/${owner}/${repo}/releases`
        }
      }
    } catch {}
    return trimmed
  }
  const slug = /^[a-zA-Z0-9_-]{2,80}$/.exec(trimmed)
  if (slug) {
    return `https://boards-api.greenhouse.io/v1/boards/${slug[0].toLowerCase()}/jobs?content=true`
  }
  try {
    const parsed = new URL(trimmed)
    const host = parsed.hostname.toLowerCase()
    const parts = parsed.pathname.split('/').filter(Boolean)
    if (
      (host === 'boards.greenhouse.io' ||
        host === 'job-boards.greenhouse.io') &&
      parts[0]
    ) {
      const board = parts[0] === 'embed' ? parts[2] : parts[0]
      if (board && /^[a-zA-Z0-9_-]{2,80}$/.test(board)) {
        return `https://boards-api.greenhouse.io/v1/boards/${board.toLowerCase()}/jobs?content=true`
      }
    }
    if (host === 'jobs.lever.co' && parts[0]) {
      return `https://api.lever.co/v0/postings/${parts[0].toLowerCase()}?mode=json`
    }
  } catch {}
  return trimmed
}

export const ObservationCoverage = z.enum(['complete', 'partial', 'failed', 'unknown'])
export const ObservationItem = z.object({
  id: z.string().min(1).max(200),
  title: z.string().trim().min(1).max(1000),
  company: z.string().trim().max(300).nullable().optional(),
  city: z.string().trim().max(300).nullable().optional(),
  url: z.string().max(2000).nullable().optional(),
  summary: z.string().max(12000).nullable().optional(),
  updatedAt: z.number().int().nullable().optional(),
})
export const ObservationSourceInput = z.object({
  delegation: z.uuid(),
  kind: z.enum(['jobs', 'releases']),
  url: z.string().trim().min(1).max(2000),
  label: z.string().trim().min(1).max(200),
  firstBehavior: z.enum(['baseline', 'notify']).default('baseline'),
  notifyPolicy: z.enum(['generic', 'manual']).default('generic'),
})
export const ObservationSourceState = z.object({
  id: z.uuid(),
  kind: z.enum(['jobs', 'releases']),
  url: z.string(),
  label: z.string(),
  firstBehavior: z.enum(['baseline', 'notify']),
  coverage: ObservationCoverage,
  coverageNote: z.string().nullable(),
  lastChecked: z.number().int().nullable(),
  lastSuccess: z.number().int().nullable(),
  lastError: z.string().nullable(),
  consecutiveFailures: z.number().int(),
  nextAttempt: z.number().int().nullable(),
  objects: z.number().int(),
  pending: z.number().int(),
  lastUnchanged: z.number().int().nullable(),
  unverifiedSince: z.number().int().nullable(),
})
export const ObservationChange = z.object({
  id: z.uuid(),
  source: z.uuid(),
  objectId: z.string(),
  kind: z.enum(['new', 'updated', 'missing', 'removed', 'reappeared']),
  fields: z.array(z.string()),
  title: z.string(),
  url: z.string().nullable(),
  city: z.string().nullable(),
  company: z.string().nullable(),
  created: z.number().int(),
  analysisState: z.enum(['pending', 'analyzed', 'notified', 'discarded']),
  analysis: z.unknown().nullable(),
})
export const ObservationOverview = z.object({
  delegation: z.uuid(),
  sources: z.array(ObservationSourceState),
  changes: z.array(ObservationChange),
})
export const NotificationPreferences = z.object({
  timezone: z.string().trim().min(1).max(80),
  dndStart: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  dndEnd: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  digestMinutes: z.number().int().nonnegative().max(1440),
})
export const InboxNotification = z.object({
  id: z.uuid(),
  delegation: z.uuid(),
  kind: z.string(),
  title: z.string(),
  body: z.string(),
  changeId: z.uuid().nullable(),
  action: z.string().nullable().default(null),
  created: z.number().int(),
  read: z.coerce.boolean().default(false),
})
export const NotificationOverview = z.object({
  preferences: NotificationPreferences,
  items: z.array(InboxNotification),
  pending: z.number().int(),
  unread: z.number().int().default(0),
  // 最早一条待送达通知按免打扰或合并设置送达的时间
  nextAt: z.number().int().nullable().default(null),
})
// 标为已读：带编号时只标这几条，不带时标全部
export const MarkNotificationsRead = z.object({ ids: z.array(z.uuid()).min(1).max(100).optional() })
const clause = z.string().trim().min(1).max(16000)
export const Terms = z.object({
  goal: clause,
  source: z.string().trim().max(512),
  budget: z.number().int().nonnegative().max(1000000),
  deliverable: clause,
  acceptance: clause,
  stop: clause,
})
// 后台委托在「委托与产物」里能改的部分
export const TaskTermsInput = z.object({ goal: clause, deliverable: clause, acceptance: clause })
export const AgreementVersion = z.object({
  revision: z.number().int(),
  terms: Terms,
  created: z.number().int(),
})
export const DelegationCheckOutcome = z.enum([
  'delivered',
  'no_change',
  'failed',
  'cap_paused',
])
export type DelegationCheckOutcome = z.infer<typeof DelegationCheckOutcome>

export const Delegation = z.object({
  id: z.uuid(),
  origin: z.uuid(),
  revision: z.number().int(),
  state: z.enum(['Active', 'Paused', 'Completed', 'Cancelled']),
  terms: Terms,
  control: z.enum(['pause', 'resume', 'cancel', 'stop_future']).nullable(),
  runState: z.string().nullable(),
  futureStopped: z.boolean(),
  schedule: ScheduleState,
  revisions: z.array(AgreementVersion),
  usage: z
    .object({
      runs: z.number().int(),
      calls: z.number().int(),
      inputTokens: z.number().int(),
      outputTokens: z.number().int(),
      cacheTokens: z.number().int(),
    })
    .nullable()
    .default(null),
  latestTurn: z.string().nullable().default(null),
  lastCheckAt: z.number().int().nullable().default(null),
  lastCheckOutcome: DelegationCheckOutcome.nullable().default(null),
  silentChecksCount: z.number().int().nonnegative().default(0),
  latestArtifact: ArtifactRef.nullable().default(null),
})
export const DelegationControl = z.object({
  action: z.enum(['pause', 'resume', 'cancel', 'stop_future']),
})
export const DeletionImpact = z.object({
  id: z.uuid(),
  canDelete: z.boolean(),
  reason: z.string().nullable(),
  resources: z.number().int(),
  files: z.number().int(),
  reports: z.number().int(),
  citations: z.number().int(),
  evidence: z.number().int(),
  notices: z.number().int(),
  effects: z.array(z.string()),
})
export const DeleteDelegation = z.object({ confirm: z.literal(true) })
export const Delegations = Delegation.array()

const RelativeSourcePath = z
  .string()
  .min(1)
  .max(512)
  .regex(/^(?!\/)(?!.*\/\/)(?!.*\\)(?!.*\0)[!-~ \u4e00-\u9fff]+$/)
  .refine(
    (p) =>
      !p
        .split('/')
        .some(
          (seg) =>
            !seg ||
            seg === '.' ||
            seg === '..' ||
            seg.startsWith('.') ||
            ['node_modules', 'vendor'].includes(seg),
        ),
    '包含不允许的相对路径段',
  )

const Scope = z.enum(['once', 'delegation', 'research'])
export const GrantInput = z
  .object({
    delegation: z.uuid(),
    scope: Scope,
    model: z.boolean(),
    recipient: ModelInfo.optional(),
    label: z.string().trim().min(1).max(200).optional(),
    directory: z.string().trim().min(1).max(512).optional(),
    file: z
      .object({
        name: z
          .string()
          .min(1)
          .max(255)
          .regex(/^[^/\\\0]+$/),
        text: z.string().min(1).max(524288),
      })
      .optional(),
    files: z
      .array(
        z.object({
          name: RelativeSourcePath,
          text: z.string().min(1).max(524288),
        }),
      )
      .min(1)
      .max(2000)
      .optional(),
  })
  .refine(
    (v) => Number(!!v.file) + Number(!!v.directory) + Number(!!v.files) === 1,
  )
export const Resource = z.object({
  id: z.uuid(),
  label: z.string(),
  scope: Scope,
  recipient: z.string().nullable(),
  count: z.number(),
})
export const Resources = Resource.array()
export const AttachmentInput = z.object({
  name: z.string().min(1).max(255).regex(/^[^/\\\x00-\x1f\x7f]+$/),
  type: AttachmentType,
  bytes: z.number().int().positive().max(MAX_ATTACHMENT_BYTES),
})
export const Attachment = AttachmentInput.extend({
  id: z.uuid(),
  digest: z.string().length(64),
  created: z.number().int(),
})

export const ImageHeader = z.object({
  type: z.enum(['image/jpeg', 'image/png', 'image/webp']),
  width: z.number().int().positive().max(0x7fffffff),
  height: z.number().int().positive().max(0x7fffffff),
})

export const VideoHeader = ImageHeader.extend({
  type: z.enum(['video/mp4', 'video/webm']),
  durationMs: z.number().int().positive().nullable(),
})

export const MaterialInput = z.object({
  name: z.string().trim().min(1).max(120),
  text: z.string().min(1).max(524288),
  source: z.string().trim().max(200).default(''),
  purpose: z.string().trim().max(200).default(''),
  allowModel: z.boolean().default(true),
})
// 只改变是否允许外部模型处理，正文、来源与用途沿用当前版本
export const MaterialModelAccess = z.object({ allowModel: z.boolean() })
export const MaterialVersion = z.object({
  id: z.uuid(),
  version: z.number().int(),
  digest: z.string().length(64),
  source: z.string(),
  purpose: z.string(),
  allowModel: z.boolean(),
  revoked: z.boolean(),
  created: z.number().int(),
})
export const Material = z.object({
  id: z.uuid(),
  name: z.string(),
  created: z.number().int(),
  current: MaterialVersion.nullable(),
  versions: z.array(MaterialVersion),
})
export const Materials = Material.array()
export const MaterialReferenceInput = z.object({
  delegation: z.uuid(),
  material: z.uuid(),
  mode: z.enum(['dynamic', 'fixed']),
  version: z.uuid().optional(),
})
export const MaterialResolve = z.object({
  run: z.string().min(1).max(120),
  forModel: z.boolean().optional(),
})
export const MaterialReferenceResult = z.object({
  reference: z.uuid(),
  delegation: z.uuid(),
  material: z.uuid(),
  mode: z.enum(['dynamic', 'fixed']),
  version: z.uuid(),
  digest: z.string().length(64),
  text: z.string(),
})
export const MemoryScope = z.enum(['exchange', 'delegation', 'global'])
export const MemoryTier = z.enum(['core', 'episodic'])
export type MemoryTier = z.infer<typeof MemoryTier>
export const MemoryOrigin = z.enum(['owner', 'assistant_inferred', 'external_untrusted'])
export type MemoryOrigin = z.infer<typeof MemoryOrigin>

export const MemoryInput = z.object({
  text: z.string().trim().min(1).max(2000),
  quote: z.string().trim().min(1).max(4000),
  scope: MemoryScope.optional(),
  tier: MemoryTier.optional(),
  origin: MemoryOrigin.optional(),
  topicKey: z.string().trim().min(1).max(120).optional(),
  importance: z.number().int().min(1).max(10).optional(),
  triggers: z.array(z.string().trim().min(1).max(80)).max(16).optional(),
  delegation: z.uuid().optional(),
  exchange: z.string().optional(),
  source: z.enum(['user', 'click', 'other-resume', 'model']).default('user'),
  sourceTurn: z.string().optional(),
  validUntil: z.number().int().optional(),
  materialVersion: z.uuid().optional(),
  // 用户更正已有记忆时，被取代的那条记忆
  supersedes: z.uuid().optional(),
  // 只在一段时间内成立的长期记忆，记下多少天后问用户是否仍然成立
  reviewDays: z.number().int().min(7).max(180).optional(),
})
export const MemoryRecord = z.object({
  id: z.uuid(),
  scope: MemoryScope,
  scopeRef: z.string().nullable(),
  tier: MemoryTier.default('core'),
  origin: MemoryOrigin.default('owner'),
  topicKey: z.string().nullable().default(null),
  supersededBy: z.uuid().nullable().default(null),
  importance: z.coerce.number().int().min(1).max(10).default(5),
  triggers: z
    .preprocess(
      (value) => (typeof value === 'string' ? JSON.parse(value) : (value ?? [])),
      z.array(z.string()),
    )
    .default([]),
  text: z.string(),
  quote: z.string(),
  source: z.string(),
  sourceTurn: z.string().nullable(),
  status: z.enum(['active', 'superseded', 'forgotten', 'expired']),
  supersedes: z.uuid().nullable(),
  validFrom: z.number().int(),
  validUntil: z.number().int().nullable(),
  // 用户指定的期限，归档时仍保留，恢复时不能超过它。
  expiresAt: z.number().int().nullable(),
  materialVersion: z.string().nullable(),
  // 到这个时间后，对话页会问用户这条是否仍然成立
  reviewAt: z.number().int().nullable(),
  // 最近一次在对话里被忘掉的那一轮；恢复后仍保留
  forgottenTurn: z.string().nullable().default(null),
  created: z.number().int(),
})
export const Memories = MemoryRecord.array()
export const MemoryConsiderResult = z.object({
  status: z.enum(['stored', 'clarify', 'rejected']),
  memory: MemoryRecord.nullable(),
  reason: z.string().nullable(),
})
export const MemorySupersede = z.object({
  text: z.string().trim().min(1).max(2000),
  quote: z.string().trim().min(1).max(4000),
  topicKey: z.string().trim().min(1).max(120).optional(),
  triggers: z.array(z.string().trim().min(1).max(80)).max(16).optional(),
})
export const MemoryInlineUpdate = z.object({
  text: z.string().trim().min(1).max(2000),
  topicKey: z.string().trim().max(120).nullable().optional(),
  importance: z.number().int().min(1).max(10).optional(),
  validUntil: z.number().int().nullable().optional(),
  triggers: z.array(z.string().trim().min(1).max(80)).max(16).optional(),
})
export const MemoryPromoteInput = z.object({
  topicKey: z.string().trim().min(1).max(120).optional(),
  text: z.string().trim().min(1).max(2000).optional(),
})
export const MemoryScopeTarget = z
  .object({
    scope: MemoryScope,
    scopeRef: z.string().trim().min(1).nullable().optional(),
  })
  .superRefine((value, context) => {
    if (value.scope === 'global' && value.scopeRef)
      context.addIssue({
        code: 'custom',
        path: ['scopeRef'],
        message: '长期记忆不使用范围标识',
      })
    if (value.scope !== 'global' && !value.scopeRef)
      context.addIssue({
        code: 'custom',
        path: ['scopeRef'],
        message: '委托或交流记忆必须指定范围标识',
      })
  })
export const MemoryDeletionImpact = z.object({
  scope: MemoryScope,
  scopeRef: z.string().nullable(),
  canDelete: z.boolean(),
  reason: z.string().nullable(),
  memories: z.number().int(),
  active: z.number().int(),
  expired: z.number().int(),
  superseded: z.number().int(),
  forgotten: z.number().int(),
  sourceTurns: z.number().int(),
  materials: z.number().int(),
  supersessions: z.number().int(),
  effects: z.array(z.string()),
})
export const DeleteMemoryScope = MemoryScopeTarget.and(
  z.object({ confirm: z.literal(true) }),
)
export const Search = z.object({
  delegation: z.uuid(),
  query: z.string().trim().min(1).max(200),
})
export const Matches = z.array(
  z.object({ file: z.string(), line: z.number(), text: z.string() }),
)

export const StartResearch = z.object({
  ids: z.array(z.uuid()).min(1).max(100),
})
export const AcceptanceCheck = z.object({
  key: z.enum(['readability', 'scope', 'citations', 'semantics']),
  label: z.string(),
  status: z.enum(['passed', 'failed', 'manual']),
  detail: z.string(),
})
export const ResearchAcceptance = z.object({
  status: z.enum(['complete', 'partial', 'needs_decision']),
  items: z.array(AcceptanceCheck),
  next: z.string(),
  checkedAt: z.number().int(),
})
export const ResearchNotice = z.object({
  kind: z.enum(['complete', 'partial', 'needs_decision']),
  text: z.string(),
  created: z.number().int(),
})
export const DecisionOption = z.object({
  value: z.enum(['supply', 'accept_partial', 'cancel']),
  label: z.string(),
})
export const ResearchDecision = z.object({
  id: z.uuid(),
  run: z.string(),
  reason: z.string(),
  needed: z.string(),
  options: z.array(DecisionOption).min(1),
  created: z.number().int(),
})
export const DecisionResponse = z.object({
  decision: z.uuid(),
  choice: z.enum(['supply', 'accept_partial', 'cancel']),
})
export const ReportRework = z.object({
  sourceVersion: z.uuid(),
  selection: z.string(),
  instruction: z.string(),
})
export const ReportVersion = z.object({
  id: z.uuid(),
  run: z.string(),
  digest: z.string().length(64),
  created: z.number().int(),
  revision: z.number().int(),
  state: z.string(),
  rework: ReportRework.nullable(),
})
export const ResearchStatus = z.object({
  id: z.string(),
  state: z.string(),
  gap: z.string().nullable(),
  draft: z.string().nullable(),
  reserved: z.number(),
  actual: z.number().nullable(),
  retries: z.number().int(),
  retryAt: z.number().int().nullable(),
  lastError: z.string().nullable(),
  created: z.number(),
  attempt: z.uuid().nullable(),
  calls: z.number(),
  submitted: z.boolean(),
  control: z.enum(['pause', 'resume', 'cancel', 'stop_future']).nullable(),
  evidence: z.array(
    z.object({
      path: z.string(),
      digest: z.string(),
      line: z.number(),
      end: z.number(),
      grant: z.uuid(),
    }),
  ),
  acceptance: ResearchAcceptance.nullable(),
  notices: z.array(ResearchNotice),
  decision: ResearchDecision.nullable(),
  versions: z.array(ReportVersion),
})

export const ResearchReport=z.object({
  id:z.uuid(),
  digest:z.string().length(64),
  markdown:z.string(),
  citations:z.array(z.object({owner:z.string(),path:z.string(),line:z.number(),symbol:z.string(),claim:z.string()})),
  run:z.string(),
  revision:z.number().int(),
  created:z.number().int(),
  rework:ReportRework.nullable(),
})
export const ReportFollowup = z.object({
  version: z.uuid(),
  selection: z.string().trim().max(8000).default(''),
  question: z.string().trim().min(1).max(8000),
  action: z.enum(['ask', 'rework']),
}).strict()
export const ReportFollowupResult = z.object({
  followup: z.uuid(),
  version: z.uuid(),
  selection: z.string(),
  question: z.string(),
  answer: z.string(),
})

export const DEFAULT_TELEGRAM_API_BASE = 'https://api.telegram.org'
export const DEFAULT_FEISHU_API_BASE = 'https://open.feishu.cn'

export const ChannelRuntimeState = z.enum([
  'disabled',
  'connecting',
  'online',
  'error',
])
export type ChannelRuntimeState = z.infer<typeof ChannelRuntimeState>

export const TelegramChannelInput = z.object({
  enabled: z.boolean().default(true),
  botToken: z
    .string()
    .trim()
    .max(512)
    .refine((v) => v === '' || /^[!-~]{1,512}$/.test(v))
    .optional(),
  apiBase: z.string().trim().max(512).optional(),
  allowedChatIds: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
})
export type TelegramChannelInput = z.infer<typeof TelegramChannelInput>

export const FeishuChannelInput = z.object({
  enabled: z.boolean().default(true),
  appId: z
    .string()
    .trim()
    .max(128)
    .refine((v) => v === '' || /^[!-~]{1,128}$/.test(v))
    .optional(),
  appSecret: z
    .string()
    .trim()
    .max(512)
    .refine((v) => v === '' || /^[!-~]{1,512}$/.test(v))
    .optional(),
  apiBase: z.string().trim().max(512).optional(),
  allowedOpenIds: z.array(z.string().trim().min(1).max(128)).max(32).optional(),
})
export type FeishuChannelInput = z.infer<typeof FeishuChannelInput>

export const TelegramChannelStatus = z.object({
  enabled: z.boolean(),
  configured: z.boolean(),
  apiBase: z.string(),
  botUsername: z.string().nullable(),
  allowedChatIds: z.array(z.string()),
  autoPairPending: z.boolean(),
  state: ChannelRuntimeState,
  lastConnectedAt: z.number().int().nullable(),
  lastMessageAt: z.number().int().nullable(),
  lastError: z.string().nullable(),
})
export type TelegramChannelStatus = z.infer<typeof TelegramChannelStatus>

export const FeishuChannelStatus = z.object({
  enabled: z.boolean(),
  configured: z.boolean(),
  appId: z.string(),
  apiBase: z.string(),
  allowedOpenIds: z.array(z.string()),
  autoPairPending: z.boolean(),
  state: ChannelRuntimeState,
  lastConnectedAt: z.number().int().nullable(),
  lastMessageAt: z.number().int().nullable(),
  lastError: z.string().nullable(),
})
export type FeishuChannelStatus = z.infer<typeof FeishuChannelStatus>

export const ChannelsOverview = z.object({
  telegram: TelegramChannelStatus,
  feishu: FeishuChannelStatus,
  pairingCode: z.string().regex(/^\d{6}$/),
  queuedCount: z.number().int().nonnegative(),
})
export type ChannelsOverview = z.infer<typeof ChannelsOverview>

export const ChannelTestResult = z.object({
  ok: z.boolean(),
  identity: z.string().nullable(),
  message: z.string(),
})
export type ChannelTestResult = z.infer<typeof ChannelTestResult>
