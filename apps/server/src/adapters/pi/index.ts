import { runAgentLoop, type AgentTool } from '@earendil-works/pi-agent-core'
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions'
import type { Model } from '@earendil-works/pi-ai'
import { obj, str, num } from '@earendil-works/pi-schema'
import { compactContext } from './context.js'
import { traceEvents, type ConverseTrace } from './converse.js'

// 推理模型的思考内容也计入输出，上限要同时容下思考与整份报告
const MAX_OUTPUT_TOKENS = 16384

export interface ResearchTask {
  prompt: string
  check: () => void
  signal: AbortSignal
  authorize: () => { model: string; key: string; base: string }
  read: (path: string, line: number, query?: string) => string
  grep?: (query: string) => string
  record: (kind: string, payload: unknown) => void
  fail: (reason: string) => void
  initialProgress?: string[]
  /** 下一次请求是否为预算或次数允许的最后一次；是则禁用工具，让模型基于已读证据收尾。 */
  lastCall?: () => boolean
  /** 核对草稿引用；返回修正说明时，禁用工具请模型修正一次，返回 null 表示无需修正或预算不够。 */
  review?: (draft: string) => string | null
  trace?: ConverseTrace
}
export async function investigate(task: ResearchTask) {
  const progress: string[] = [...(task.initialProgress ?? [])]
  const recordRead = (path: string, query: string | undefined, line: number, text: string) => {
    if (text.startsWith('无法读取') || text.startsWith('未找到') || text.startsWith('关键词无效') || text.startsWith('超出文件范围')) return
    const first = text.split('\n')[0]?.split(' ')[0]
    const label = query === undefined ? `${path}:${line}` : `${path}:${first ?? line}（搜索 ${query}）`
    if (!progress.includes(label)) progress.push(label)
    if (progress.length > 20) progress.shift()
  }
  const schema = obj({ path: str(), line: num() })
  const read: AgentTool<typeof schema> = {
    name: 'read_source',
    label: '只读源码',
    description: '读取清单中指定文件，line 从 1 开始，返回最多 60 行。',
    parameters: schema,
    async execute(_id, { path, line }) {
      const text = task.read(path, line)
      recordRead(path, undefined, line, text)
      return {
        content: [{ type: 'text', text }],
        details: {},
      }
    },
  }
  const searchSchema = obj({ path: str(), query: str() })
  const search: AgentTool<typeof searchSchema> = {
    name: 'search_source',
    label: '查找符号',
    description: '在指定文件内按字面查找符号，返回首次匹配行及后续原文。',
    parameters: searchSchema,
    async execute(_id, { path, query }) {
      const text = task.read(path, 1, query)
      recordRead(path, query, 1, text)
      return {
        content: [{ type: 'text', text }],
        details: {},
      }
    },
  }
  const grepSchema = obj({ query: str() })
  const grep: AgentTool<typeof grepSchema> | null = task.grep
    ? {
        name: 'grep_sources',
        label: '跨文件检索',
        description:
          '在所有已授权文件中按字面搜索关键词或符号，返回匹配路径与行号；正式引用前请再用 read_source 读取对应行上下文。',
        parameters: grepSchema,
        async execute(_id, { query }) {
          const text = task.grep!(query)
          return {
            content: [{ type: 'text', text }],
            details: {},
          }
        },
      }
    : null
  const config = task.authorize()
  const model: Model<'openai-completions'> = {
    api: 'openai-completions',
    provider: 'aide',
    baseUrl: config.base,
    id: config.model,
    name: config.model,
    reasoning: false,
    input: ['text'],
    contextWindow: 65536,
    maxTokens: MAX_OUTPUT_TOKENS,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  }
  let first = true,
    answer = ''
  let wrapUp: 'pending' | 'sent' | null = null
  let reviewing = false
  const traced = traceEvents(task.trace)
  const tools = (grep ? [read, search, grep] : [read, search]).map((tool) => ({
    ...tool,
    execute: (id: string, params: any) =>
      wrapUp === 'sent'
        ? Promise.resolve({ content: [{ type: 'text' as const, text: '已到最后一次回答，未执行。' }], details: {} })
        : tool.execute(id, params),
  })) as AgentTool<any>[]
  await runAgentLoop(
    [{ role: 'user', timestamp: Date.now(), content: task.prompt }],
    { messages: [], tools },
    {
      model,
      convertToLlm: (messages) => messages,
      toolExecution: 'sequential',
      getSteeringMessages: async () => {
        if (wrapUp !== 'pending') return []
        wrapUp = 'sent'
        return [
          {
            role: 'user',
            timestamp: Date.now(),
            content:
              '（Aide 提示）剩余预算只够最后一次回答。不要再调用工具，直接根据已经读取的源码证据输出 Markdown 报告，引用格式不变；没有读到依据的部分明确列为缺口。',
          },
        ]
      },
      getFollowUpMessages: async () => {
        if (reviewing || !answer.trim() || !task.review) return []
        const note = task.review(answer.trim())
        if (!note) return []
        task.record('review', { failed: note.split('\n').filter((line) => line.startsWith('- ')).length })
        reviewing = true
        wrapUp = 'sent'
        return [{ role: 'user', timestamp: Date.now(), content: note }]
      },
      finishTurn: (turn) =>
        wrapUp === 'sent' && turn.message.role === 'assistant' && turn.message.stopReason === 'toolUse'
          ? { action: 'end' }
          : undefined,
      transformContext: async (messages) => {
        try {
          const summary = [
            '结构化进度（应用按已成功读取记录维护，不是模型判断）：',
            progress.length
              ? progress.map((item) => `- 已读取 ${item}`).join('\n')
              : '- 尚未完成读取',
            '原始约定、资料清单和输出格式要求见首条用户消息，始终有效。',
            '旧工具输出如已卸载，可调用 read_source 或 search_source 重新找回原文。',
          ].join('\n')
          const result = compactContext(messages, summary)
          if (result.stats.reason === 'threshold')
            task.record('context', result.stats)
          return result.messages
        } catch {
          return messages
        }
      },
    },
    (event) => {
      traced.on(event)
      if (event.type === 'message_end' && event.message.role === 'assistant') {
        const message = event.message
        // 引用修正是可选的一次请求：它出错或被截断时保留原草稿，只有中止仍让研究失败
        if (message.stopReason === 'aborted' || (message.stopReason === 'error' && !reviewing))
          task.fail(message.errorMessage || message.stopReason)
        if (message.stopReason === 'toolUse') {
          task.record(
            'decision',
            message.content.filter((c) => c.type === 'toolCall'),
          )
          if (wrapUp === null && task.lastCall?.()) wrapUp = 'pending'
        }
        if (message.stopReason === 'length' && !reviewing)
          task.fail('报告超出模型单次输出上限，未能完整输出')
        if (message.stopReason === 'stop') {
          const text = message.content
            .map((c) => (c.type === 'text' ? c.text : ''))
            .join('')
          if (!reviewing || text.trim()) answer = text
        }
      }
      if (event.type === 'tool_execution_end')
        task.record('receipt', { id: event.toolCallId, error: event.isError })
    },
    task.signal,
    (_model, context, options) => {
      if (!first) task.authorize()
      first = false
      traced.begin(model.id, context)
      return streamSimple(model, context, {
        ...options,
        apiKey: config.key,
        maxRetries: 0,
        maxTokens: MAX_OUTPUT_TOKENS,
        ...(wrapUp === 'sent' ? { toolChoice: 'none' as const } : {}),
        fetch: (url, init) => {
          task.check()
          return fetch(url, { ...init, redirect: 'error' })
        },
      })
    },
  ).finally(() => traced.close())
  return answer.trim()
}
export {
  converse,
  TOOL_RESULT_BUDGET,
  type ConverseHistoryMessage,
  type ConverseImage,
  type ConverseTool,
  type ConverseToolResult,
  type ConverseTrace,
  type ConverseUsage,
  type ModelResult,
} from './converse.js'
export { describeModelFailure, isVisionUnsupportedError } from './failure.js'
