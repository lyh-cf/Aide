import type { AgentMessage } from '@earendil-works/pi-agent-core'

export type ContextStats = {
  reason: 'none' | 'threshold'
  beforeChars: number
  afterChars: number
  offloaded: number
  keptMessages: number
  progressChars: number
}

function textLength(content: unknown) {
  if (typeof content === 'string') return content.length
  try {
    return JSON.stringify(content).length
  } catch {
    return 0
  }
}

function messageChars(message: AgentMessage) {
  return textLength(message.content)
}

function withProgress(message: AgentMessage, progress: string): AgentMessage {
  if (message.role !== 'user') return message
  if (typeof message.content === 'string')
    return { ...message, content: `${message.content}\n\n${progress}` }
  if (Array.isArray(message.content))
    return {
      ...message,
      content: [...message.content, { type: 'text', text: `\n\n${progress}` }],
    } as AgentMessage
  return message
}

export function compactContext(
  messages: AgentMessage[],
  progress: string,
  config = {
    maxChars: Math.max(100, Number(process.env.AIDE_CONTEXT_MAX_CHARS ?? 18000)),
    keepMessages: Math.max(2, Number(process.env.AIDE_CONTEXT_KEEP_MESSAGES ?? 4)),
  },
){
  const beforeChars = messages.reduce((sum, item) => sum + messageChars(item), 0)
  const empty: ContextStats = {
    reason: 'none',
    beforeChars,
    afterChars: beforeChars,
    offloaded: 0,
    keptMessages: 0,
    progressChars: progress.length,
  }
  if (beforeChars <= config.maxChars || messages.length <= config.keepMessages)
    return { messages, stats: empty }
  const cut = messages.length - config.keepMessages
  const userIndex = messages.findIndex((message) => message.role === 'user')
  let offloaded = 0
  const compacted = messages.map((message, index) => {
    if (index === userIndex && message.role === 'user')
      return withProgress(message, progress)
    if (index < cut && message.role === 'toolResult') {
      offloaded++
      return {
        ...message,
        content: [
          {
            type: 'text',
            text: `[旧工具输出已卸载：${message.toolName} ${message.toolCallId}。可用 read_source 或 search_source 按路径与符号重新查找原文。]`,
          },
        ],
      } as AgentMessage
    }
    return message
  })
  const afterChars = compacted.reduce((sum, item) => sum + messageChars(item), 0)
  return {
    messages: compacted,
    stats: {
      reason: 'threshold' as const,
      beforeChars,
      afterChars,
      offloaded,
      keptMessages: config.keepMessages,
      progressChars: progress.length,
    },
  }
}
