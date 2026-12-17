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
  maxTurns?: number
  onText: (delta: string) => void
  onTool: (event: { id: string; tool: string; args: unknown; status: 'running' | 'done' | 'error' }) => void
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
    contextWindow: 65536,
    maxTokens: 4096,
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
  const limit = task.maxTurns ?? 6
  const turns = { count: 0 }
  let answer = ''
  let failure: string | null = null
  let wroteText = false
  const controller = new AbortController()
  const abort = () => controller.abort()
  task.signal.addEventListener('abort', abort, { once: true })
  try {
    await runAgentLoop(
      [{ role: 'user', timestamp: Date.now(), content: task.prompt }],
      {
        messages: [{ role: 'system', content: task.system, timestamp: 0 }, ...history],
        tools,
      },
      { model, convertToLlm: (messages) => messages, toolExecution: 'sequential' },
      (event) => {
        if (event.type === 'message_start' && event.message.role === 'assistant' && wroteText)
          task.onText('\n\n')
        if (
          event.type === 'message_update' &&
          event.assistantMessageEvent.type === 'text_delta'
        ) {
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
          if (message.stopReason === 'error' || message.stopReason === 'aborted')
            failure = message.errorMessage || message.stopReason
          if (message.stopReason === 'stop' || message.stopReason === 'length')
            answer = message.content
              .map((c) => (c.type === 'text' ? c.text : ''))
              .join('')
          if (message.stopReason === 'toolUse' && ++turns.count >= limit) controller.abort()
        }
      },
      controller.signal,
      (_model, context, options) =>
        streamSimple(model, context, {
          ...options,
          apiKey: task.config.key,
          maxRetries: 0,
          maxTokens: 4096,
          fetch: (url, init) => fetch(url, { ...init, redirect: 'error' }),
        }),
    )
  } finally {
    task.signal.removeEventListener('abort', abort)
  }
  if (failure && !answer.trim()) throw Error(failure)
  return answer.trim()
}
