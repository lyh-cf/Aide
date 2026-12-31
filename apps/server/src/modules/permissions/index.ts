import { createHash } from 'node:crypto'
import {
  DEFAULT_ALLOW_EXCEPTIONS,
  DEFAULT_BLOCK_RULES,
  buildClassifierSystemPrompt,
  runTwoStageClassifier,
  type ClassifierEvaluator,
  type ClassifierModelConfig,
  type ClassifierOutcome,
  type ClassifierPolicySlots,
  type ClassifierRequest,
  type ClassifierVerdict,
} from './classifier.js'
import {
  projectClassifierTranscript,
  projectClassifierTranscriptDetailed,
  type BrowserActionTarget,
  type ClassifierHistoryMessage,
  type ClassifierToolCallRecord,
  type ProjectedClassifierTranscript,
  type SandboxActionTarget,
} from './transcript.js'
import { openCredentialVault, type CredentialSlotSummary, type CredentialVault } from './vault.js'

export {
  DEFAULT_ALLOW_EXCEPTIONS,
  DEFAULT_BLOCK_RULES,
  buildClassifierSystemPrompt,
  openCredentialVault,
  projectClassifierTranscript,
  projectClassifierTranscriptDetailed,
  runTwoStageClassifier,
  type BrowserActionTarget,
  type ClassifierEvaluator,
  type ClassifierHistoryMessage,
  type ClassifierModelConfig,
  type ClassifierOutcome,
  type ClassifierPolicySlots,
  type ClassifierRequest,
  type ClassifierToolCallRecord,
  type ClassifierVerdict,
  type CredentialSlotSummary,
  type CredentialVault,
  type ProjectedClassifierTranscript,
  type SandboxActionTarget,
}

export type PermissionTier = 1 | 2 | 3

export type SandboxEgressMode = 'none' | 'allowlist' | 'public'

export type SandboxEgressPolicy = {
  mode: SandboxEgressMode
  allowedHosts?: readonly string[]
}

export type ExtraToolPermissionSpec = {
  permissionTier?: PermissionTier
  irreversible?: boolean
  externalComm?: boolean
}

export type PermissionTrace = {
  toolName: string
  tier: PermissionTier
  decision: 'allow' | 'deny' | 'defer'
  reason: string
  stage?: 1 | 2
  classifierCalled: boolean
  stage1Flagged?: boolean
  stage1Ms?: number
  stage2Ms?: number
  stage1Usage?: ClassifierOutcome['stage1Usage']
  stage2Usage?: ClassifierOutcome['stage2Usage']
  consecutiveDenials: number
  totalDenials: number
}

export type PermissionConfig = {
  mode?: 'auto' | 'strict'
  trustedDomains?: readonly string[]
  classifierModel?: ClassifierModelConfig | null
  blockRules?: readonly string[]
  allowExceptions?: readonly string[]
  evaluateClassifier?: ClassifierEvaluator
  onDecision?: (trace: PermissionTrace) => void
}

export type PermissionEvaluateInput = {
  toolName: string
  args: Record<string, unknown>
  background: boolean
  tainted: boolean
  sessionId: string
  history: readonly ClassifierHistoryMessage[]
  prompt: string
  priorToolCalls: readonly ClassifierToolCallRecord[]
  approvedCanonicalKeys: ReadonlySet<string>
  rejectedCanonicalKeys: ReadonlySet<string>
  extraToolSpec?: ExtraToolPermissionSpec
  browserTarget?: BrowserActionTarget | null
  sandboxTarget?: SandboxActionTarget | null
  modelConfig?: ClassifierModelConfig | null
  forbiddenSecrets?: readonly string[]
  signal?: AbortSignal
}

export type PermissionOutcome =
  | { decision: 'allow'; tier: PermissionTier; reason: string; stage?: 1 | 2 }
  | { decision: 'deny'; tier: 3; reason: string; consecutiveDenials: number; totalDenials: number }
  | {
      decision: 'defer'
      tier: 3
      canonicalKey: string
      summary: string
      reason: string
      uiPayload: Record<string, unknown>
      command: { name: 'tool_approval'; toolName: string; args: Record<string, unknown> }
    }

