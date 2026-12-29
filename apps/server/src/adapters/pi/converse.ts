import { safeSessionText } from '../../modules/session-log/index.js'
import type { LiveDraft } from '@aide/contracts'
import { runAgentLoop, runAgentLoopContinue, type AgentEvent, type AgentMessage, type AgentTool } from '@earendil-works/pi-agent-core'
import { validateToolArguments, type ToolCall } from '@earendil-works/pi-ai'
import type { Schema } from '@earendil-works/pi-schema'
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions'
import { assertSafeModelText, containsSecret, SECRET_TRIPWIRE, SECRET_UNAVAILABLE } from '../../inference-guard.js'
import { recognizeImagePart } from '../../modules/attachments/index.js'
import { providerRound } from './provider-retry.js'
import { isVisionUnsupportedError } from './failure.js'
import { markHistoryBoundary, requestUsage, type ConverseUsage } from './prompt-cache.js'
import { MAX_OUTPUT_TOKENS, piModel, PiCacheFork } from './text-completion.js'
import type { AssistantMessage, Context, ImageContent } from '@earendil-works/pi-ai'

export { completeTextViaPi, completeForkedTextViaPi, type PiCacheFork } from './text-completion.js'
export type { ConverseUsage }

/** 一次模型请求的结果，usage 中 input 不含缓存读取和写入。 */
export type ModelResult = {
  output: ReturnType<typeof replyOf>
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number }
  stopReason: string
  error?: string
  firstTokenAt?: number
}

/** 观测一次回答：每次模型请求、每次工具执行各开一条记录，返回结束该记录的函数；实现方不得抛错。 */
export type ConverseTrace = {
  call: (request: { model: string; messages: () => ReturnType<typeof chatMessages> }) => (result: ModelResult) => void
  tool: (call: { id: string; name: string; args: unknown }) => (result: { output: string; error: boolean }) => void
}

function textOf(content: unknown) {
  if (typeof content === 'string') return content
  return Array.isArray(content) ? content.map((c) => (c?.type === 'text' ? c.text : '')).join('') : ''
}

const denied = (text: string) => /^已拦截[：:]/u.test(text)

function checkToolCall(id: string, name: string, secrets: readonly string[], args?: unknown) {
  assertSafeModelText(id, secrets)
  assertSafeModelText(name, secrets)
  if (args === undefined) return
  const serialized = JSON.stringify(args)
  assertSafeModelText(serialized, secrets.filter(s => s.length >= 8).map(s => JSON.stringify(s).slice(1, -1)))
}

/** 把发给模型的上下文转成 OpenAI 格式的聊天消息，工具调用与结果用同一个 id 对应。 */
export function chatMessages(context: Context) {
  const out: Record<string, unknown>[] = context.systemPrompt ? [{ role: 'system', content: context.systemPrompt }] : []
  for (const message of context.messages) {
    if (message.role === 'assistant') out.push(replyOf(message))
    else if (message.role === 'toolResult')
      out.push({ role: 'tool', tool_call_id: message.toolCallId, content: textOf(message.content) })
    // Pi 用空正文的系统消息声明工具变化，不是给模型的文字
    else if (message.role !== 'system' || textOf(message.content))
      out.push({ role: message.role, content: textOf(message.content) })
  }
  return out
}

/** 模型的一次回复：正文、思考与请求的工具调用。 */
export function replyOf(message: AssistantMessage) {
  const thinking = message.content.map((c) => (c.type === 'thinking' ? c.thinking : '')).join('')
  const calls = message.content.flatMap((c) =>
    c.type === 'toolCall'
      ? [{ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } }]
      : [],
  )
  return {
    role: 'assistant',
    content: textOf(message.content),
    ...(thinking ? { thinking } : {}),
    ...(calls.length ? { tool_calls: calls } : {}),
  }
}

