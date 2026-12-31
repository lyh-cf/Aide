import type { AgentEvent } from '@earendil-works/pi-agent-core'
import type { AssistantMessage, Context } from '@earendil-works/pi-ai'
import type { ConverseUsage } from './prompt-cache.js'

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

export function textOf(content: unknown) {
  if (typeof content === 'string') return content
  return Array.isArray(content) ? content.map((c) => (c?.type === 'text' ? c.text : '')).join('') : ''
}

export const denied = (text: string) => /^已拦截[：:]/u.test(text)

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