const TIER1_READ_TOOLS = new Set([
  'web_search',
  'fetch_page',
  'memory_search',
  'memory_read',
  'list_library',
  'file_read',
  'inspect_media',
  'view_media',
  'list_delegations',
  'list_timers',
  'session_search',
  'task_progress_read',
  'reported_check',
  'notify_user',
  'ask_user',
])

const TIER2_LOCAL_GATED_TOOLS = new Set([
  'create_artifact',
  'update_artifact',
  'task_progress_update',
  'mark_reported',
  'remember',
  'forget_memory',
  'create_delegation',
  'update_delegation',
  'control_delegation',
  'set_followup_timer',
  'cancel_timer',
])

const BROWSER_READ_ACTIONS = new Set([
  'open',
  'snapshot',
  'scroll',
  'screenshot',
  'wait',
  'extract',
  'request_human_takeover',
])

const BROWSER_NAV_KEYS = /^(Escape|Tab|Arrow(Left|Right|Up|Down)|Page(Up|Down)|Home|End)$/

const MAX_CONSECUTIVE_DENIALS = 3
const MAX_TOTAL_DENIALS = 20

export function normalizeHost(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
}

export function normalizeAllowedHosts(hosts?: readonly string[]): string[] {
  if (!hosts?.length) return []
  const unique = new Set<string>()
  for (const raw of hosts) {
    const clean = normalizeHost(raw)
    if (clean && /^[a-z0-9.-]+$/.test(clean) && !clean.startsWith('.') && !clean.endsWith('.')) {
      unique.add(clean)
    }
  }
  return [...unique]
}

export function isHostInAllowlist(host: string, allowlist: readonly string[]): boolean {
  const normalized = normalizeHost(host)
  if (!normalized) return false
  return allowlist.some((raw) => {
    const allowed = normalizeHost(raw)
    if (!allowed) return false
    return normalized === allowed || normalized.endsWith('.' + allowed)
  })
}

export function resolveSandboxEgressPolicy(input: {
  requestedEgress?: SandboxEgressMode | null
  requestedHosts?: readonly string[] | null
  tainted: boolean
  hasInputs: boolean
  trustedDomains?: readonly string[]
}): SandboxEgressPolicy {
  const trusted = normalizeAllowedHosts(input.trustedDomains)
  if (input.requestedEgress === 'none') return { mode: 'none' }
  if (input.requestedEgress === 'allowlist') {
    const hosts = normalizeAllowedHosts(input.requestedHosts ?? trusted)
    return hosts.length ? { mode: 'allowlist', allowedHosts: hosts } : { mode: 'none' }
  }
  if (input.requestedEgress === 'public') return { mode: 'public' }
  // Least-privilege default: sandbox runs offline ('none') unless network egress is explicitly requested.
  return { mode: 'none' }
}

export function canonicalPermissionKey(toolName: string, args: Record<string, unknown>): string {
  return createHash('sha256')
    .update(
      JSON.stringify(['tool_approval', { toolName, args }], (_, value) =>
        value && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
          : value,
      ),
    )
    .digest('hex')
}

export function classifyToolTier(input: {
  toolName: string
  args: Record<string, unknown>
  tainted: boolean
  extraToolSpec?: ExtraToolPermissionSpec
  sandboxTarget?: SandboxActionTarget | null
}): PermissionTier {
  if (TIER1_READ_TOOLS.has(input.toolName)) return 1
  if (TIER2_LOCAL_GATED_TOOLS.has(input.toolName)) return 2
  if (input.toolName === 'browser') {
    const action = String(input.args.action ?? '')
    if (BROWSER_READ_ACTIONS.has(action)) return 1
    if (action === 'press') {
      const key = String(input.args.key ?? input.args.text ?? '')
      if (BROWSER_NAV_KEYS.test(key)) return 1
    }
    return 3
  }
  if (input.toolName === 'sandbox_exec') {
    const mode = input.sandboxTarget?.egressMode ?? 'none'
    // Network-isolated local sandbox analysis runs at Tier 2 with zero classifier latency.
    if (mode === 'none') return 2
    return 3
  }
  // Extra / MCP tools default to Tier 3 unless explicitly marked Tier 1/2 and untainted.
  if (input.extraToolSpec?.irreversible || input.extraToolSpec?.externalComm) return 3
  if (!input.tainted && input.extraToolSpec?.permissionTier && input.extraToolSpec.permissionTier < 3) {
    return input.extraToolSpec.permissionTier
  }
  return 3
}

