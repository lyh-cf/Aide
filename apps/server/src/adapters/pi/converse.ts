import { runAgentLoop, type AgentMessage, type AgentTool } from '@earendil-works/pi-agent-core'
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions'
import type { Model } from '@earendil-works/pi-ai'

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
      (_model, context, options) =>
        streamSimple(model, context, {
          ...options,
          apiKey: task.config.key,
          maxRetries: 0,
          maxTokens: MAX_OUTPUT_TOKENS,
          ...(wrapUp === 'sent' ? { toolChoice: 'none' as const } : {}),
          fetch: (url, init) => fetch(url, { ...init, redirect: 'error' }),
        }),
    )
  } finally {
    task.signal.removeEventListener('abort', abort)
  }
  if (failure && !answer.trim()) throw Error(failure)
  return answer.trim()
}
