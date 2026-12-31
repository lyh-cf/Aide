import { z } from 'zod'
import { openTimerActions } from './timer-actions.js'
import { MAIN_TOPIC_ID, MediaRef, MemoryCategory, SchedulePlan, Terms, describeCadence, shortDateTime } from '@aide/contracts'
import { type ConverseTool } from '../../adapters/pi/index.js'
import { sessionSearchTool } from './session-search-tool.js'
import { resolveClarificationReply } from '../clarification/index.js'
import {
  isReservedIdentitySlot,
  isSafetyConstraint,
  memoryOptOut,
  resolvePersistedTopicKey,
  verifyOwnerQuote,
  verifyOwnerStatement,
  type MemoryInputValue,
  type SafetyConflictRef,
} from '../memory/index.js'
import { directUserSentences } from '../../external-source.js'
import { stripInvisibleUnicode } from '../../untrusted-content.js'
import { approval, canonicalApprovalKey, createTurnTaint, type TurnTaint } from './taint-lock.js'
import { type ChatRuntime, controlLabels } from './runtime.js'
import { isRecurringPlan, type ObservationLog } from './delegation-baseline.js'
import type { WorkTools } from './tools.js'
import type { ParentSources } from './parent-sources.js'

function cleanTerms(value:object) {
  return JSON.parse(JSON.stringify(value, (_,v)=>typeof v==='string'?stripInvisibleUnicode(v).replace(/[\uFE00-\uFE0F]/gu,''):v))
}
const DelegationArgs = z.object({
  title: z.string().trim().min(1).max(80),
  instruction: z.string().trim().min(1).max(4000),
  acceptance: z.string().trim().min(1).max(1000).nullish(),
  schedule: z.enum(['now', 'at', 'daily', 'weekly', 'interval', 'every']),
  time_of_day: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/, '时间必须是 HH:MM')
    .nullish(),
  weekdays: z.array(z.number().int().min(0).max(6)).max(7).nullish(),
  at: z.string().trim().max(40).nullish(),
  every_minutes: z.number().int().min(15).max(43200).nullish(),
  timezone: z.string().trim().min(1).max(80).nullish(),
  // 周期计划的结束时间，过后不再执行
  until: z.string().trim().max(40).nullish(),
})

/** 把模型给出的计划参数转换成调度计划；参数不全时返回原因。 */
function planFor(
  args: Pick<
    z.infer<typeof DelegationArgs>,
    'schedule' | 'time_of_day' | 'weekdays' | 'at' | 'every_minutes' | 'timezone' | 'until'
  >,
  now: number,
) {
  const timezone = args.timezone ?? 'Asia/Shanghai'
  const expiresAt = args.until ? Date.parse(args.until) : null
  if (expiresAt !== null && !(Number.isFinite(expiresAt) && expiresAt > now))
    return 'until 必须是未来的 ISO 8601 时间，并带时区偏移'
  const base = { purpose: 'agent' as const, timezone, firstBehavior: 'notify' as const, ...(expiresAt ? { expiresAt } : {}) }
  const once = { purpose: 'agent' as const, timezone, firstBehavior: 'notify' as const }
  if (args.schedule === 'now') return { ...once, kind: 'at' as const, at: now + 1000, immediate: true }
  if (args.schedule === 'at') {
    const at = args.at ? Date.parse(args.at) : NaN
    if (!Number.isFinite(at) || at <= now) return 'at 必须是未来的 ISO 8601 时间，并带时区偏移'
    return { ...once, kind: 'at' as const, at }
  }
  if (args.schedule === 'interval' || args.schedule === 'every') {
    if (!args.every_minutes) return 'interval 需要 every_minutes（至少 15）'
    return {
      ...base,
      kind: 'fixed_interval' as const,
      everyMs: args.every_minutes * 60000,
      at: now + args.every_minutes * 60000,
    }
  }
  if (!args.time_of_day) return `${args.schedule} 需要 time_of_day，请用 24 小时制 HH:MM`
  if (args.schedule === 'weekly' && !args.weekdays?.length) return 'weekly 需要 weekdays，请传 0 至 6 的整数数组，0 表示周日'
  return {
    ...base,
    kind: 'calendar' as const,
    timeOfDay: args.time_of_day,
    weekdays: args.schedule === 'weekly' ? args.weekdays! : null,
  }
}

const ControlArgs = z.object({
  id: z.string().uuid(),
  action: z.enum(['pause', 'resume', 'cancel', 'stop_future']),
})

const UpdateArgs = DelegationArgs.partial().extend({ id: z.string().uuid() })

const RememberArgs = z.object({
  text: z.string().trim().min(1).max(2000),
  quote: z.string().trim().min(1).max(4000).optional(),
  scope: z.enum(['global', 'exchange']).default('global'),
  tier: z.enum(['core', 'episodic']).nullish(),
  category: MemoryCategory.nullish(),
  topic_key: z.string().trim().min(1).max(120).nullish(),
  triggers: z.array(z.string().trim().min(1).max(80)).max(16).nullish(),
  importance: z.number().int().min(1).max(10).nullish(),
  ttl_days: z.number().int().min(1).max(365).nullish(),
  replaces: z.uuid().nullish(),
  allow_coexist: z.boolean().optional(),
})

