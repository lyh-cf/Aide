import { z } from 'zod'
import { ArtifactRef } from './media.js'

function validTimeZone(value: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(0)
    return true
  } catch {
    return false
  }
}

export const SchedulePlan = z
  .strictObject({
    purpose: z.literal('agent').default('agent'),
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
    firstBehavior: z.enum(['baseline', 'notify']).default('notify'),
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
export const ConfigureSchedule = z.strictObject({ plan: SchedulePlan })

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

export const NotificationPreferences = z.strictObject({
  timezone: z.string().trim().min(1).max(80),
  dndStart: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  dndEnd: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  quietThreshold: z.number().min(0).max(1).default(0.65),
  digestMinutes: z.number().int().nonnegative().max(1440),
})
export const NotificationPreferencesPatch = NotificationPreferences.extend({
  quietThreshold: NotificationPreferences.shape.quietThreshold.removeDefault(),
}).partial()
export const FollowupTimer = z.object({
  id: z.uuid(),
  topic: z.number().int().positive(),
  title: z.string(),
  mode: z.enum(['remind', 'check']),
  fireAt: z.number().int(),
  timezone: z.string().refine(validTimeZone),
  status: z.enum(['pending', 'running', 'deferred', 'retry', 'done', 'cancelled', 'failed']),
  memoryDisabled: z.coerce.boolean(),
  onTime: z.coerce.boolean(),
  attempts: z.number().int().nonnegative(),
  retryAt: z.number().int().nonnegative(),
  resultTurnId: z.uuid().nullable(),
  originKind: z.enum(['chat', 'delegation', 'timer']).optional(),
  originDelegationId: z.string().nullable().optional(),
  parentTimerId: z.string().nullable().optional(),
  rootOriginId: z.string().nullable().optional(),
  chainDepth: z.number().int().min(0).max(3).optional(),
})
export type FollowupTimer = z.infer<typeof FollowupTimer>
export const FollowupTimers = z.array(FollowupTimer)

export const InboxNotification = z.object({
  id: z.uuid(),
  delegation: z.uuid().nullable(),
  timerId: z.uuid().nullable().default(null),
  topic: z.number().int().positive().default(1),
  kind: z.string(),
  title: z.string(),
  body: z.string(),
  action: z.string().nullable().default(null),
  created: z.number().int(),
  read: z.coerce.boolean().default(false),
}).refine(item => !(item.delegation && item.timerId) &&
  (item.kind !== 'timer' || !!item.timerId) &&
  (!['task','tracking-impact'].includes(item.kind) || !!item.delegation) &&
  (!['sandbox','system','deferred'].includes(item.kind) || (!item.timerId && !item.delegation)), '通知只能归属一个委托或跟进')
export const NotificationOverview = z.object({
  preferences: NotificationPreferences,
  items: z.array(InboxNotification),
  pending: z.number().int(),
  unread: z.number().int().default(0),
  // 最早一条待送达通知按免打扰或合并设置送达的时间
  nextAt: z.number().int().nullable().default(null),
})
// 标为已读：带编号时只标这几条，不带时标全部
export const MarkNotificationsRead = z.strictObject({ ids: z.array(z.uuid()).min(1).max(100).optional() })
const clause = z.string().trim().min(1).max(16000)
export const Terms = z.strictObject({
  goal: clause,
  source: z.string().trim().max(512),
  budget: z.number().int().nonnegative().max(1000000),
  deliverable: clause,
  acceptance: clause,
  stop: clause,
})
// 后台委托在「委托与产物」里能改的部分
export const TaskTermsInput = z.strictObject({ goal: clause, deliverable: clause, acceptance: clause })
export const AgreementVersion = z.object({
  revision: z.number().int(),
  terms: Terms,
  created: z.number().int(),
})
export const DelegationCheckOutcome = z.enum([
  'delivered',
  'no_change',
  'read_failed',
  'failed',
  'cap_paused',
])
export type DelegationCheckOutcome = z.infer<typeof DelegationCheckOutcome>

export const Delegation = z.object({
  id: z.uuid(),
  origin: z.uuid(),
  topic: z.number().int().positive().default(1),
  memoryDisabled: z.coerce.boolean().default(false),
  revision: z.number().int(),
  state: z.enum(['Active', 'Paused', 'Completed', 'Cancelled']),
  terms: Terms,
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
  consecutiveReadFailures: z.number().int().nonnegative().default(0),
  latestArtifact: ArtifactRef.nullable().default(null),
})
export const DelegationControl = z.strictObject({
  action: z.enum(['pause', 'resume', 'cancel', 'stop_future']),
})
export const DeletionImpact = z.object({
  id: z.uuid(),
  canDelete: z.boolean(),
  reason: z.string().nullable(),
  runs: z.number().int(),
  attempts: z.number().int(),
  artifacts: z.number().int(),
  notices: z.number().int(),
  effects: z.array(z.string()),
})
export const DeleteDelegation = z.strictObject({ confirm: z.literal(true) })
export const ScheduledDelegation = Delegation
export const Delegations = ScheduledDelegation.array()
