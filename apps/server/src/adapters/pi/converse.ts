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

/** 应用侧声明的对话工具：参数为 JSON Schema，执行结果是交给模型的纯文本。 */
export type ConverseTool = {
  name: string
  label: string
  description: string
  parameters: Record<string, unknown>
  execute: (args: Record<string, unknown>) => Promise<string>
}

export type ConverseTask = {
  system: string
  history: { role: 'user' | 'assistant'; content: string }[]
  prompt: string
  tools: ConverseTool[]
  config: { model: string; key: string; base: string }
  signal: AbortSignal
  /** 工具轮数与软时限：任一用完后，最后一次请求禁用工具，让模型基于已有结果收尾。 */
  limits?: { maxTurns: number; softMs: number }
  onText: (delta: string) => void
  onTool: (event: { id: string; tool: string; args: unknown; status: 'running' | 'done' | 'error' }) => void
  /** 每次模型响应结束时回报用量；请求本身失败（没有拿到响应）时不回报。 */
  onUsage?: (usage: { input: number; output: number; cache: number }) => void
  trace?: ConverseTrace
}

/** 推理模型的思考也计入输出上限，留足空间才不会只剩思考、没有正文。 */
const MAX_OUTPUT_TOKENS = 16384
const CONTEXT_WINDOW = 128000
/** 工具结果在上下文中保留的总字数；超出时从最早的结果开始替换为占位说明。 */
export const TOOL_RESULT_BUDGET = 48000

/** 保留最近的工具结果，较早的替换为占位说明；工具调用与结果的配对不变。 */
export function clearOldToolResults(messages: AgentMessage[], budget = TOOL_RESULT_BUDGET): AgentMessage[] {
  let kept = 0
  const out = [...messages]
  for (let i = out.length - 1; i >= 0; i--) {
    const message = out[i]!
    if (message.role !== 'toolResult') continue
    const chars = message.content.reduce((n, c) => n + (c.type === 'text' ? c.text.length : 0), 0)
    if (kept + chars <= budget) {
      kept += chars
      continue
    }
    out[i] = {
      ...message,
      content: [
        {
          type: 'text',
          text: `[这条较早的 ${message.toolName} 结果已移出上下文以控制长度（原 ${chars} 字）。如仍需要，重新调用该工具获取。]`,
        },
      ],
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

/** 运行一次带工具的对话：Pi 负责模型与工具循环，返回最终回答文本。 */
export async function converse(task: ConverseTask) {
  const model: Model<'openai-completions'> = {
    api: 'openai-completions',
    provider: 'aide',
    baseUrl: task.config.base,
    id: task.config.model,
    name: task.config.model,
    reasoning: false,
    input: ['text'],
    contextWindow: CONTEXT_WINDOW,
    maxTokens: MAX_OUTPUT_TOKENS,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
  const tools: AgentTool<any>[] = task.tools.map((tool) => ({
    name: tool.name,
    label: tool.label,
    description: tool.description,
    parameters: tool.parameters as any,
    async execute(_id: string, params: unknown) {
      const text = await tool.execute((params ?? {}) as Record<string, unknown>)
      return { content: [{ type: 'text' as const, text }], details: {} }
    },
  }))
  const history: AgentMessage[] = task.history.map((item) =>
    item.role === 'user'
      ? { role: 'user', content: item.content, timestamp: 0 }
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
  const controller = new AbortController()
  const abort = () => controller.abort()
  const traced = traceEvents(task.trace)
  task.signal.addEventListener('abort', abort, { once: true })
  try {
    await runAgentLoop(
      [{ role: 'user', timestamp: Date.now(), content: task.prompt }],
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
        transformContext: async (messages) => clearOldToolResults(messages),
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
          if (message.stopReason !== 'error')
            task.onUsage?.({
              input: message.usage.input,
              output: message.usage.output,
              cache: message.usage.cacheRead + message.usage.cacheWrite,
            })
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
      controller.signal,
      (_model, context, options) => {
        traced.begin(model.id, context)
        return streamSimple(model, context, {
          ...options,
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
    task.signal.removeEventListener('abort', abort)
  }
  if (failure && !answer.trim()) throw Error(failure)
  return answer.trim()
}