const BackgroundRememberArgs = z.object({
  text: z.string().trim().min(1).max(2000),
  quote: z.string().trim().max(4000).optional(),
  triggers: z.array(z.string().trim().min(1).max(80)).max(16).nullish(),
  importance: z.number().int().min(1).max(10).nullish(),
  ttl_days: z.number().int().min(1).max(365).nullish(),
  scope: z.enum(['global', 'delegation']).default('global'),
  tier: z.enum(['core', 'episodic']).nullish(),
  topic_key: z.string().trim().min(1).max(120).nullish(),
  replaces: z.uuid().nullish(),
})

const ForgetArgs = z.object({ id: z.string().uuid() })
const missingDelegation = '找不到该委托，请先调用 list_delegations。按目标和计划核对最新 id，无法确定时请用户指明。'
const memoryIdHint = '请核对「有效的个人记忆」中的 id，无法确定时先请用户指明。'
const controlArgsHint = '参数无效：先用 list_delegations 核对 id，action 取 pause、resume、cancel 或 stop_future。'
const rememberArgsHint = '参数无效：请用 text 概括事实，quote 逐字引用本轮用户原话，scope 选 global（长期）或 exchange（仅当前交流）。'

function invalidArgs(error: z.ZodError, hint: string) {
  const issue = error.issues[0]
  const field = issue?.path.join('.')
  return `参数无效：${field ? field + ' ' : ''}${issue?.message ?? ''}。${hint}`
}

const stateLabels: Record<string, string> = {
  Active: '生效中',
  Paused: '已暂停',
  Completed: '已完成',
  Cancelled: '已取消',
}