/** 把 Pi 的事件接到观测记录上：请求开始时调用 begin，回复结束、工具开始与结束时各记一笔。 */
export function traceEvents(trace: ConverseTrace | undefined) {
  let call: ((result: ModelResult) => void) | null = null
  let firstTokenAt: number | undefined
  const tools = new Map<string, (result: { output: string; error: boolean }) => void>()
  return {
    begin(model: string, context: Context) {
      if (!trace) return
      call?.({ output: { role: 'assistant', content: '' }, stopReason: 'aborted', error: '请求被新的请求取代' })
      call = trace.call({ model, messages: () => chatMessages(context) })
      firstTokenAt = undefined
    },
    on(event: AgentEvent, usage?: ConverseUsage) {
      if (!trace) return
      if (event.type === 'message_update' && event.message.role === 'assistant') firstTokenAt ??= Date.now()
      if (event.type === 'message_end' && event.message.role === 'assistant' && call) {
        const message = event.message
        call({
          output: replyOf(message),
          ...(message.stopReason === 'error' ? {} : { usage: usage ?? message.usage }),
          stopReason: message.stopReason,
          ...(message.errorMessage ? { error: message.errorMessage } : {}),
          ...(firstTokenAt ? { firstTokenAt } : {}),
        })
        call = null
      }
      if (event.type === 'tool_execution_start')
        tools.set(event.toolCallId, trace.tool({ id: event.toolCallId, name: event.toolName, args: event.args }))
      if (event.type === 'tool_execution_end') {
        const output = textOf(event.result?.content)
        tools.get(event.toolCallId)?.({ output, error: event.isError || denied(output) })
        tools.delete(event.toolCallId)
      }
    },
    /** 循环结束时仍未结束的请求与工具记为中止。 */
    close() {
      call?.({ output: { role: 'assistant', content: '' }, stopReason: 'aborted', error: '请求未完成' })
      call = null
      for (const end of tools.values()) end({ output: '', error: true })
      tools.clear()
    },
  }
}

export type ConverseImage = {
  data: string
  mimeType?: 'image/jpeg' | 'image/png' | 'image/webp'
}

export type ConverseToolResult = {
  text: string
  image?: ConverseImage
  defer?: ConverseDeferRequest
  terminate?: boolean
  recoveryReceipt?: string
}

export type ConverseDraft = LiveDraft

export type ConverseRoundStep = Pick<ConverseDraft, 'round' | 'thinking' | 'thinkingMs'> & {
  narration: string
  toolCallIds: string[]
}

export type ToolAuthorization = {
  toolName: string
  toolCallId: string
  args: Record<string, unknown>
  batchToolNames: string[]
  round: number
  phase: 'work' | 'delivery' | 'final'
}

type DeliveryDecision = boolean | 'fallback'

export type ConverseTool = {
  name: string
  label: string
  description: string
  parameters: Record<string, unknown>
  invalidArgsHint?: string
  acceptsDelivery?: (args: Record<string, unknown>, signal?: AbortSignal) => DeliveryDecision | Promise<DeliveryDecision>
  execute: (args: Record<string, unknown>, signal: AbortSignal) => Promise<string | FitResult | ConverseToolResult>
}

export type ConverseHistoryMessage = {
  role: 'user' | 'assistant'
  content: string
  image?: ConverseImage
  media?: { id: string; ocr?: string }
}

type SessionEvent = { round: number; tainted: boolean } & (
  | { kind: 'assistant_tool_call'; ordinal: number; toolCallId: string; toolName: string
      args: unknown; authorized: boolean; blockReason?: string }
  | { kind: 'tool_result'; ordinal: number; toolCallId: string; toolName: string; text: string; isError: boolean }
  | { kind: 'assistant_final'; text: string }
)

// Only traverse declared properties. Never serialize model configuration, unknown fields or image parts.
function safeArgs(value: unknown, schema: unknown, secrets: readonly string[], depth = 0): unknown {
  if (depth > 12 || !schema || typeof schema !== 'object') return undefined
  const shape = schema as { items?: unknown; properties?: Record<string, unknown> }
  if (Array.isArray(value)) return value.map(item => safeArgs(item, shape.items, secrets, depth + 1))
  if (!value || typeof value !== 'object') return typeof value === 'string' ? safeSessionText(value, secrets) : value
  const args = value as Record<string, unknown>
  return Object.fromEntries(Object.entries(shape.properties ?? {}).flatMap(([key, prop]) => {
    if (!Object.hasOwn(args, key) || /secret|token|cookie|password|credential|authorization|api_?key|base64|jpeg|screenshot|^data$/i.test(key))
      return []
    return [[key, safeArgs(args[key], prop, secrets, depth + 1)]]
  }))
}

