import type { LiveDraft } from '@aide/contracts'
import { runAgentLoop, type AgentEvent, type AgentMessage, type AgentTool } from '@earendil-works/pi-agent-core'
import { normalizeContext, validateToolArguments, type ToolCall } from '@earendil-works/pi-ai'
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions'
import { assertSafeModelText, containsSecret, SECRET_TRIPWIRE, SECRET_UNAVAILABLE } from '../../inference-guard.js'
import { fenceExternal, truncateToolText } from '../../untrusted-content.js'
import { recognizeImagePart } from '../../modules/attachments/index.js'
import { isVisionUnsupportedError } from './failure.js'
import { markHistoryBoundary, requestUsage, type ConverseUsage } from './prompt-cache.js'
import type { AssistantMessage, Context, ImageContent, Model } from '@earendil-works/pi-ai'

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
  if (secrets.some(s => s.length >= 8 && serialized.includes(JSON.stringify(s).slice(1, -1)))) throw Error(SECRET_TRIPWIRE)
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

type FitResult = (limit: number) => string | null

export type ConverseImage = {
  data: string
  mimeType?: 'image/jpeg' | 'image/png' | 'image/webp'
}

export type ConverseToolResult = {
  text: string
  image?: ConverseImage
  terminate?: boolean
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
  acceptsDelivery?: (args: Record<string, unknown>, signal?: AbortSignal) => DeliveryDecision | Promise<DeliveryDecision>
  execute: (args: Record<string, unknown>, signal: AbortSignal) => Promise<string | FitResult | ConverseToolResult>
}

export type ConverseHistoryMessage = {
  role: 'user' | 'assistant'
  content: string
  image?: ConverseImage
  media?: { id: string; ocr?: string }
}

export type ConverseTask = {
  system: string
  forbiddenSecrets?: readonly string[]
  sessionId?: string
  history: ConverseHistoryMessage[]
  prompt: string
  jpeg?: string
  image?: ConverseImage
  disableVision?: boolean
  onVisionToolResult?: () => void
  onVisionDowngraded?: () => void
  quarantineMedia?: (id: string) => void
  downgradeImagePart?: (imagePart: ImageContent) => Promise<string>
  tools: ConverseTool[]
  reportTools?: readonly string[]
  config: { model: string; key: string; base: string }
  signal: AbortSignal
  limits?: { maxTurns: number; softMs: number }
  onText?: (delta: string) => void
  onDraft?: (draft: ConverseDraft | null) => void
  onRoundStep?: (step: ConverseRoundStep) => void
  onRoundEnd?: () => void
  authorizeToolCall?: (info: ToolAuthorization) => { block: true; reason: string } | undefined
  onTool: (event: { id: string; tool: string; args: unknown; status: 'running' | 'done' | 'error' }) => void
  onUsage?: (usage: ConverseUsage) => void
  trace?: ConverseTrace
}

/** 推理模型的思考也计入输出上限，留足空间才不会只剩思考、没有正文。 */
const MAX_OUTPUT_TOKENS = 16384
const CONTEXT_WINDOW = 128000
/** 工具结果在上下文中保留的总字数；超出时从最早的结果开始替换为占位说明。 */
export const TOOL_RESULT_BUDGET = 48000

/** 先预留工具结果占位，再按从新到旧的顺序分配正文额度。 */
export function clearOldToolResults(
  messages: AgentMessage[],
  budget = TOOL_RESULT_BUDGET,
  formats?: WeakMap<object, FitResult>,
  footers?: WeakMap<object, string>,
): AgentMessage[] {
  const results = messages.flatMap((message, index) => {
    if (message.role !== 'toolResult') return []
    const body = message.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('\n')
    const text = body.trim() ? body : '（工具没有返回正文）'
    const omitted = `[${message.toolName} 结果已移出上下文（原 ${text.length} 字）。缺少依据时请说明，不要重复执行写入操作。]`
    const footer = footers?.get(message.content) ?? ''
    return [{ message, index, text, omitted, footer, reserved: Math.min(text.length, omitted.length) }]
  })
  const out = [...messages]
  let free = budget - results.reduce((sum, row) => sum + row.reserved + row.footer.length, 0)
  if (free < 0) throw Error('工具结果过多，无法保留完整调用记录，请缩小本次任务范围。')
  let hasLongResult = false
  for (const row of results.reverse()) {
    const limit = free + row.reserved
    let text = row.text
    if (text.length > limit) {
      const fit = formats?.get(row.message.content)
      if (hasLongResult) text = row.omitted
      else if (fit) {
        const formatted = fit(limit)
        text = formatted && formatted.length <= limit ? formatted : row.omitted
      } else text = truncateToolText(text, limit, row.omitted)
    }
    if (text.length > row.reserved) hasLongResult = true
    free = limit - text.length
    if (row.footer || text !== textOf(row.message.content)) {
      const images = text === row.text ? row.message.content.filter(part => part.type === 'image') : []
      out[row.index] = { ...row.message, content: [{ type: 'text', text: text + row.footer }, ...images] }
    }
  }
  return out
}

const emptyUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

function piModel(config: ConverseTask['config'], allowImages: boolean): Model<'openai-completions'> {
  return {
    api: 'openai-completions',
    provider: 'aide',
    compat: /claude|^anthropic\//i.test(config.model) || /(?:^|[./])anthropic\.com(?=[:/]|$)|\/anthropic(?:\/|$)/i.test(config.base)
      ? { cacheControlFormat: 'anthropic' } : undefined,
    baseUrl: config.base,
    id: config.model,
    name: config.model,
    reasoning: false,
    input: allowImages ? ['text', 'image'] : ['text'],
    contextWindow: CONTEXT_WINDOW,
    maxTokens: MAX_OUTPUT_TOKENS,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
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

// Stateless auxiliary passes share the foreground provider, credential and redirect policy.
// Never commit a partial or refused summary, even when the gateway returns HTTP 200.
export async function completeTextViaPi(input: {
  config: ConverseTask['config']
  forbiddenSecrets?: readonly string[]
  system: string
  prompt: string
  maxTokens?: number
  signal?: AbortSignal
}): Promise<string | null> {
  const context = normalizeContext({
    systemPrompt: input.system,
    messages: [{ role: 'user', content: input.prompt, timestamp: Date.now() }],
  })
  checkContext(context, [...(input.forbiddenSecrets ?? []), input.config.key])
  try {
    const result = await streamSimple(piModel(input.config, false), context, {
      apiKey: input.config.key,
      maxTokens: input.maxTokens ?? MAX_OUTPUT_TOKENS,
      maxRetries: 0,
      signal: input.signal ?? AbortSignal.timeout(15_000),
      fetch: (url, init) => fetch(url, { ...init, redirect: 'error' }),
    }).result()
    if (result.stopReason !== 'stop' || result.errorMessage) return null
    const value = textOf(result.content).trim()
    if (!value || /^(?:sorry|i (?:am sorry|can['’]?t|cannot)|抱歉|对不起|很抱歉|我无法)/iu.test(value)) return null
    return value
  } catch {
    return null
  }
}

export type ConverseResult = {
  text: string
  stopReason: 'stop' | 'length' | 'toolUse' | 'aborted'
}

const DELIVERY_TOOLS = new Set(['create_artifact', 'update_artifact', 'remember', 'notify_user'])
const budgetDenied = '采集阶段工具配额已满，收尾仅允许一份产物、一次记忆和一次提醒判断，未执行该调用。'

export async function converse(task: ConverseTask) {
  return (await converseResult(task)).text
}

export async function converseResult(task: ConverseTask): Promise<ConverseResult> {
  const credentials = () => [...(task.forbiddenSecrets ?? []), task.config.key]
  const currentImage = task.disableVision
    ? undefined
    : (task.image ?? (task.jpeg ? { data: task.jpeg, mimeType: 'image/jpeg' as const } : undefined))
  const allowImages = !task.disableVision
  const model = piModel(task.config, allowImages)
  let textOnly = Boolean(task.disableVision)
  const recognized = new Map<string, string>()
  async function downgrade(context: Context) {
    for (const message of context.messages) {
      if (message.role !== 'user' && message.role !== 'toolResult') continue
      if (typeof message.content === 'string') continue
      for (const [index, part] of message.content.entries()) {
        if (part.type !== 'image') continue
        task.signal.throwIfAborted()
        let text = recognized.get(part.data)
        if (text === undefined) {
          text = task.downgradeImagePart
            ? await task.downgradeImagePart(part)
            : await recognizeImagePart(part.data, task.signal)
          recognized.set(part.data, text)
        }
        message.content[index] = { type: 'text', text: fenceExternal('ocr', `[图片本地识字回退]\n${text}`) }
      }
    }
  }
  const formats = new WeakMap<object, FitResult>()
  const footers = new WeakMap<object, string>()
  const tools: AgentTool<any>[] = task.tools.map((tool) => ({
    name: tool.name,
    label: tool.label,
    description: tool.description,
    parameters: tool.parameters as any,
    async execute(id: string, params: unknown) {
      task.signal.throwIfAborted()
      if (!permits.has(id)) throw Error(blocked.get(id) ?? budgetDenied)
      checkToolCall(id, tool.name, credentials(), params)
      startedCalls.add(id)
      task.onTool({ id, tool: tool.name, args: params, status: 'running' })
      const result = await tool.execute((params ?? {}) as Record<string, unknown>, task.signal)
      if (typeof result === 'object' && result !== null && 'text' in result) {
        const terminate = Boolean(result.terminate)
        if (terminate) terminated = true
        if (result.image) {
          task.onVisionToolResult?.()
          return {
            content: [
              { type: 'text' as const, text: result.text },
              {
                type: 'image' as const,
                data: result.image.data,
                mimeType: result.image.mimeType ?? 'image/jpeg',
              },
            ],
            details: {},
            terminate,
          }
        }
        return { content: [{ type: 'text' as const, text: result.text }], details: {}, terminate }
      }
      const text = typeof result === 'string' ? result : (result(TOOL_RESULT_BUDGET) ?? '工具结果过长，请缩小范围。')
      const content = [{ type: 'text' as const, text }]
      if (typeof result === 'function') formats.set(content, result)
      return { content, details: {} }
    },
  }))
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
  const started = Date.now()
  let phase: ToolAuthorization['phase'] = 'work'
  let pendingSteer: keyof typeof steering | null = null
  let workRounds = 0
  let deniedRounds = 0
  let deliverySelection: Promise<void> | undefined
  let terminated = false
  let requests = 0
  let round = -1
  let draft: ConverseDraft
  let thinkingStart = 0
  const blocked = new Map<string, string>()
  const permits = new Map<string, ToolAuthorization>()
  const startedCalls = new Set<string>()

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
      if (blocked.has(call.id)) continue
      const tool = tools.find((t) => t.name === call.name)
      if (truncated || !tool || phase === 'final' || (phase === 'delivery' && !DELIVERY_TOOLS.has(call.name))) {
        blocked.set(call.id, phase === 'work' ? '工具不可用或参数不完整。' : budgetDenied)
        continue
      }
      let args = call.arguments
      if (phase === 'delivery') {
        try {
          args = validateToolArguments(tool, call)
        } catch {
          blocked.set(call.id, '参数无效，未执行交付。')
          continue
        }
      }
      const info = { toolName: call.name, toolCallId: call.id, args, batchToolNames, round, phase }
      const denial = task.authorizeToolCall?.(info)
      if (denial) blocked.set(call.id, denial.reason)
      else permits.set(call.id, info)
    }
    if (phase === 'delivery') {
      pendingSteer = 'final'
    } else if (phase === 'work' && (++workRounds >= limits.maxTurns || Date.now() - started >= limits.softMs)) {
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
    await runAgentLoop(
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
        messages: [{ role: 'system', content: task.system, timestamp: 0 }, ...history],
        tools,
      },
      {
        model,
        convertToLlm: (messages) => messages,
        transformContext: async (messages) => clearOldToolResults(messages, TOOL_RESULT_BUDGET, formats, footers),
        toolExecution: 'sequential',
        beforeToolCall: async ({ toolCall, args }) => {
          if (phase === 'delivery') await (deliverySelection ??= selectDelivery())
          const info = permits.get(toolCall.id)
          if (!info) return { block: true, reason: blocked.get(toolCall.id) ?? budgetDenied }
          const denial = task.authorizeToolCall?.({ ...info, args: args as Record<string, unknown> })
          if (denial) permits.delete(toolCall.id)
          return denial
        },
        getSteeringMessages: async () => {
          if (!pendingSteer) return []
          phase = pendingSteer
          pendingSteer = null
          return [{ role: 'user', timestamp: Date.now(), content: steering[phase] }]
        },
        finishTurn: ({ toolResults }) => {
          if (terminated || phase === 'final' || requests >= limits.maxTurns + 2) return { action: 'end' }
          const allDenied = toolResults.length > 0 && toolResults.every(result =>
            !permits.has(result.toolCallId) || denied(textOf(result.content)))
          deniedRounds = allDenied ? deniedRounds + 1 : 0
          if (deniedRounds >= 3) pendingSteer = 'final'
          // The last work tool itself may have exhausted the soft deadline.
          if (phase === 'work' && !pendingSteer && terminal.stopReason === 'toolUse' && Date.now() - started >= limits.softMs)
            pendingSteer = 'delivery'
          const last = toolResults.at(-1)
          if (last && phase === 'work' && workRounds >= Math.max(6, Math.ceil(limits.maxTurns / 2))) {
            footers.set(last.content, `\n[执行预算: 第 ${workRounds}/${limits.maxTurns} 轮]`)
          }
          return undefined
        },
      },
      (event) => {
        if (event.type === 'tool_execution_end') {
          const text = textOf(event.result?.content)
          let failed = true
          try {
            if (event.isError && (text === SECRET_TRIPWIRE || text === SECRET_UNAVAILABLE)) throw Error(text)
            const secrets = credentials()
            checkToolCall(event.toolCallId, event.toolName, secrets)
            assertSafeModelText(text, secrets)
            failed = event.isError || denied(text)
          } finally {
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
        const generate = (onStatus?: (status: number) => void) => {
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
          traced.begin(model.id, context)
          meter = requestUsage()
          return streamSimple(model, context, {
            ...options,
            onProviderStreamEvent: meter.observe,
            ...(model.compat?.cacheControlFormat === 'anthropic' && history.length ? { onPayload: markHistoryBoundary } : {}),
            ...(task.sessionId ? { sessionId: task.sessionId } : {}),
            apiKey: task.config.key,
            maxRetries: 0,
            maxTokens: MAX_OUTPUT_TOKENS,
            ...(phase === 'final' ? { toolChoice: 'none' as const } : {}),
            fetch: async (url, init) => {
              const response = await fetch(url, { ...init, redirect: 'error' })
              onStatus?.(response.status)
              return response
            },
          })
        }
        if (textOnly) {
          await downgrade(context)
          return generate()
        }
        if (
          !context.messages.some(
            (m) =>
              (m.role === 'user' || m.role === 'toolResult') &&
              Array.isArray(m.content) &&
              m.content.some((part) => part.type === 'image'),
          )
        )
          return generate()

        // Only gate the response headers. Successful streams keep their normal first-token latency.
        let report!: (status: number) => void
        const headers = new Promise<number>((resolve) => {
          report = resolve
        })
        const response = generate(report)
        const status = await Promise.race([headers, response.result().then(() => 0)])
        if (![400, 415, 422].includes(status) || task.signal.aborted) return response
        const rejected = await response.result()
        const detail = rejected.errorMessage ?? ''
        const unsupported =
          isVisionUnsupportedError(`${status} ${detail}`) ||
          /only (?:accepts?|supports?) (?:plain )?text\b|(?:does not|doesn't|cannot) accept (?:images?|multimodal)\b/i.test(
            detail,
          )
        if (rejected.stopReason !== 'error' || !unsupported) return response
        traced.on({ type: 'message_end', message: rejected })
        textOnly = true
        task.onVisionDowngraded?.()
        await downgrade(context)
        task.signal.throwIfAborted()
        return generate()
      },
    )
  } finally {
    traced.close()
  }
  if (failure) {
    // An outer image retry would replay already committed tool effects.
    if ((textOnly || workRounds > 0) && isVisionUnsupportedError(failure))
      throw Error('模型拒绝了当前请求，已保留执行过的工具结果。', { cause: failure })
    throw Error(failure)
  }
  return terminal
}
