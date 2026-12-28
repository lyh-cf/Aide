import { z } from 'zod'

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

export const DEFAULT_TELEGRAM_API_BASE = 'https://api.telegram.org'
export const DEFAULT_FEISHU_API_BASE = 'https://open.feishu.cn'

export const ChannelRuntimeState = z.enum([
  'disabled',
  'connecting',
  'online',
  'error',
])
export type ChannelRuntimeState = z.infer<typeof ChannelRuntimeState>

export const TelegramChannelInput = z.strictObject({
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

export const FeishuChannelInput = z.strictObject({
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