// 完整的标注，或写在全文末尾、漏了结尾括号的标注
export function openActionTools(runtime: ChatRuntime, workTools: WorkTools) {
  const { db, delegations, memory, options, chatClock } = runtime
  const timers = openTimerActions(runtime)
  function delegationTools(controlTask: ControlTask, origin: string, turnTaint: TurnTaint, sources?: ParentSources): ConverseTool[] {
    const tools: ConverseTool[] = [
      {
        name: 'list_delegations',
        label: '查看我的委托',
        description: '列出用户的所有委托及其状态、计划和 id。暂停、取消或回答“我有哪些任务”之前先调用。',
        parameters: { type: 'object', properties: {} },
        async execute() {
          const items = delegations.listScheduled()
          sources?.listing(items)
          if (!items.length) return '目前没有委托。'
          const hasTaintedDelegation = Boolean(
            db
              .prepare(
                `SELECT 1 FROM delegations d
                 LEFT JOIN turns t ON t.id = d.origin
                 WHERE t.tainted = 1
                    OR EXISTS (SELECT 1 FROM delegation_revisions r WHERE r.delegation = d.id AND r.tainted = 1)
                 LIMIT 1`,
              )
              .pluck()
              .get(),
          )
          if (hasTaintedDelegation) {
            turnTaint.mark('list_delegations')
            db.prepare('UPDATE turns SET tainted=1 WHERE id=?').run(origin)
          }
          return (
            '每行一项委托；id 只用于调用工具，不要告诉用户。\n' +
            items
              .map((d) => {
                const s = d.schedule
                const when = (ms: number | null | undefined) =>
                  ms ? new Date(ms).toLocaleString('zh-CN', { timeZone: s.timezone }) : '无'
                const plan = `｜${describeCadence(s)}｜下次执行 ${when(s.nextRun)}，上次执行 ${when(s.lastRun)}（${s.timezone}）`
                const state =
                  d.state === 'Active' && s.status === 'paused'
                    ? '已暂停'
                    : d.state === 'Active' && s.status === 'expired'
                      ? '已结束（到了结束时间，不再执行）'
                      : stateLabels[d.state]
                const health =
                  d.lastCheckOutcome === 'no_change'
                    ? `｜最近巡检暂无新变化（已静默检查 ${d.silentChecksCount} 次）`
                    : d.lastCheckOutcome === 'cap_paused'
                      ? '｜今日后台调用已达安全上限，已自动暂停'
                      : d.lastCheckOutcome === 'read_failed'
                        ? '｜最近巡检来源读取受阻，无法确认变化'
                        : ''
                const streak = d.consecutiveReadFailures >= 3 ? `｜连续 ${d.consecutiveReadFailures} 次读取失败` : ''
                return `- ${d.terms.goal.slice(0, 80)}｜后台委托｜${state}${plan}${health}${streak}｜id=${d.id}`
              })
              .join('\n')
          )
        },
      },
    ]
    tools.push({
      name: 'control_delegation',
      invalidArgsHint: controlArgsHint,
      label: '控制委托',
      description:
        '暂停、恢复、取消一项委托，或只停止它以后的定时执行。只在用户本轮明确要求这样做时调用；用户的话含糊、编号对不上或可能有别的意思时，先问清楚，不要调用。必须使用 list_delegations 返回的 id；用户的说法可能对应多项委托时，先列出候选让用户选择，不要猜。取消后不可恢复。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '委托 id' },
          action: { type: 'string', enum: ['pause', 'resume', 'cancel', 'stop_future'] },
        },
        required: ['id', 'action'],
      },
      async execute(args) {
        const parsed = ControlArgs.safeParse(args)
        if (!parsed.success) throw Error(controlArgsHint)
        const tasks = delegations.listScheduled()
        const target = tasks.find((d) => d.id === parsed.data.id)
        if (!target) return missingDelegation
        if(turnTaint.isPrivilegedLocked()) return approval(turnTaint, {name:'control_delegation',...parsed.data,
          revision:JSON.stringify(target)},controlLabels[parsed.data.action]+target.terms.goal)
        const status = controlTask(parsed.data.id, parsed.data.action)
        const name = `「${target.terms.goal.slice(0, 40)}」`
        if (status === 202 || status === 204) return `已${controlLabels[parsed.data.action]}${name}。`
        return `无法${controlLabels[parsed.data.action]}${name}：当前状态 ${target.state} 不支持该操作。请用 list_delegations 核对状态，目标已达成时无需重试。`
      },
    })
    return tools
  }

  function updateTool(origin: string, turnTaint: TurnTaint): ConverseTool {
    return {
      name: 'update_delegation',
      invalidArgsHint: '参数无效：请用 list_delegations 核对 id，只传要改的字段。修改计划时请传 schedule 和对应时间字段。',
      label: '修改委托',
      description:
        '修改一项委托的名称、要做的工作、完成标准或执行计划，修改立即生效。只在用户本轮明确要求修改、或明确同意你提出的具体修改时调用；用户的话含糊、编号对不上或可能有别的意思时，先问清楚，不要调用。适用于 list_delegations 中类型为「后台委托」的委托，不论主题是什么；其他类型不支持修改约定。必须使用 list_delegations 返回的 id；用户的说法可能对应多项委托时先让用户选择。只传需要改的字段；改计划时传 schedule 及对应的时间字段。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '委托 id' },
          title: { type: 'string' },
          instruction: { type: 'string', description: '修改后每次执行要完成的完整工作说明' },
          acceptance: { type: 'string' },
          schedule: { type: 'string', enum: ['now', 'at', 'daily', 'weekly', 'interval', 'every'] },
          time_of_day: { type: 'string', description: 'HH:MM' },
          weekdays: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 6 }, description: '0 为周日' },
          at: { type: 'string', description: 'ISO 8601 并带时区偏移' },
          every_minutes: { type: 'integer', minimum: 15 },
          timezone: { type: 'string' },
          until: {
            type: 'string',
            description:
              '周期委托（daily/weekly/interval）的结束时间，ISO 8601 并带时区偏移；过后不再执行。为有日期的事（例如搬家、某天截止的事）建立周期委托时设到那件事结束',
          },
        },
        required: ['id'],
      },
      async execute(args) {
        const parsed = UpdateArgs.safeParse(args)
        if (!parsed.success) return invalidArgs(parsed.error, '请用 list_delegations 核对 id，只传要改的字段。')
        const input = parsed.data
        const tasks = delegations.listScheduled()
        const target = tasks.find((d) => d.id === input.id)
        if (!target) return missingDelegation
        const tainted = turnTaint.isPrivilegedLocked()
        if (!['Active', 'Paused'].includes(target.state))
          return `这项委托当前状态为 ${target.state}，不能修改；需要的话用 create_delegation 新建一项。`
        let plan: typeof SchedulePlan._output | null = null
        if (input.schedule) {
          const raw = planFor({ ...input, schedule: input.schedule }, chatClock())
          if (typeof raw === 'string') return '计划无效：' + raw
          const checked = SchedulePlan.safeParse(raw)
          if (!checked.success) return '计划无效：' + checked.error.issues.map((i) => i.message).join('；')
          plan = checked.data
        } else if (input.until) {
          const expiresAt = Date.parse(input.until)
          if (!(Number.isFinite(expiresAt) && expiresAt > chatClock()))
            return '计划无效：until 必须是未来的 ISO 8601 时间，并带时区偏移'
          const { status, nextRun, lastRun, missed, ...currentPlan } = target.schedule
          const checked = SchedulePlan.safeParse({ ...currentPlan, expiresAt })
          if (!checked.success) return '计划无效：' + checked.error.issues.map((i) => i.message).join('；')
          plan = checked.data
        }
        const next = Terms.parse(cleanTerms({
          ...target.terms,
          goal: input.title ?? target.terms.goal,
          deliverable: input.instruction ?? target.terms.deliverable,
          acceptance: input.acceptance ?? target.terms.acceptance,
        }))
        if (tainted) return approval(turnTaint,{name:'update_delegation',terms:next,plan,id:target.id,
          revision:JSON.stringify(target)},'修改委托 '+next.goal,input)
        const termsChanged = JSON.stringify(next) !== JSON.stringify(target.terms)
        if (!termsChanged && !plan) return '没有需要修改的内容。可用 list_delegations 核对现有计划，改时间时请同时传 schedule 和对应时间字段。'
        const result = db
          .transaction(() => {
            if (plan && !options.configureSchedule?.(target.id, plan)) return '计划无效，未修改委托。请核对 schedule、timezone 和下次执行时间，确保未超过 until。'
            if (termsChanged && delegations.reviseTask(target.id, next, { tainted, at: chatClock() }) !== 204)
              throw Error('委托已变化，请刷新后重试。先用 list_delegations 核对最新 id、状态和计划。')
            return null
          })
          .immediate()
        if (result) return result
        const after = delegations.listScheduled().find((d) => d.id === target.id)!
        const when = after.schedule.nextRun
          ? new Date(after.schedule.nextRun).toLocaleString('zh-CN', { timeZone: after.schedule.timezone })
          : '无'
        const end = after.schedule.expiresAt
          ? `，到 ${shortDateTime(after.schedule.expiresAt, after.schedule.timezone)} 为止`
          : ''
        return `已修改「${after.terms.goal}」，立即生效。下次执行时间 ${when}${end}。`
      },
    }
  }

  function backgroundMemoryTool(turn: string, delegationId: string, turnTaint: TurnTaint): ConverseTool {
    const store = memory!
    let stored = 0
    const capped = () => turnTaint.taintedByExternal && stored >= 3
    const limit = '已拦截：本次后台运行已保存三条线索。'
    return {
      name: 'remember',
      invalidArgsHint: '参数无效：请用 text 简述线索，scope 选 global 或 delegation。',
      label: '记住线索',
      description:
        '在后台巡检或调研中沉淀高价值的新发现、外部事实或兴趣线索到「情景与外部线索」（30天自然衰减，绝不覆盖用户核心画像）。',
      parameters: {
        type: 'object',
        properties: {
          tier: { type: 'string', enum: ['core', 'episodic'], description: '情景线索填 episodic；更新用户核心画像填 core（将发起人工审批）' },
          text: { type: 'string', description: '要沉淀的情景事实或线索，简洁一句话' },
          quote: { type: 'string', description: '来源摘要或原始线索依据' },
          topic_key: { type: 'string', description: '可选主题键（核心记忆更新将发起人工审批）' },
          replaces: { type: 'string', description: '可选要取代的已有记忆 id（将发起人工审批）' },
          scope: {
            type: 'string',
            enum: ['global', 'delegation'],
            description: '跨话题通用线索填 global（默认），仅限当前委托使用填 delegation',
          },
          triggers: {
            type: 'array',
            items: { type: 'string' },
            description: '可选语义联想词，便于后续自然语言问题召回',
          },
          importance: {
            type: 'integer',
            minimum: 1,
            maximum: 10,
            description: '重要度 1..10，默认 5',
          },
          ttl_days: {
            type: 'integer',
            minimum: 1,
            maximum: 365,
            description: '可选有效天数（短期活动或时效事件填写，到期自动归档）',
          },
        },
        required: ['text'],
      },
      async execute(args, signal) {
        const parsed = BackgroundRememberArgs.safeParse(args)
        if (!parsed.success) {
          return invalidArgs(parsed.error, '请用 text 简述线索，scope 选 global 或 delegation。')
        }
        const wantsCoreOrReplace = Boolean((parsed.data.tier && parsed.data.tier !== 'episodic') || parsed.data.replaces || parsed.data.topic_key)
        if (wantsCoreOrReplace) {
          if (turnTaint.rejectedCanonicalKeys.has(canonicalApprovalKey('remember', parsed.data))) {
            return '已拦截：用户已拒绝该操作，请勿重试。'
          }
          await store.prepareTextEmbedding(parsed.data.text, parsed.data.triggers)
          signal.throwIfAborted()
          const candidate: MemoryInputValue = {
            text: parsed.data.text,
            quote: parsed.data.quote?.trim() || parsed.data.text,
            source: 'user',
            sourceTurn: turn,
            scope: parsed.data.scope,
            ...(parsed.data.scope === 'delegation' ? { delegation: delegationId } : {}),
            tier: parsed.data.tier ?? 'core',
            topicKey: parsed.data.topic_key ?? undefined,
            supersedes: parsed.data.replaces ?? undefined,
            importance: parsed.data.importance ?? 5,
            triggers: parsed.data.triggers ?? undefined,
          }
          const superseding = store.previewSupersession(candidate)
          const targetRevisions = store.snapshotMemoryRevisions(superseding.map((m) => m.id))
          const safetyConflicts = store.findSafetyConflicts(candidate.text, {
            excludeIds: new Set(superseding.map((m) => m.id)),
            topicKey: candidate.topicKey ?? null,
          })
          return approval(
            turnTaint,
            { name: 'remember', input: candidate, targets: superseding, targetRevisions, safetyConflicts },
            '后台更新核心记忆：' + candidate.text,
            parsed.data,
          )
        }
        if (capped()) return limit
        await store.prepareTextEmbedding(parsed.data.text, parsed.data.triggers)
        signal.throwIfAborted()
        if (capped()) return limit
        const external = turnTaint.taintedByExternal
        const forcedOrigin = external ? ('external_untrusted' as const) : ('assistant_inferred' as const)
        const now = chatClock()
        const days = parsed.data.ttl_days ?? (external ? 30 : undefined)
        const importance = parsed.data.importance ?? (external?4:5)
        const res = store.consider(
          {
            text: parsed.data.text,
            quote: parsed.data.quote?.trim() || parsed.data.text,
            source: 'model',
            sourceTurn: turn,
            scope: parsed.data.scope,
            ...(parsed.data.scope === 'delegation' ? { delegation: delegationId } : {}),
            tier: 'episodic',
            origin: forcedOrigin,
            importance: external ? Math.min(importance, 6) : importance,
            triggers: parsed.data.triggers ?? undefined,
            validUntil: days ? now + days * 86_400_000 : undefined,
          },
          { origin: forcedOrigin },
        )
        if (res.status === 'stored') {
          stored++
          return `已沉淀至情景与外部线索（${forcedOrigin === 'external_untrusted' ? '外部线索' : '助手归纳'}）：${res.memory!.text}`
        }
        return `未记录线索：${res.reason ?? '已存在或受抑制'}`
      },
    }
  }

  function memoryTools(turn: string, turnTaint: TurnTaint): ConverseTool[] {
    const store = memory!
    const reply = resolveClarificationReply(db, turn)
    const turnQuestion = reply?.ownerText ?? (db.prepare('SELECT question FROM turns WHERE id=?').pluck().get(turn) as string | undefined)
    const optOut = memoryOptOut(reply?.scopeText ?? turnQuestion ?? '')
    function assess(input:z.infer<typeof RememberArgs>) {
      const quote = input.quote ?? ''
      const context = reply ? reply.quoteContext(quote) : turnQuestion
      if(reply && !context) return '已拦截：澄清卡片中的预设选项仅用于本次任务，不能作为个人记忆原话，没有记住。'
      if(optOut(quote,input.text,input.topic_key ?? undefined)) return '已拦截：用户本轮明确表示不要记录，没有记住。'
      const directContext = context ? directUserSentences(context).join('\n') : ''
      const verifiedDirect = Boolean(directContext && quote && verifyOwnerQuote(directContext, quote))
      const key = JSON.stringify([input.scope, input.text, input.topic_key ?? null, input.replaces ?? null])
      if (turnTaint.savedMemoryKeys.has(key)) return '本轮同一记忆已记录，无需重复写入。'
      const verified = verifiedDirect
        ? verifyOwnerStatement({
            ownerText: directContext,
            scopeText: reply?.scopeText ?? turnQuestion ?? directContext,
            text: input.text,
            quote,
            topicKey: input.topic_key,
            verifyOwnerQuote,
          })
        : ({ ok: false as const, reason: 'quote_not_found' })
      const resolvedText = verified.ok ? verified.text : input.text
      const resolvedTopicKey = verified.ok
        ? (resolvePersistedTopicKey(input.topic_key ?? verified.effectiveTopicKey ?? null, resolvedText, (input.tier ?? 'core') === 'core' && input.scope === 'global') ?? undefined)
        : (input.topic_key ?? undefined)
      let candidate: MemoryInputValue = {
        text: resolvedText, quote: verifiedDirect || reply ? quote : input.text,
        source: 'user', sourceTurn: turn, scope: input.scope,
        exchange: input.scope === 'exchange' ? turn : undefined,
        validUntil: input.ttl_days ? chatClock() + input.ttl_days * 86400000 : undefined,
        triggers: input.triggers ?? undefined, tier: input.tier ?? undefined,
        category: input.category ?? undefined,
        topicKey: resolvedTopicKey, supersedes: input.replaces ?? undefined,
        importance: input.importance ?? undefined,
      }
      let superseding = store.previewSupersession(candidate)
      const grounded = verified.ok
      const additiveAttachment = !turnTaint.taintedByExternal && !turnTaint.externalHistoryTainted &&
        turnTaint.hasAttachment && !input.replaces && !superseding.length && grounded
      const locked = turnTaint.isPrivilegedLocked() && !additiveAttachment
      const supersedingSafety = superseding.some((m) => m.tier === 'core' && m.origin === 'owner' && isSafetyConstraint(m.text, m.topicKey))
      const keyCollisions =
        !locked &&
        !supersedingSafety &&
        !input.replaces &&
        candidate.scope === 'global' &&
        (candidate.tier ?? 'core') === 'core'
          ? superseding.filter((m) => !store.isSameTurnGeneration(m.id, turn) && !isReservedIdentitySlot(m.topicKey, m.text))
          : []
      if (keyCollisions.length && input.allow_coexist) {
        candidate = { ...candidate, topicKey: undefined }
        superseding = store.previewSupersession(candidate)
      }
      const targetRevisions = store.snapshotMemoryRevisions(superseding.map((m) => m.id))
      const safetyConflicts: SafetyConflictRef[] =
        candidate.scope === 'global' && (candidate.tier ?? 'core') === 'core'
          ? store.findSafetyConflicts(candidate.text, {
              excludeIds: new Set(superseding.map((m) => m.id)),
              topicKey: candidate.topicKey ?? null,
            })
          : []
      const safetyEscalation =
        !locked &&
        candidate.scope === 'global' &&
        (candidate.tier ?? 'core') === 'core' &&
        (supersedingSafety || safetyConflicts.length > 0)
      if (!locked && !grounded) return '已拦截：记忆内容必须与引用的用户原话事实一致，没有记住。'
      if (!input.replaces && !store.canConsider(candidate, { preview: true }))
        return '已有相同记忆或该事实已被抑制，没有重复写入。'
      if (locked && input.tier === 'episodic' && !input.replaces && !input.topic_key) {
        if ([...turnTaint.savedMemoryKeys].filter(k => k.startsWith('external:')).length >= 3)
          return '已拦截：本轮外部线索已达三条。'
        const memory: MemoryInputValue = { ...candidate, quote: quote || input.text,
          source: 'model', origin: 'external_untrusted', importance: Math.min(input.importance ?? 4, 6) }
        return { key, memory, approve: false, safetyEscalation: false, superseding, targetRevisions: [], safetyConflicts: [] as SafetyConflictRef[], conflicts: [] as { id: string; text: string; topicKey: string | null }[] }
      }
      const conflicts =
        keyCollisions.length && !input.allow_coexist
          ? keyCollisions.map((m) => ({ id: m.id, text: m.text, topicKey: m.topicKey }))
          : !locked && !safetyEscalation && candidate.scope === 'global' && (candidate.tier ?? 'core') === 'core' &&
            !input.replaces && !input.allow_coexist && !superseding.length
            ? store.findConflictCandidates(input.text, input.category ?? undefined)
            : []
      return { key, memory: candidate, approve: locked || safetyEscalation, safetyEscalation, superseding, targetRevisions, safetyConflicts, conflicts }
    }
    return [
      {
        name: 'remember',
        invalidArgsHint: rememberArgsHint,
        async acceptsDelivery(args) {
          const parsed = RememberArgs.safeParse(args)
          if (!parsed.success) return false
          if (turnTaint.rejectedCanonicalKeys.has(canonicalApprovalKey('remember', parsed.data))) return false
          await store.prepareTextEmbedding(parsed.data.text,parsed.data.triggers)
          const decision = assess(parsed.data)
          if (typeof decision === 'string') return false
          if(decision.approve) return true
          if (!store.canConsider(decision.memory)) return false
          return decision.memory.origin === 'external_untrusted' ? 'fallback' : true
        },
        label: '记住',
        description:
          '用户明确要求你记住某件关于他自己的事（长期身份、偏好、约束或短期计划）时调用。quote 必须摘自用户本轮的原话，text 用一句话概括要记住的内容。稳定的身份与长期偏好默认记入核心画像（tier="core"，可附 topic_key 如 "residence_city"、"diet_coriander" 实现同主题原位更新）；短期事件或计划记入情景记忆（tier="episodic"，可附 ttl_days）。',
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', description: '要记住的内容，一句话' },
            quote: { type: 'string', description: '摘自用户本轮原话' },
            scope: {
              type: 'string',
              enum: ['global', 'exchange'],
              description: '关于用户本人的事实或偏好用 global；只针对眼前这一次交流的对象用 exchange',
            },
            tier: {
              type: 'string',
              enum: ['core', 'episodic'],
              description: '长期身份与稳定偏好填 core（默认），短期动态、近期计划或外部线索填 episodic',
            },
            category: {
              type: 'string',
              enum: ['travel', 'comms', 'schedule', 'diet', 'work', 'learning', 'lifestyle', 'device_home', 'other'],
              description: '可选记忆分类（不填时自动归类）',
            },
            topic_key: {
              type: 'string',
              description: '核心画像的主题键（如 residence_city、commute_mode），同主题新偏好会自动原位取代旧条目',
            },
            triggers: {
              type: 'array',
              items: { type: 'string' },
              description: '可选语义检索触发词（同义表达或关联提问场景）',
            },
            importance: { type: 'integer', minimum: 1, maximum: 10, description: '重要度 1..10，默认 5' },
            ttl_days: { type: 'integer', minimum: 1, maximum: 365, description: '短期计划的有效天数，到期自动归档' },
            replaces: {
              type: 'string',
              description: '用户更正或更新某条已有记忆时，填那条记忆的 id；旧记忆标为已取代并保留历史',
            },
            allow_coexist: {
              type: 'boolean',
              description: '当系统提示与现有核心记忆重叠、但确认两条偏好需要同时保留时设为 true',
            },
          },
          required: ['text', 'quote', 'scope'],
        },
        async execute(args, signal) {
          const parsed = RememberArgs.safeParse(args)
          if (!parsed.success) return rememberArgsHint
          if (turnTaint.rejectedCanonicalKeys.has(canonicalApprovalKey('remember', parsed.data))) {
            return '已拦截：用户已拒绝该操作，请勿重试。'
          }
          await store.prepareTextEmbedding(parsed.data.text,parsed.data.triggers)
          signal.throwIfAborted()
          const decision = assess(parsed.data)
          if (typeof decision === 'string') return decision
          if (decision.conflicts.length) {
            const list = decision.conflicts.map(c => `- id=${c.id}｜${c.text}`).join('\n')
            return `检测到可能与现有核心记忆重叠或冲突的条目，暂未写入：\n${list}\n如果这是更新/覆盖上述某条偏好，请重新调用 remember 并传入 replaces="<对应id>"；如果确实需要同时保留，请重新调用 remember 并传入 allow_coexist=true。`
          }
          if(decision.approve) return approval(turnTaint,{name:'remember',input:decision.memory,
            targets:decision.superseding,targetRevisions:decision.targetRevisions,safetyConflicts:decision.safetyConflicts},(decision.safetyEscalation?'确认修改安全/过敏记忆：':'记住 ')+decision.memory.text,parsed.data)
          const result = store.consider(decision.memory)
          if(result.status==='stored') {
            turnTaint.savedMemoryKeys.add(decision.key)
            if(decision.memory.origin==='external_untrusted') turnTaint.savedMemoryKeys.add('external:'+decision.key)
          }
          if (decision.memory.origin === 'external_untrusted') {
            if (result.status === 'stored') {
              return `本轮已接触外部不可信内容，禁止写入或覆盖用户核心画像；已将该信息隔离存入「外部参考线索」（episodic / external_untrusted）：${result.memory!.text}。用户原有的核心偏好保持不变。`
            }
            return `已拦截：本轮已接触外部不可信内容，禁止修改用户核心记忆（${result.reason ?? '已被抑制'}）。`
          }
          if (result.status === 'stored') {
            const saved = result.memory!
            const replaced = saved.supersedes ? store.list().find((m) => m.id === saved.supersedes) : undefined
            return `已记住（${saved.scope === 'global' ? '长期' : '仅当前交流'}）：${saved.text}。${replaced ? `原来的「${replaced.text}」已被取代，历史中保留。` : ''}用户可在「资料与记忆」查看、纠正或删除。`
          }
          return `没有记住：${result.reason}。`
        },
      },
      {
        name: 'forget_memory',
        invalidArgsHint: '记忆 id 无效。' + memoryIdHint,
        label: '忘记',
        description:
          '用户要求忘掉某条个人记忆时调用。id 取自系统提示中“有效的个人记忆”列出的 id；可能对应多条时先让用户确认。忘记后这条信息不再使用，也不会被自动重新写入。用户是在更正为新内容时，改用 remember 并填 replaces，不要先忘记再记住。',
        parameters: {
          type: 'object',
          properties: { id: { type: 'string', description: '记忆 id' } },
          required: ['id'],
        },
        async execute(args, signal) {
          const parsed = ForgetArgs.safeParse(args)
          if (!parsed.success) return '记忆 id 无效。' + memoryIdHint
          if (turnTaint.rejectedCanonicalKeys.has(canonicalApprovalKey('forget_memory', parsed.data))) {
            return '已拦截：用户已拒绝该操作，请勿重试。'
          }
          signal.throwIfAborted()
          const items = store.list()
          const item = items.find((m) => m.id === parsed.data.id)
          if (!item) return '找不到这条记忆。' + memoryIdHint
          if (turnTaint.isPrivilegedLocked() || (item.tier === 'core' && item.origin === 'owner' && isSafetyConstraint(item.text, item.topicKey))) {
            const targetRevision = store.snapshotMemoryRevisions([item.id])[0]?.contentRevision
            return approval(turnTaint, { name: 'forget_memory', id: item.id, target: item, targetRevision }, (turnTaint.isPrivilegedLocked() ? '忘记 ' : '确认忘记安全/过敏记忆：') + item.text, parsed.data)
          }
          if (reply && !reply.ownerText.trim())
            return '已拦截：澄清卡片中的预设选项仅用于本次任务，不能授权删除个人记忆。'
          return store.forget(parsed.data.id, turn)
            ? `已忘记：${item.text}。之后不会再使用，也不会被自动重新写入。`
            : '这条记忆已经忘记过了。'
        },
      },
    ]
  }

  function chatTools(
    controlTask: ControlTask,
    origin: string,
    memoryDisabled: boolean,
    topic = MAIN_TOPIC_ID,
    inputFiles?: readonly MediaRef[],
    turnTaint: TurnTaint = createTurnTaint(),
    unattended = false,
    observations?: ObservationLog,
    sources?: ParentSources,
    generation?: number,
  ): ConverseTool[] {
    const tools: ConverseTool[] = [
      ...workTools(topic, inputFiles, { turnId: origin, generation, unattended, sources, canSearchHistory: !memoryDisabled }, turnTaint, observations),
      ...delegationTools(controlTask, origin, turnTaint, sources),
      ...timers.timerTools(origin, turnTaint, generation),
      updateTool(origin, turnTaint),
    ]
    if (!memoryDisabled) tools.push(sessionSearchTool(runtime, origin, topic, turnTaint, sources))
    if (memory && !memoryDisabled) tools.push(...memoryTools(origin, turnTaint))
    tools.push({
      name: 'create_delegation',
      invalidArgsHint: '参数无效：请核对 title、instruction、schedule 和对应的时间字段。',
      label: '建立委托',
      description:
        '把一件事交给 Aide 在后台执行：可以立即开始（now）、在指定时间执行一次（at）、每天（daily）、每周（weekly）或每隔一段时间（interval）。只在用户要求你接手、或同意了你提议的委托时调用。委托立即生效，每次执行都能使用联网搜索、读取网页和用户授权的资料，用户可随时取消。用户要求在某个时间之前交付（例如“明早给我”）时用 now 立即开始，不要等到截止时间才开始；只有用户要求在某个时刻才做的事才用 at。为有日期的事建立周期委托时用 until 设结束时间，不要让它在那件事过后继续执行。instruction 写清每次要完成的工作、关注对象和输出格式，不要写时间描述。周期关注会自动记录本轮成功的网页观察。无实质新变化时后台自动静默（NO_REPLY），除非用户明确要求每次都收空报告，否则不要在 instruction 或 acceptance 中添加“没有新增就写今日无新增”等要求。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '简短名称' },
          instruction: { type: 'string', description: '每次执行要完成的工作' },
          acceptance: { type: 'string', description: '怎样算完成，例如必须附来源链接、列出缺口' },
          schedule: { type: 'string', enum: ['now', 'at', 'daily', 'weekly', 'interval', 'every'] },
          time_of_day: { type: 'string', description: 'daily/weekly 的执行时刻，HH:MM' },
          weekdays: {
            type: 'array',
            items: { type: 'integer', minimum: 0, maximum: 6 },
            description: 'weekly 的星期，0 为周日',
          },
          at: { type: 'string', description: 'at 的执行时间，ISO 8601 并带时区偏移' },
          every_minutes: { type: 'integer', minimum: 15, description: 'interval 的间隔分钟数' },
          timezone: { type: 'string', description: 'IANA 时区，默认 Asia/Shanghai' },
          until: {
            type: 'string',
            description:
              '周期委托（daily/weekly/interval）的结束时间，ISO 8601 并带时区偏移；过后不再执行。为有日期的事（例如搬家、某天截止的事）建立周期委托时设到那件事结束',
          },
        },
        required: ['title', 'instruction', 'schedule'],
      },
      async execute(args) {
        const parsed = DelegationArgs.safeParse(args)
        if (!parsed.success) return invalidArgs(parsed.error, '请核对 title、instruction、schedule 和对应的时间字段。')
        const tainted = turnTaint.isPrivilegedLocked()
        const now = chatClock()
        const raw = planFor(parsed.data, now)
        if (typeof raw === 'string') return '计划无效：' + raw
        const plan = SchedulePlan.safeParse(raw)
        if (!plan.success) return '计划无效：' + plan.error.issues.map((i) => i.message).join('；')
        const recurring = isRecurringPlan(plan.data)
        const initialObservation = recurring ? observations?.snapshot() : null
        const terms = Terms.parse(cleanTerms({
          goal: parsed.data.title,
          source: '联网搜索与已授权资料',
          budget: 0,
          deliverable: parsed.data.instruction,
          acceptance: parsed.data.acceptance ?? '引用外部信息附原始链接，找不到可靠依据时如实说明缺口。',
          stop: '用户取消或停止后续执行时停止。',
        }))
        if (tainted) return approval(turnTaint,{name:'create_delegation',terms,plan:plan.data,initialObservation},'建立委托 '+terms.goal,parsed.data)
        const created = delegations.createScheduled(origin, terms, plan.data, now, { tainted, initialObservation })
        if (!created) return '创建失败：本轮已建立过委托，或计划时间无效。请先用 list_delegations 查重，再核对计划时间和时区。'
        const when = new Date(created.nextRun).toLocaleString('zh-CN', { timeZone: plan.data.timezone })
        const receipt = !recurring ? '' : initialObservation
          ? '已记录本轮观察内容作为初始基准，后续按约定提醒。'
          : '本轮没有可记录的初始基准，首次检查默认交付快照，未达到提醒条件时可保持静默。'
        return parsed.data.schedule === 'now'
          ? `已建立并开始在后台执行：${parsed.data.title}。完成后会告诉你。`
          : `已建立并生效：${parsed.data.title}，下次执行时间 ${when}（${plan.data.timezone}）${plan.data.expiresAt && plan.data.kind !== 'at' ? `，到 ${shortDateTime(plan.data.expiresAt, plan.data.timezone)} 为止` : ''}。${receipt}`
      },
    })
    return tools
  }

  return { chatTools, backgroundMemoryTool, timers }
}

type ControlTask = (id: string, action: z.infer<typeof ControlArgs>['action'], now?:number, after?:VoidFunction[]) => number | null
export type ActionTools = ReturnType<typeof openActionTools>
