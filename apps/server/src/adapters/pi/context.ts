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

// 超过阈值时从最早的工具正文开始卸载，回到阈值内即停止；最近 keepMessages 条消息始终保留原文
export function compactContext(
  messages: AgentMessage[],
  progress: string,
  config = {
    maxChars: Math.max(100, Number(process.env.AIDE_CONTEXT_MAX_CHARS ?? 96000)),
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
    progressChars: 0,
  }
  if (beforeChars <= config.maxChars || messages.length <= config.keepMessages)
    return { messages, stats: empty }
  const cut = messages.length - config.keepMessages
  const userIndex = messages.findIndex((message) => message.role === 'user')
  let offloaded = 0
  const compacted = [...messages]
  let total = beforeChars
  if (userIndex >= 0 && progress) {
    const user = messages[userIndex]!
    const updated = withProgress(user, progress)
    compacted[userIndex] = updated
    total += messageChars(updated) - messageChars(user)
  }
  for (let index = 0; index < cut && total > config.maxChars; index++) {
    const message = compacted[index]!
    if (message.role !== 'toolResult') continue
    const placeholder = {
      ...message,
      content: [
        {
          type: 'text',
          text: `[旧工具输出已卸载：${message.toolName} ${message.toolCallId}。可用 read_source 或 search_source 按路径与符号重新查找原文。]`,
        },
      ],
    } as AgentMessage
    const saved = messageChars(message) - messageChars(placeholder)
    if (saved <= 0) continue
    total -= saved
    compacted[index] = placeholder
    offloaded++
  }
  if (total >= beforeChars)
    return { messages, stats: { ...empty, reason: 'threshold' as const, keptMessages: config.keepMessages } }
  return {
    messages: compacted,
    stats: {
      reason: 'threshold' as const,
      beforeChars,
      afterChars: total,
      offloaded,
      keptMessages: config.keepMessages,
      progressChars: userIndex >= 0 ? progress.length : 0,
    },
  }
}
