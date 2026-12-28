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

export const BrowserControlState = z.enum(['AGENT_CONTROL', 'NEEDS_HUMAN', 'HUMAN_TAKEOVER'])
export type BrowserControlState = z.infer<typeof BrowserControlState>
export const BrowserGateKind = z.enum(['none', 'needs_login', 'verification_required'])
export type BrowserGateKind = z.infer<typeof BrowserGateKind>

const id = z.string().min(1).max(128)
const counter = z.number().int().nonnegative()
export const BrowserSessionSummary = z.strictObject({
  sessionId: id,
  siteKey: z.string(),
  siteLabel: z.string(),
  domain: z.string(),
  url: z.string(),
  title: z.string(),
  controlState: BrowserControlState,
  controlEpoch: counter,
  turnWaiting: z.boolean().default(false),
  initialDomain: z.string().optional(),
  gateKind: BrowserGateKind,
  gateReason: z.string().nullable(),
  observerCount: counter,
  viewportWidth: z.number().int().positive(),
  viewportHeight: z.number().int().positive(),
  updatedAt: counter,
})
export type BrowserSessionSummary = z.infer<typeof BrowserSessionSummary>

export const BrowserActivity = BrowserSessionSummary.omit({
  siteKey: true, observerCount: true, viewportWidth: true, viewportHeight: true, updatedAt: true,
  turnWaiting: true, initialDomain: true,
}).extend({
  controlEpoch: counter.optional(),
  actionLabel: z.string(),
  thumbnailDataUrl: z.string().max(100_000).regex(/^data:image\/jpeg;base64,\/9j\/[a-zA-Z0-9+/]+=*$/).optional(),
}).refine((activity) => !activity.thumbnailDataUrl ||
  (activity.controlState === 'AGENT_CONTROL' && activity.gateKind === 'none'))
export type BrowserActivity = z.infer<typeof BrowserActivity>

const lease = { sessionId: id, leaseId: id }
const point = { x: z.number().finite(), y: z.number().finite() }
const frameId = { seq: counter, generation: counter }
export const BrowserClientMessage = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('subscribe'), sessionId: id }),
  z.strictObject({ type: z.literal('unsubscribe'), sessionId: id.optional() }),
  z.strictObject({ type: z.literal('painted'), ...frameId }),
  z.strictObject({ type: z.literal('heartbeat'), sessionId: id.optional(), leaseId: id }),
  z.strictObject({ type: z.literal('takeover'), sessionId: id }),
  z.strictObject({
    type: z.literal('release'), sessionId: id, leaseId: id.optional(), fallbackToPublicSearch: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('mouse'), ...lease, ...point,
    eventType: z.enum(['mousePressed', 'mouseMoved', 'mouseReleased']),
    button: z.enum(['left', 'right', 'middle', 'none']), buttons: z.number().int().min(0).max(7),
    clickCount: z.number().int().min(0).max(3),
  }),
  z.strictObject({ type: z.literal('wheel'), ...lease, ...point, deltaX: z.number().finite(), deltaY: z.number().finite() }),
  z.strictObject({ type: z.literal('key'), ...lease, key: z.string().min(1).max(16), modifiers: z.number().int().min(0).max(15).optional() }),
  z.strictObject({
    type: z.literal('insertText'), ...lease,
    text: z.string().min(1).max(1024).refine((text) => new TextEncoder().encode(text).length <= 1024),
  }),
])
export type BrowserClientMessage = z.infer<typeof BrowserClientMessage>

export const BrowserServerMessage = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('state'), session: BrowserSessionSummary,
    holder: z.enum(['none', 'self', 'other']), leaseId: id.optional(),
  }),
  z.strictObject({ type: z.literal('frame'), ...frameId, data: z.string().min(1) }),
  z.strictObject({
    type: z.literal('release_check'), ok: z.boolean(), reason: z.string().optional(), siteStatus: BrowserSiteStatus.optional(),
  }),
  z.strictObject({ type: z.literal('error'), message: z.string() }),
])
export type BrowserServerMessage = z.infer<typeof BrowserServerMessage>

export const BrowserOverview = z.object({
  sites: BrowserSites,
  sessions: z.array(BrowserSessionSummary).default([]),
  activeSessionId: z.string().nullable().default(null),
  activeTasks: z.number().int().nonnegative(),
  queuedTasks: z.number().int().nonnegative(),
  browserAwake: z.boolean(),
  handoffActive: z.boolean(),
  handoffSiteKey: z.string().nullable(),
})
export type BrowserOverview = z.infer<typeof BrowserOverview>

export const BrowserAddSiteInput = z.strictObject({
  domainOrUrl: z.string().trim().min(1).max(2000),
  label: z.string().trim().max(120).optional(),
})
export type BrowserAddSiteInput = z.infer<typeof BrowserAddSiteInput>

export const BrowserHandoffInput = z
  .strictObject({
    takeover: z.boolean().optional(),
    siteKey: z.string().trim().min(1).max(120).optional(),
    url: z.string().trim().url().max(2000).optional(),
    label: z.string().trim().max(120).optional(),
  })
  .refine((value) => Boolean(value.siteKey || value.url), '必须提供 siteKey 或 url')
export type BrowserHandoffInput = z.infer<typeof BrowserHandoffInput>

export const BrowserHandoffResult = z.object({
  site: BrowserSite,
  handoffActive: z.boolean(),
  mode: z.enum(['web_panel', 'headed']).default('web_panel'),
  sessionId: z.string().optional(),
  message: z.string(),
})
export type BrowserHandoffResult = z.infer<typeof BrowserHandoffResult>

export const BrowserVerifySiteInput = z.strictObject({
  siteKey: z.string().trim().min(1).max(120),
  checkLive: z.boolean().optional(),
})
export type BrowserVerifySiteInput = z.infer<typeof BrowserVerifySiteInput>
