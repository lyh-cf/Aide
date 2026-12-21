import { z } from 'zod'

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
  mode: z.literal('headed'),
  message: z.string(),
})
export type BrowserHandoffResult = z.infer<typeof BrowserHandoffResult>

export const BrowserVerifySiteInput = z.object({
  siteKey: z.string().trim().min(1).max(120),
  checkLive: z.boolean().optional(),
})
export type BrowserVerifySiteInput = z.infer<typeof BrowserVerifySiteInput>