export type ConverseTask = {
  resumeFrom?: Resume
  priorLoop?: Pick<Resume,"phase"|"pendingSteer"|"remainingSoftMs"|"requests"|"workRounds"|"deniedRounds"|"round">
  onSessionEvent?: (event: SessionEvent) => void
  isTainted?: () => boolean
  takeSessionToolText?: () => string | undefined
  system: string
  forbiddenSecrets?: readonly string[]
  sessionId?: string
  clock?: () => number
  onCacheFork?: (parent: PiCacheFork) => void
  history: ConverseHistoryMessage[]
  prompt: string
  jpeg?: string
  image?: ConverseImage
  disableVision?: boolean
  onVisionDowngraded?: () => void
  quarantineMedia?: (id: string) => void
  downgradeImagePart?: (imagePart: ImageContent) => Promise<string>
  tools: ConverseTool[]
  reportTools?: readonly string[]
  config: { model: string; key: string; base: string }
  signal: AbortSignal
  limits?: { maxTurns: number; softMs: number }
  toolBudgetChars?: number
  onText?: (delta: string) => void
  onDraft?: (draft: ConverseDraft | null) => void
  onRoundStep?: (step: ConverseRoundStep) => void
  onRoundEnd?: () => void
  authorizeToolCall?: (info: ToolAuthorization) => { block: true; reason: string } | undefined
  onTool: (event: { id: string; tool: string; args: unknown; status: 'running' | 'done' | 'error' }) => void
  onUsage?: (usage: ConverseUsage) => void
  trace?: ConverseTrace
}

import {
  TOOL_RESULT_BUDGET, applyImmutableToolProjection, clearOldToolResults, collectFrozenToolMeta, downgradeUserImages,
  enforceResumeFirstPacketBudget, ensureImagesRecognized, hasMessageImage, resolveTurnToolBudgetChars,
  seedResumeProjection, type FitResult, type ToolProjectionOptions,
} from './tool-budget.js'
export { TOOL_RESULT_BUDGET, applyImmutableToolProjection, clearOldToolResults, resolveTurnToolBudgetChars }
import { projectedHash, continuation, wireHash, type Resume, type CapturedDefer, type ConverseDeferRequest } from './deferred-replay.js'
const emptyUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

function checkContext(context: Context, secrets: readonly string[]) {
  if (!secrets.length) return
  assertSafeModelText(context.systemPrompt ?? '', secrets)
  for (const message of context.messages) {
    assertSafeModelText(textOf(message.content), secrets)
    if (message.role === 'toolResult') checkToolCall(message.toolCallId, message.toolName, secrets)
    if (message.role === 'assistant') {
      for (const part of message.content) {
        if (part.type === 'thinking') assertSafeModelText(part.thinking, secrets)
        if (part.type === 'toolCall') checkToolCall(part.id, part.name, secrets, part.arguments)
      }
    }
  }
}

export type ConverseResult = {
  text: string
  deferred?: CapturedDefer
  actualWirePrefixHash?: string
  stopReason: 'deferred' | 'stop' | 'length' | 'toolUse' | 'aborted'
}

const DELIVERY_TOOLS = new Set(['create_artifact', 'update_artifact', 'remember', 'notify_user'])
const budgetDenied = '采集阶段工具配额已满，收尾仅允许一份产物、一次记忆和一次提醒判断，未执行该调用。'

export async function converse(task: ConverseTask) {
  return (await converseResult(task)).text
}