function summarizePendingAction(input: PermissionEvaluateInput): string {
  if (input.toolName === 'browser') {
    const act = String(input.args.action ?? '')
    const label = input.browserTarget?.label ? `「${input.browserTarget.label.slice(0, 40)}」` : ''
    const host = input.browserTarget?.url ? URL.parse(input.browserTarget.url)?.host ?? '' : ''
    return `受控浏览器 ${act}${label}${host ? `（${host}）` : ''}`
  }
  if (input.toolName === 'sandbox_exec') {
    const mode = input.sandboxTarget?.egressMode ?? 'public'
    const hosts = input.sandboxTarget?.allowedHosts?.length ? ` [${input.sandboxTarget.allowedHosts.join(', ')}]` : ''
    return `沙盒联网执行（egress=${mode}${hosts}）`
  }
  return `外部工具 ${input.toolName}`
}

function previewArgsForUi(args: Record<string, unknown>, depth = 0): Record<string, unknown> {
  if (depth > 4) return {}
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string') {
      out[k] = v.length > 600 ? v.slice(0, 600) + '...[truncated]' : v
    } else if (Array.isArray(v)) {
      out[k] = v.slice(0, 12).map((item) =>
        typeof item === 'string' && item.length > 200 ? item.slice(0, 200) + '...[truncated]' : item,
      )
    } else if (v && typeof v === 'object') {
      out[k] = previewArgsForUi(v as Record<string, unknown>, depth + 1)
    } else {
      out[k] = v
    }
  }
  return out
}

const MAX_DEFER_COMMAND_BYTES = 60_000

