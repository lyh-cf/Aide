import { runAgentLoop, type AgentEvent, type AgentMessage, type AgentTool } from '@earendil-works/pi-agent-core'
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions'
import type { AssistantMessage, Context, Model } from '@earendil-works/pi-ai'

/** 一次模型请求的结果：output 是角色分明的回复，usage 中 input 不含缓存命中部分。 */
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

/** 把发给模型的上下文转成 OpenAI 格式的聊天消息，工具调用与结果用同一个 id 对应。 */
export function chatMessages(context: Context) {
  const out: Record<string, unknown>[] = context.systemPrompt ? [{ role: 'system', content: context.systemPrompt }] : []
  for (const message of context.messages) {
    if (message.role === 'assistant') out.push(replyOf(message))
    else if (message.role === 'toolResult')
      out.push({ role: 'tool', tool_call_id: message.toolCallId, content: textOf(message.content) })
    // Pi 用空正文的系统消息声明工具变化，不是给模型的文字
    else if (message.role !== 'system' || textOf(message.content)) out.push({ role: message.role, content: textOf(message.content) })
  }
  return out
}

/** 模型的一次回复：正文、思考与请求的工具调用。 */
export function replyOf(message: AssistantMessage) {
  const thinking = message.content.map((c) => (c.type === 'thinking' ? c.thinking : '')).join('')
  const calls = message.content.flatMap((c) =>
    c.type === 'toolCall' ? [{ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.arguments) } }] : [],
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
    on(event: AgentEvent) {
      if (!trace) return
      if (event.type === 'message_update' && event.message.role === 'assistant') firstTokenAt ??= Date.now()
      if (event.type === 'message_end' && event.message.role === 'assistant' && call) {
        const message = event.message
        call({
          output: replyOf(message),
          ...(message.stopReason === 'error' ? {} : { usage: message.usage }),
          stopReason: message.stopReason,
          ...(message.errorMessage ? { error: message.errorMessage } : {}),
          ...(firstTokenAt ? { firstTokenAt } : {}),
        })
        call = null
      }
      if (event.type === 'tool_execution_start') tools.set(event.toolCallId, trace.tool({ id: event.toolCallId, name: event.toolName, args: event.args }))
      if (event.type === 'tool_execution_end') {
        tools.get(event.toolCallId)?.({ output: textOf(event.result?.content), error: event.isError })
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
}

export type ConverseTool = {
  name: string
  label: string
  description: string
  parameters: Record<string, unknown>
  execute: (args: Record<string, unknown>, signal: AbortSignal) => Promise<string | FitResult | ConverseToolResult>
}

export type ConverseHistoryMessage = {
  role: 'user' | 'assistant'
  content: string
  image?: ConverseImage
}

export type ConverseUsage = {
  input: number
  output: number
  cache: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export type ConverseTask = {
  system: string
  sessionId?: string
  history: ConverseHistoryMessage[]
  prompt: string
  jpeg?: string
  image?: ConverseImage
  disableVision?: boolean
  onVisionToolResult?: () => void
  tools: ConverseTool[]
  config: { model: string; key: string; base: string }
  signal: AbortSignal
  limits?: { maxTurns: number; softMs: number }
  onText: (delta: string) => void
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
export function clearOldToolResults(messages: AgentMessage[], budget = TOOL_RESULT_BUDGET, formats?: WeakMap<object, FitResult>): AgentMessage[] {
  const results = messages.flatMap((message, index) => {
    if (message.role !== 'toolResult') return []
    const body = message.content.flatMap((c) => c.type === 'text' ? [c.text] : []).join('\n')
    const text = body.trim() ? body : '（工具没有返回正文）'
    const omitted = `[${message.toolName} 结果已移出上下文（原 ${text.length} 字）。缺少依据时请说明，不要重复执行写入操作。]`
    return [{ message, index, text, omitted, reserved: Math.min(text.length, omitted.length) }]
  })
  const out = [...messages]
  let free = budget - results.reduce((sum, row) => sum + row.reserved, 0)
  if (free < 0) throw Error('工具结果过多，无法保留完整调用记录，请缩小本次任务范围。')
  let hasLongResult = false
  for (const row of results.reverse()) {
    const limit = free + row.reserved
    let text = row.text
    if (text.length > limit) {
      const note = '\n（尾部已省略，末条信息可能不完整，请核对后使用。）'
      const fit = formats?.get(row.message.content)
      if (hasLongResult) text = row.omitted
      else if (fit) {
        const formatted = fit(limit)
        text = formatted && formatted.length <= limit ? formatted : row.omitted
      } else {
        text = limit > note.length ? text.slice(0, limit - note.length).replace(/[\uD800-\uDBFF]$/, '') + note : row.omitted
      }
    }
    if (text.length > row.reserved) hasLongResult = true
    free = limit - text.length
    if (text !== textOf(row.message.content))
      out[row.index] = { ...row.message, content: [{ type: 'text', text }] }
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

export async function converse(task: ConverseTask) {
  const currentImage = task.disableVision
    ? undefined
    : (task.image ?? (task.jpeg ? { data: task.jpeg, mimeType: 'image/jpeg' as const } : undefined))
  const allowImages = !task.disableVision
  const model: Model<'openai-completions'> = {
    api: 'openai-completions',
    provider: 'aide',
    baseUrl: task.config.base,
    id: task.config.model,
    name: task.config.model,
    reasoning: false,
    input: allowImages ? ['text', 'image'] : ['text'],
    contextWindow: CONTEXT_WINDOW,
    maxTokens: MAX_OUTPUT_TOKENS,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
  const formats = new WeakMap<object, FitResult>()
  const tools: AgentTool<any>[] = task.tools.map((tool) => ({
    name: tool.name,
    label: tool.label,
    description: tool.description,
    parameters: tool.parameters as any,
    async execute(_id: string, params: unknown) {
      const result = await tool.execute((params ?? {}) as Record<string, unknown>, task.signal)
      if (typeof result === 'object' && result !== null && 'text' in result) {
        if (allowImages && result.image) {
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
          }
        }
        return { content: [{ type: 'text' as const, text: result.text }], details: {} }
      }
      const text = typeof result === 'string' ? result : result(TOOL_RESULT_BUDGET) ?? '工具结果过长，请缩小范围。'
      const content = [{ type: 'text' as const, text }]
      if (typeof result === 'function') formats.set(content, result)
      return { content, details: {} }
    },
  }))
  const history: AgentMessage[] = task.history.map((item) =>
    item.role === 'user'
      ? {
          role: 'user',
          content: item.image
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
  const started = Date.now()
  let toolTurns = 0
  let wrapUp: 'pending' | 'sent' | null = null
  let answer = ''
  let failure: string | null = null
  let wroteText = false
  let separate = false
  const traced = traceEvents(task.trace)
  try {
    await runAgentLoop(
      [{
        role: 'user', timestamp: Date.now(),
        content: currentImage ? [
          { type: 'text', text: task.prompt },
          { type: 'image', mimeType: currentImage.mimeType ?? 'image/jpeg', data: currentImage.data },
        ] : task.prompt,
      }],
      {
        messages: [{ role: 'system', content: task.system, timestamp: 0 }, ...history],
        tools: tools.map((tool) => ({
          ...tool,
          execute: (id: string, params: unknown) =>
            wrapUp === 'sent'
              ? Promise.resolve({ content: [{ type: 'text' as const, text: '工具调用次数已用完，未执行。' }], details: {} })
              : tool.execute(id, params),
        })),
      },
      {
        model,
        convertToLlm: (messages) => messages,
        transformContext: async (messages) => clearOldToolResults(messages, TOOL_RESULT_BUDGET, formats),
        toolExecution: 'sequential',
        getSteeringMessages: async () => {
          if (wrapUp !== 'pending') return []
          wrapUp = 'sent'
          return [
            {
              role: 'user',
              timestamp: Date.now(),
              content:
                '（Aide 提示）本次回答的工具调用次数已用完。不要再调用工具，直接根据上面已经拿到的结果回答；没有核实到的部分明确列为缺口，并说明可以怎样继续。',
            },
          ]
        },
        finishTurn: (turn) => (wrapUp === 'sent' && turn.message.role === 'assistant' && turn.message.stopReason === 'toolUse' ? { action: 'end' } : undefined),
      },
      (event) => {
        traced.on(event)
        if (event.type === 'message_start' && event.message.role === 'assistant')
          separate = wroteText
        if (
          event.type === 'message_update' &&
          event.assistantMessageEvent.type === 'text_delta' &&
          event.assistantMessageEvent.delta
        ) {
          if (separate) task.onText('\n\n')
          separate = false
          wroteText = true
          task.onText(event.assistantMessageEvent.delta)
        }
        if (event.type === 'tool_execution_start')
          task.onTool({ id: event.toolCallId, tool: event.toolName, args: event.args, status: 'running' })
        if (event.type === 'tool_execution_end')
          task.onTool({
            id: event.toolCallId,
            tool: event.toolName,
            args: null,
            status: event.isError ? 'error' : 'done',
          })
        if (event.type === 'message_end' && event.message.role === 'assistant') {
          const message = event.message
          if (message.stopReason !== 'error') {
            const input = message.usage.input ?? 0
            const output = message.usage.output ?? 0
            const cache = (message.usage.cacheRead ?? 0) + (message.usage.cacheWrite ?? 0)
            const promptTokens = input + cache
            const completionTokens = output
            const totalTokens = message.usage.totalTokens || promptTokens + completionTokens
            task.onUsage?.({
              input,
              output,
              cache,
              promptTokens,
              completionTokens,
              totalTokens,
            })
          }
          if (message.stopReason === 'error' || message.stopReason === 'aborted')
            failure = message.errorMessage || message.stopReason
          if (message.stopReason === 'stop' || message.stopReason === 'length')
            answer = message.content
              .map((c) => (c.type === 'text' ? c.text : ''))
              .join('')
          if (
            message.stopReason === 'toolUse' &&
            wrapUp === null &&
            (++toolTurns >= limits.maxTurns || Date.now() - started >= limits.softMs)
          )
            wrapUp = 'pending'
        }
      },
      task.signal,
      (_model, context, options) => {
        traced.begin(model.id, context)
        return streamSimple(model, context, {
          ...options,
          ...(task.sessionId ? { sessionId: task.sessionId } : {}),
          apiKey: task.config.key,
          maxRetries: 0,
          maxTokens: MAX_OUTPUT_TOKENS,
          ...(wrapUp === 'sent' ? { toolChoice: 'none' as const } : {}),
          fetch: (url, init) => fetch(url, { ...init, redirect: 'error' }),
        })
      },
    )
  } finally {
    traced.close()
  }
  if (failure && !answer.trim()) throw Error(failure)
  return answer.trim()
}