export async function converseResult(task: ConverseTask): Promise<ConverseResult> {
  const resume = task.resumeFrom, prior = resume ?? task.priorLoop
  let suspended: CapturedDefer | null = null
  let actualWirePrefixHash: string | undefined
  let batch: ToolCall[] = []
  let lastKnownSecrets: readonly string[] = [task.config.key]
  const credentials = () => {
    const resolved = [...(task.forbiddenSecrets ?? []), task.config.key]
    lastKnownSecrets = resolved
    return resolved
  }
  const settlementCredentials = () => {
    try {
      return credentials()
    } catch {
      return lastKnownSecrets
    }
  }
  const currentImage = task.disableVision
    ? undefined
    : (task.image ?? (task.jpeg ? { data: task.jpeg, mimeType: 'image/jpeg' as const } : undefined))
  const allowImages = !(task.disableVision || resume?.visionDowngraded)
  const model = piModel(task.config, allowImages)
  let textOnly = Boolean(task.disableVision || resume?.visionDowngraded)
  const recognized = new Map<string, string>()
  const recognizePart = (part: ImageContent, signal = task.signal) =>
    task.downgradeImagePart ? task.downgradeImagePart(part) : recognizeImagePart(part.data, signal)
  const formats = new WeakMap<object, FitResult>()
  const footers = new WeakMap<object, string>()
  const receipts = new WeakMap<object, string>()
  const origLengths = new WeakMap<object, number>()
  const projectedToolResults = new WeakMap<object, AgentMessage>()
  const turnToolBudgetChars = task.toolBudgetChars ?? TOOL_RESULT_BUDGET
  const projectionOptions = (maxTurnChars = turnToolBudgetChars): ToolProjectionOptions => ({
    maxTurnChars, formats, footers, receipts, origLengths,
    ...(textOnly ? { imageToText: (data: string) => recognized.get(data) } : {}),
  })
  // Pi passes the original argument object to prepareArguments before its own schema rejection.
  const invalidArgs = new WeakSet<object>()
  const tools: AgentTool<Schema>[] = task.tools.map((tool) => ({
    name: tool.name,
    label: tool.label,
    description: tool.description,
    parameters: tool.parameters,
    prepareArguments(args) {
      if (args && typeof args === 'object' && invalidArgs.has(args))
        throw Error(tool.invalidArgsHint ?? `${tool.name} 参数无效，请核对工具声明中的必填字段、类型和范围。`)
      return args
    },
    async execute(id: string, params: unknown) {
      task.signal.throwIfAborted()
      if (!permits.has(id)) throw Error(blocked.get(id) ?? budgetDenied)
      checkToolCall(id, tool.name, credentials(), params)
      recordCall(id, tool.name, params, true)
      startedCalls.add(id)
      task.onTool({ id, tool: tool.name, args: params, status: 'running' })
      const result = await tool.execute((params ?? {}) as Record<string, unknown>, task.signal)
      if (typeof result === 'object' && result !== null && 'text' in result) {
        if (result.defer) {
          const index = batch.findIndex(c => c.id === id)
          suspended = {
            ordinal, toolCallId: id, toolName: tool.name, defer: result.defer,
            cancelledSiblings: batch.slice(index+1).map(c=>({toolCallId:c.id, toolName:c.name})),
            frozenSystem: resume?.frozenSystem ?? task.system, frozenMessages: [],
            frozenTools: tools.map(({name,description,parameters})=>({name,description,parameters})),
            sessionId: resume?.sessionId ?? task.sessionId, round, phase, pendingSteer, workRounds, deniedRounds, requests,
            remainingSoftMs: Math.max(0, softMs - (Date.now()-started)),
          }
        }
        const terminate = Boolean(result.terminate)
        if (terminate) terminated = true
        const content = result.image
          ? [
              { type: 'text' as const, text: result.text },
              { type: 'image' as const, data: result.image.data, mimeType: result.image.mimeType ?? 'image/jpeg' },
            ]
          : [{ type: 'text' as const, text: result.text }]
        if (result.recoveryReceipt) receipts.set(content, result.recoveryReceipt)
        return { content, details: {}, terminate }
      }
      const text = typeof result === 'string' ? result : (result(TOOL_RESULT_BUDGET) ?? '工具结果过长，请缩小范围。')
      const content = [{ type: 'text' as const, text }]
      if (typeof result === 'function') formats.set(content, result)
      return { content, details: {} }
    },
  }))
  if (resume) {
    task.sessionId = resume.sessionId
    const restored = resume.frozenTools.map(schema => {
      const tool = tools.find(t=>t.name===schema.name)
      if (!tool) throw Error('恢复时工具不可用')
      return {...tool,...schema}
    })
    tools.splice(0,tools.length,...restored)
  }
  const history: AgentMessage[] = task.history.map((item) =>
    item.role === 'user'
      ? {
          role: 'user',
          content:
            item.image && allowImages
              ? [
                  { type: 'text', text: item.content },
                  { type: 'image', mimeType: item.image.mimeType ?? 'image/jpeg', data: item.image.data },
                ]
              : item.content,
          timestamp: 0,
        }
      : ({
          role: 'assistant',
          content: [{ type: 'text', text: item.content }],
          api: 'openai-completions',
          provider: 'aide',
          model: task.config.model,
          usage: emptyUsage,
          stopReason: 'stop',
          timestamp: 0,
        } as AgentMessage),
  )
  const limits = task.limits ?? { maxTurns: 8, softMs: 90000 }
  const deliveryNames = tools.map(t => t.name).filter(name => DELIVERY_TOOLS.has(name))
  const steering = {
    delivery: `（Aide 提示）采集预算已用完。仅剩一轮交付，可用工具为 ${deliveryNames.join('、') || '无'}。产物、记忆和提醒判断各限一次，按需同批提交。禁止再采集资料。无需写入时直接给出结论并说明未核实缺口。`,
    final: '（Aide 提示）工具调用次数已用完，工具预算已全部结束。请勿再调用任何工具，直接向用户输出干净的最终结论并列明未核实缺口。未成功的写入不能声称已交付。',
  }
  const softMs = prior?.remainingSoftMs ?? limits.softMs
  const started = Date.now()
  let phase: ToolAuthorization['phase'] = prior?.phase ?? 'work'
  let pendingSteer: keyof typeof steering | null = prior?.pendingSteer ?? null
  let workRounds = prior?.workRounds ?? 0
  let deniedRounds = prior?.deniedRounds ?? 0
  let deliverySelection: Promise<void> | undefined
  let terminated = false
  let requests = prior?.requests ?? 0
  let round = prior?.round ?? -1
  let draft: ConverseDraft
  let thinkingStart = 0
  const blocked = new Map<string, string>()
  const permits = new Map<string, ToolAuthorization>()
  const startedCalls = new Set<string>()
  let ordinal = -1
  let pendingArgs: unknown
  const tainted = () => task.isTainted?.() ?? false
  function recordCall(id: string, name: string, args: unknown, authorized: boolean) {
    if (!task.onSessionEvent) return
    const secrets = credentials()
    const filtered = safeArgs(args, task.tools.find(tool => tool.name === name)?.parameters, secrets)
    if (name === 'browser' && filtered && typeof filtered === 'object') {
      for (const field of ['text', 'key', 'value']) Reflect.deleteProperty(filtered, field)
    }
    task.onSessionEvent({
      kind: 'assistant_tool_call', round, ordinal, authorized, tainted: tainted(),
      toolCallId: safeSessionText(id, secrets), toolName: safeSessionText(name, secrets),
      args: filtered ?? {},
      ...(!authorized && { blockReason: safeSessionText(blocked.get(id) ?? budgetDenied, secrets) }),
    })
  }

  // Pi emits tool_execution_start before beforeToolCall. Publish running only at the authorized execute boundary.
  function planBatch(calls: ToolCall[], truncated: boolean) {
    const batchToolNames = calls.map((call) => call.name)
    const ids = new Set<string>()
    const secrets = credentials()
    for (const call of calls) {
      checkToolCall(call.id, call.name, secrets, call.arguments)
      if (ids.has(call.id)) blocked.set(call.id, '重复的工具调用编号，未执行。')
      ids.add(call.id)
    }
    for (const call of calls) {
      const tool = tools.find((t) => t.name === call.name)
      let args = call.arguments
      if (tool && !truncated) {
        try {
          const validated = validateToolArguments(tool, call)
          if (phase === 'delivery') args = validated
        } catch {
          invalidArgs.add(call.arguments)
          blocked.set(call.id, '参数无效，未执行该调用。')
          continue
        }
      }
      if (blocked.has(call.id)) continue
      if (truncated || !tool || phase === 'final' || (phase === 'delivery' && !DELIVERY_TOOLS.has(call.name))) {
        blocked.set(call.id, phase === 'work' ? '工具不可用或参数不完整。' : budgetDenied)
        continue
      }
      const info = { toolName: call.name, toolCallId: call.id, args, batchToolNames, round, phase }
      const denial = task.authorizeToolCall?.(info)
      if (denial) blocked.set(call.id, denial.reason)
      else permits.set(call.id, info)
    }
    if (phase === 'delivery') {
      pendingSteer = 'final'
    } else if (phase === 'work' && (++workRounds >= limits.maxTurns || Date.now() - started >= softMs)) {
      pendingSteer = 'delivery'
    }
    return [...permits.keys()]
  }

  // Only mixed foreground batches retain the single-write fallback from ADR 171.
  // A background report can always submit its independent notification and memory.
  async function selectDelivery() {
    const candidates = [...permits.values()]
    permits.clear()
    const mixed = !task.reportTools?.length && candidates[0]?.batchToolNames.some(name => !DELIVERY_TOOLS.has(name))
    if (mixed) candidates.sort((a, b) => Number(b.toolName.endsWith('_artifact')) - Number(a.toolName.endsWith('_artifact')))
    const slots = new Set<string>()
    const fallback = new Map<string, ToolAuthorization>()
    for (const info of candidates) {
      const slot = mixed ? 'single' : info.toolName.endsWith('_artifact') ? 'artifact' : info.toolName
      if (slots.has(slot)) continue
      task.signal.throwIfAborted()
      const tool = task.tools.find(t => t.name === info.toolName)!
      try {
        const decision = await (tool.acceptsDelivery?.(info.args, task.signal) ?? true)
        if (decision === 'fallback') {
          if (!fallback.has(slot)) fallback.set(slot, info)
          continue
        }
        if (decision) {
          permits.set(info.toolCallId, info)
          slots.add(slot)
          continue
        }
      } catch {
        task.signal.throwIfAborted()
      }
      blocked.set(info.toolCallId, '交付参数无效，未执行该调用。')
    }
    for (const [slot, info] of fallback) if (!slots.has(slot)) permits.set(info.toolCallId, info)
  }
  let terminal: ConverseResult = { text: '', stopReason: 'aborted' }
  let adjacentReport = ''
  let failure: string | null = null
  let wroteText = false
  let separate = false
  const traced = traceEvents(task.trace)
  let meter = requestUsage()
  try {
    const loop: typeof runAgentLoop = resume ? (_, ...rest) => runAgentLoopContinue(...rest) : runAgentLoop
    const initial: AgentMessage[] = resume ? continuation(resume) : [{role:'system',content:task.system,timestamp:0}, ...history]
    if (resume) seedResumeProjection(resume.frozenMessages, resume.frozenToolMeta, projectedToolResults, { receipts, footers, origLengths })
    const generated = await loop(
      [
        {
          role: 'user',
          timestamp: Date.now(),
          content: currentImage
            ? [
                { type: 'text', text: task.prompt },
                { type: 'image', mimeType: currentImage.mimeType ?? 'image/jpeg', data: currentImage.data },
              ]
            : task.prompt,
        },
      ],
      {
        messages: [...initial],
        tools,
      },
      {
        model,
        convertToLlm: (messages) => messages,
        transformContext: async (messages) => {
          let working = messages
          if (textOnly) {
            await ensureImagesRecognized(working, recognized, (p) => recognizePart(p), task.signal)
            working = downgradeUserImages(working, recognized)
          }
          return resume && requests === resume.requests
            ? enforceResumeFirstPacketBudget(working, resume.frozenMessages.length, projectedToolResults, projectionOptions())
            : applyImmutableToolProjection(working, projectedToolResults, projectionOptions())
        },
        toolExecution: 'sequential',
        beforeToolCall: async ({ toolCall, args }) => {
          if (suspended) return { block: true, reason: 'DEFER_SKIP_SENTINEL' }
          if (phase === 'delivery') await (deliverySelection ??= selectDelivery())
          const info = permits.get(toolCall.id)
          if (!info) return { block: true, reason: blocked.get(toolCall.id) ?? budgetDenied }
          const denial = task.authorizeToolCall?.({ ...info, args: args as Record<string, unknown> })
          if (denial) {
            permits.delete(toolCall.id)
            blocked.set(toolCall.id, denial.reason)
          }
          return denial
        },
        getSteeringMessages: async () => {
          if (!pendingSteer) return []
          phase = pendingSteer
          pendingSteer = null
          return [{ role: 'user', timestamp: Date.now(), content: steering[phase] }]
        },
        finishTurn: ({ toolResults }) => {
          if (suspended || terminated || phase === 'final' || requests >= limits.maxTurns + 2) return { action: 'end' }
          const allDenied = toolResults.length > 0 && toolResults.every(result =>
            !permits.has(result.toolCallId) || denied(textOf(result.content)))
          deniedRounds = allDenied ? deniedRounds + 1 : 0
          if (deniedRounds >= 3) pendingSteer = 'final'
          // The last work tool itself may have exhausted the soft deadline.
          if (phase === 'work' && !pendingSteer && terminal.stopReason === 'toolUse' && Date.now() - started >= softMs)
            pendingSteer = 'delivery'
          const last = toolResults.at(-1)
          if (last && phase === 'work' && workRounds >= Math.max(6, Math.ceil(limits.maxTurns / 2))) {
            footers.set(last.content, `\n[执行预算: 第 ${workRounds}/${limits.maxTurns} 轮]`)
          }
          return undefined
        },
      },
      (event) => {
        if (event.type === 'tool_execution_start') {
          ordinal++
          pendingArgs = event.args
        }
        if (event.type === 'tool_execution_end') {
          if (suspended) return
          if (!startedCalls.has(event.toolCallId)) recordCall(event.toolCallId, event.toolName, pendingArgs, false)
          const text = textOf(event.result?.content)
          let failed = true
          try {
            if (event.isError && (text === SECRET_TRIPWIRE || text === SECRET_UNAVAILABLE)) throw Error(text)
            const secrets = credentials()
            checkToolCall(event.toolCallId, event.toolName, secrets)
            assertSafeModelText(text, secrets)
            failed = event.isError || denied(text)
          } finally {
            if (task.onSessionEvent) {
              const secrets = settlementCredentials()
              task.onSessionEvent({
                kind: 'tool_result', round, ordinal, tainted: tainted(), isError: failed,
                toolCallId: safeSessionText(event.toolCallId, secrets), toolName: safeSessionText(event.toolName, secrets),
                text: safeSessionText(task.takeSessionToolText?.() ?? text, secrets),
              })
            }
            if (startedCalls.delete(event.toolCallId)) task.onTool({
              id: event.toolCallId, tool: event.toolName, args: null, status: failed ? 'error' : 'done',
            })
          }
          if (failed || /^(?:(?:创建|更新|写入|交付)?失败|未成功|未能|未记录|无法|没有|找不到|参数无效|错误|已拦截|error|failed)/i.test(text.trim()))
            adjacentReport = ''
        }
        const usage = event.type === 'message_end' && event.message.role === 'assistant' && event.message.stopReason !== 'error'
          ? meter.finish(event.message.usage) : undefined
        traced.on(event, usage)
        if (usage) task.onUsage?.(usage)
        if (event.type === 'turn_end') task.onRoundEnd?.()
        if (event.type === 'message_start' && event.message.role === 'assistant') {
          separate = wroteText
          draft = { round: ++round, thinking: '', thinkingMs: 0, text: '', phase: phase === 'final' ? 'final' : 'undecided' }
          deliverySelection = undefined
          thinkingStart = 0
          blocked.clear()
          permits.clear()
          startedCalls.clear()
          ordinal = -1
        }
        if (event.type === 'message_update' && event.message.role === 'assistant') {
          const delta = event.assistantMessageEvent
          if (delta.type === 'thinking_start' || delta.type === 'thinking_delta' || delta.type === 'thinking_end') {
            thinkingStart ||= Date.now()
            if (delta.type === 'thinking_delta') draft.thinking = (draft.thinking + delta.delta).slice(0, 8000)
            draft.thinkingMs = Math.max(0, Date.now() - thinkingStart)
          } else if (delta.type === 'text_delta' && delta.delta) {
            draft.text += delta.delta
            if (!task.onDraft) {
              if (separate) task.onText?.('\n\n')
              separate = false
              wroteText = true
              task.onText?.(delta.delta)
            }
          } else if (delta.type === 'toolcall_start') draft.phase = 'tool'
          else return
          task.onDraft?.({ ...draft })
        }
        if (event.type === 'message_end' && event.message.role === 'assistant') {
          const message = event.message
          if (message.stopReason === 'error' || message.stopReason === 'aborted')
            failure = message.errorMessage || message.stopReason
          const rawText = textOf(message.content)
          const text = rawText.trim()
          const calls = message.content.filter((c) => c.type === 'toolCall')
          batch = calls
          const reason = message.stopReason
          const step = { round, thinking: draft.thinking.trim(), thinkingMs: draft.thinkingMs }
          if (calls.length || reason === 'toolUse') {
            // Some gateways send only the finish reason. Their narration must never become an interrupted answer.
            if (draft.phase !== 'tool') task.onDraft?.({ ...draft, phase: 'tool' })
            const toolCallIds = planBatch(calls, reason === 'length')
            task.onRoundStep?.({ ...step, narration: text.slice(0, 4000), toolCallIds })
            task.onDraft?.(null)
            terminal = { text: '', stopReason: 'toolUse' }
          } else if (reason === 'stop' || reason === 'length') {
            if (step.thinking) task.onRoundStep?.({ ...step, narration: '', toolCallIds: [] })
            // Leading horizontal whitespace on the first content line can start a Markdown code block.
            const answer = text && reason === 'stop' && !task.reportTools?.length
              ? rawText.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd() : text
            terminal = { text: reason === 'stop' ? answer || adjacentReport : answer, stopReason: reason }
            task.onDraft?.(null)
          } else {
            terminal = { text: '', stopReason: 'aborted' }
          }
          // A blank stop can complete a report submitted alongside a tool. Never cross a probe or an empty round.
          adjacentReport = reason === 'toolUse' && calls.length && !blocked.size && calls.every((c) => task.reportTools?.includes(c.name))
            ? text : ''
        }
      },
      task.signal,
      async (_model, context, options) => {
        // A rejected image request and its text-only retry produce one assistant turn.
        if (++requests > limits.maxTurns + 2) throw Error('模型请求次数已达上限。')
        const downgradeContext = async (signal: AbortSignal) => {
          await ensureImagesRecognized(context.messages, recognized, (p) => recognizePart(p, signal), signal)
          context.messages = applyImmutableToolProjection(downgradeUserImages(context.messages, recognized), new WeakMap(), {
            maxTurnChars: turnToolBudgetChars, imageToText: (data: string) => recognized.get(data),
          }) as Context['messages']
        }
        if (textOnly && hasMessageImage(context.messages)) await downgradeContext(task.signal)
        const hasVision = !textOnly && hasMessageImage(context.messages)
        // Background delegations already retry at the durable attempt boundary.
        return providerRound(task.signal, !task.reportTools?.length, attempt => {
          const secrets = credentials()
          let blockedMedia = false
          for (const { media, image } of task.history) {
            if (!media) continue
            const text = media.ocr ?? (image && recognized.get(image.data))
            if (text && containsSecret(text, secrets)) {
              task.quarantineMedia?.(media.id)
              blockedMedia = true
            }
          }
          if (blockedMedia) throw Error(SECRET_TRIPWIRE)
          checkContext(context, secrets)
          if(resume) assertSafeModelText(JSON.stringify(resume.frozenTools),secrets)
          traced.begin(model.id, context)
          meter = requestUsage()
          return streamSimple(model, context, {
            ...options,
            signal: attempt.signal,
            onProviderStreamEvent(event) {
              meter.observe(event)
              attempt.observe(event)
            },
            ...(model.compat?.cacheControlFormat === 'anthropic' && history.length ? { onPayload: markHistoryBoundary } : {}),
            ...(task.sessionId ? { sessionId: task.sessionId } : {}),
            apiKey: task.config.key,
            maxRetries: 0,
            maxTokens: MAX_OUTPUT_TOKENS,
            ...(phase === 'final' ? { toolChoice: 'none' as const } : {}),
            fetch: async (url, init) => {
              const capturedAt = task.clock?.() ?? Date.now()
              if (resume && requests === resume.requests + 1 && typeof init?.body === 'string') {
                const currentHash = wireHash(init.body, resume.toolCallId)
                actualWirePrefixHash = currentHash
                if (resume.frozenPrefixHash && currentHash !== resume.frozenPrefixHash) throw Error('恢复请求前缀已改变')
              }
              const response = await attempt.fetch(url, init)
              if (response.ok && task.sessionId && task.onCacheFork && typeof init?.body === 'string') {
                task.onCacheFork(new PiCacheFork(task.config, task.sessionId, init.body, capturedAt))
              }
              return response
            },
          })
        }, message => traced.on({ type: 'message_end', message }), !hasVision ? undefined : async (status, detail, signal) => {
          if (!isVisionUnsupportedError(`${status} ${detail}`) &&
              !/only (?:accepts?|supports?) (?:plain )?text\b|(?:does not|doesn't|cannot) accept (?:images?|multimodal)\b/i.test(detail))
            return false
          textOnly = true
          task.onVisionDowngraded?.()
          await downgradeContext(signal)
          return true
        })
      },
    )
    const capture = suspended as CapturedDefer | null
    if (capture) {
      let rawFrozen: AgentMessage[] = [...initial, ...generated.slice(0, -1 - capture.cancelledSiblings.length)]
      if (textOnly) {
        await ensureImagesRecognized(rawFrozen, recognized, (p) => recognizePart(p), task.signal)
        rawFrozen = downgradeUserImages(rawFrozen, recognized)
      }
      const freezeBudget = Math.max(1024, turnToolBudgetChars - Math.min(4096, 1024 + capture.cancelledSiblings.length * 64))
      capture.frozenMessages = applyImmutableToolProjection(rawFrozen, projectedToolResults, projectionOptions(freezeBudget))
      capture.frozenToolMeta = collectFrozenToolMeta(rawFrozen, { receipts, footers, origLengths })
      if (textOnly) capture.visionDowngraded = true
      capture.frozenPrefixHash = await projectedHash(textOnly ? piModel(task.config, false) : model, capture, Boolean(history.length))
      return { text:'', stopReason:'deferred', deferred:capture, actualWirePrefixHash }
    }
    terminal.actualWirePrefixHash = actualWirePrefixHash
  } finally {
    traced.close()
  }
  if (failure) {
    if ((textOnly || workRounds > 0) && isVisionUnsupportedError(failure))
      throw Error('模型拒绝了当前请求，已保留执行过的工具结果。', { cause: failure })
    throw Error(failure)
  }
  if (terminal.stopReason === 'stop') task.onSessionEvent?.({
    kind: 'assistant_final', round, tainted: tainted(), text: safeSessionText(terminal.text, settlementCredentials()),
  })
  return terminal
}