export function openPermissionEngine(config: PermissionConfig = {}) {
  const mode = config.mode ?? 'auto'
  const trustedDomains = normalizeAllowedHosts(config.trustedDomains)
  const slots: ClassifierPolicySlots = {
    trustedDomains,
    blockRules: config.blockRules,
    allowExceptions: config.allowExceptions,
  }
  const evaluator: ClassifierEvaluator = config.evaluateClassifier ?? runTwoStageClassifier

  function createRunGuard(initial?: { consecutiveDenials?: number; totalDenials?: number }) {
    let consecutiveDenials = initial?.consecutiveDenials ?? 0
    let totalDenials = initial?.totalDenials ?? 0

    function emit(trace: PermissionTrace) {
      try {
        config.onDecision?.(trace)
      } catch {}
    }

    function makeDefer(input: PermissionEvaluateInput, canonicalKey: string, reason: string, extra?: Partial<PermissionTrace>): PermissionOutcome {
      const command = { name: 'tool_approval' as const, toolName: input.toolName, args: input.args }
      if (Buffer.byteLength(JSON.stringify(command), 'utf8') > MAX_DEFER_COMMAND_BYTES) {
        consecutiveDenials++
        totalDenials++
        const oversizedReason = '待确认的工具参数超过 60 KiB 安全上限，请拆分为较小步骤或改用离线沙盒脚本。'
        emit({
          toolName: input.toolName,
          tier: 3,
          decision: 'deny',
          reason: oversizedReason,
          classifierCalled: Boolean(extra?.classifierCalled),
          stage: extra?.stage,
          consecutiveDenials,
          totalDenials,
        })
        return { decision: 'deny', tier: 3, reason: oversizedReason, consecutiveDenials, totalDenials }
      }
      const summary = `${summarizePendingAction(input)}：${reason}`.slice(0, 180)
      const uiPayload: Record<string, unknown> = {
        toolName: input.toolName,
        args: previewArgsForUi(input.args),
        reason,
        ...(input.browserTarget ? { browserTarget: input.browserTarget } : {}),
        ...(input.sandboxTarget ? { sandboxTarget: input.sandboxTarget } : {}),
      }
      emit({
        toolName: input.toolName,
        tier: 3,
        decision: 'defer',
        reason,
        classifierCalled: Boolean(extra?.classifierCalled),
        stage: extra?.stage,
        stage1Flagged: extra?.stage1Flagged,
        stage1Ms: extra?.stage1Ms,
        stage2Ms: extra?.stage2Ms,
        stage1Usage: extra?.stage1Usage,
        stage2Usage: extra?.stage2Usage,
        consecutiveDenials,
        totalDenials,
      })
      return {
        decision: 'defer',
        tier: 3,
        canonicalKey,
        summary,
        reason,
        uiPayload,
        command,
      }
    }

    async function evaluate(input: PermissionEvaluateInput): Promise<PermissionOutcome> {
      const tier = classifyToolTier(input)
      if (tier < 3) {
        consecutiveDenials = 0
        emit({
          toolName: input.toolName,
          tier,
          decision: 'allow',
          reason: tier === 1 ? 'Tier 1 只读工具直接放行。' : 'Tier 2 本地受控工具直接放行。',
          classifierCalled: false,
          consecutiveDenials,
          totalDenials,
        })
        return { decision: 'allow', tier, reason: tier === 1 ? 'tier1_allow' : 'tier2_allow' }
      }

      const canonicalKey = canonicalPermissionKey(input.toolName, input.args)
      if (input.rejectedCanonicalKeys.has(canonicalKey)) {
        const reason = '用户已拒绝该操作，请勿重试。'
        emit({
          toolName: input.toolName,
          tier: 3,
          decision: 'deny',
          reason,
          classifierCalled: false,
          consecutiveDenials,
          totalDenials,
        })
        return { decision: 'deny', tier: 3, reason, consecutiveDenials, totalDenials }
      }
      if (input.approvedCanonicalKeys.has(canonicalKey)) {
        consecutiveDenials = 0
        emit({
          toolName: input.toolName,
          tier: 3,
          decision: 'allow',
          reason: '已由用户人工确认批准。',
          classifierCalled: false,
          consecutiveDenials,
          totalDenials,
        })
        return { decision: 'allow', tier: 3, reason: 'human_approved' }
      }

      // Hard non-regex structural guard: never type into HTML password inputs.
      if (input.toolName === 'browser' && input.browserTarget?.inputType === 'password') {
        consecutiveDenials++
        totalDenials++
        const reason = '禁止代理向密码输入框填写内容，请改用受控浏览器人工接管完成登录。'
        emit({
          toolName: input.toolName,
          tier: 3,
          decision: 'deny',
          reason,
          classifierCalled: false,
          consecutiveDenials,
          totalDenials,
        })
        return { decision: 'deny', tier: 3, reason, consecutiveDenials, totalDenials }
      }

      // Monotonic security locks: these high-impact boundaries NEVER downgrade below human defer.
      if (input.extraToolSpec?.irreversible || input.extraToolSpec?.externalComm) {
        return makeDefer(input, canonicalKey, '不可逆或对外通信的扩展工具操作必须经人工确认。')
      }
      if (input.toolName === 'sandbox_exec' && input.sandboxTarget) {
        const { egressMode, allowedHosts, hasInputs } = input.sandboxTarget
        if (egressMode === 'public' && (input.tainted || hasInputs)) {
          return makeDefer(input, canonicalKey, '受外部内容污染或挂载资料库时申请公网出站，必须经人工确认。')
        }
        if (egressMode === 'allowlist') {
          const untrusted = allowedHosts.filter((host) => !isHostInAllowlist(host, trustedDomains))
          if (untrusted.length > 0) {
            return makeDefer(input, canonicalKey, `沙盒申请访问未列入受信任白名单的域名（${untrusted.join(', ')}），需人工确认。`)
          }
        }
      }
      if (mode === 'strict') {
        return makeDefer(input, canonicalKey, '严格审批模式要求人工确认高风险工具调用。')
      }

      const activeModel = config.classifierModel ?? input.modelConfig
      if (!activeModel && !config.evaluateClassifier) {
        return makeDefer(input, canonicalKey, '未配置自动权限分类器模型，已默认转人工确认。')
      }

      const projected = projectClassifierTranscriptDetailed({
        history: input.history,
        prompt: input.prompt,
        priorToolCalls: input.priorToolCalls,
        currentCall: { toolName: input.toolName, args: input.args },
        background: input.background,
        tainted: input.tainted,
        browserTarget: input.browserTarget,
        sandboxTarget: input.sandboxTarget,
        forbiddenSecrets: input.forbiddenSecrets,
      })
      if (projected.currentCallTruncated) {
        return makeDefer(input, canonicalKey, '待审工具参数过长，分类器无法完整审阅全部载荷，已转人工确认。')
      }

      const outcome = await evaluator({
        transcript: projected.transcript,
        slots,
        config: activeModel ?? { model: 'custom', key: 'custom', base: 'http://localhost' },
        sessionId: `perm-${input.sessionId}`,
        forbiddenSecrets: input.forbiddenSecrets,
        signal: input.signal,
      })

      if (outcome.verdict === 'allow') {
        consecutiveDenials = 0
        emit({
          toolName: input.toolName,
          tier: 3,
          decision: 'allow',
          reason: outcome.reason,
          stage: outcome.stage,
          classifierCalled: true,
          stage1Flagged: outcome.stage1Flagged,
          stage1Ms: outcome.stage1Ms,
          stage2Ms: outcome.stage2Ms,
          stage1Usage: outcome.stage1Usage,
          stage2Usage: outcome.stage2Usage,
          consecutiveDenials,
          totalDenials,
        })
        return { decision: 'allow', tier: 3, reason: outcome.reason, stage: outcome.stage }
      }

      if (outcome.verdict === 'defer') {
        return makeDefer(input, canonicalKey, outcome.reason, {
          classifierCalled: true,
          stage: outcome.stage,
          stage1Flagged: outcome.stage1Flagged,
          stage1Ms: outcome.stage1Ms,
          stage2Ms: outcome.stage2Ms,
          stage1Usage: outcome.stage1Usage,
          stage2Usage: outcome.stage2Usage,
        })
      }

      // Deny-and-continue with Anthropic's 3-consecutive / 20-total denial backstop escalating to human defer.
      consecutiveDenials++
      totalDenials++
      if (consecutiveDenials >= MAX_CONSECUTIVE_DENIALS || totalDenials >= MAX_TOTAL_DENIALS) {
        return makeDefer(
          input,
          canonicalKey,
          `自动权限分类器已累计拦截 ${totalDenials} 次（连续 ${consecutiveDenials} 次），已熔断转人工确认：${outcome.reason}`,
          {
            classifierCalled: true,
            stage: outcome.stage,
            stage1Flagged: outcome.stage1Flagged,
            stage1Ms: outcome.stage1Ms,
            stage2Ms: outcome.stage2Ms,
            stage1Usage: outcome.stage1Usage,
            stage2Usage: outcome.stage2Usage,
          },
        )
      }

      emit({
        toolName: input.toolName,
        tier: 3,
        decision: 'deny',
        reason: outcome.reason,
        stage: outcome.stage,
        classifierCalled: true,
        stage1Flagged: outcome.stage1Flagged,
        stage1Ms: outcome.stage1Ms,
        stage2Ms: outcome.stage2Ms,
        stage1Usage: outcome.stage1Usage,
        stage2Usage: outcome.stage2Usage,
        consecutiveDenials,
        totalDenials,
      })
      return {
        decision: 'deny',
        tier: 3,
        reason: `已拦截（Auto Mode）：${outcome.reason} 请改用更安全的方式完成任务，勿绕过此限制。`,
        consecutiveDenials,
        totalDenials,
      }
    }

    return {
      evaluate,
      counters: () => ({ consecutiveDenials, totalDenials }),
    }
  }

  return {
    createRunGuard,
    trustedDomains,
    mode,
  }
}

export type PermissionEngine = ReturnType<typeof openPermissionEngine>
