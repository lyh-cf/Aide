import type { AgentMessage } from '@earendil-works/pi-agent-core'
import { truncateToolText } from '../../untrusted-content.js'
type FitResult = (limit: number) => string | null
function textOf(parts: { type: string; text?: string }[]) { return parts.map(p => p.text ?? '').join('') }
/** 工具结果在上下文中保留的应急兜底总字数；超出时从最早的结果开始替换为占位说明。 */
export const TOOL_RESULT_BUDGET = 48000
/** 单轮工具结果允许占用的上下文窗口比例（T2 不可变首次投影，防止轮内频繁改写前缀击穿 KV Cache）。 */
export const TURN_TOOL_TOKEN_SHARE = 0.45

export function resolveTurnToolBudgetChars(contextTokens = 128_000): number {
  return Math.max(TOOL_RESULT_BUDGET, Math.floor(contextTokens * TURN_TOOL_TOKEN_SHARE * 2.2))
}

/**
 * T2 不可变首次投影：
 * - 每条新到达的 toolResult 在首次进入上下文时根据当前剩余预算做一次投影并冻结（缓存在 projected 中）；
 * - 已冻结的早期 toolResult 在后续步骤绝不原地改写，保持轮内 Prompt Cache 前缀字节级稳定；
 * - 保留所有非文本块（例如图片），仅当总字数逼近应急上限时才回退到 clearOldToolResults。
 */
export function applyImmutableToolProjection(
  messages: AgentMessage[],
  projected: WeakMap<object, AgentMessage>,
  options: {
    maxTurnChars?: number
    formats?: WeakMap<object, FitResult>
    footers?: WeakMap<object, string>
  } = {},
): AgentMessage[] {
  const maxTurnChars = options.maxTurnChars ?? resolveTurnToolBudgetChars()
  const out = [...messages]
  let usedChars = 0

  for (let i = 0; i < out.length; i++) {
    const message = out[i]!
    if (message.role !== 'toolResult') continue
    const cached = projected.get(message.content)
    const footer = options.footers?.get(message.content) ?? ''
    if (cached && !footer) {
      out[i] = cached
      usedChars += textOf(cached.content as { type: string; text?: string }[]).length
      continue
    }
    const baseText = cached
      ? textOf(cached.content as { type: string; text?: string }[])
      : message.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('\n')
    const normalized = baseText.trim() ? baseText : '（工具没有返回正文）'
    const remaining = maxTurnChars - usedChars - footer.length
    if (remaining < 240) {
      return clearOldToolResults(messages, maxTurnChars, options.formats, options.footers)
    }
    let finalText = normalized
    if (!cached && normalized.length > remaining) {
      const fit = options.formats?.get(message.content)
      const omitted = `[${message.toolName} 首次投影已压缩（原 ${normalized.length} 字），完整输出请按回执中的 spillover 或 result_ref 分页读取。]`
      const formatted = fit ? fit(remaining) : null
      finalText = formatted && formatted.length <= remaining ? formatted : truncateToolText(normalized, remaining, omitted)
    }
    const images = message.content.filter((part) => part.type === 'image')
    const projectedMsg: AgentMessage =
      finalText === textOf(message.content) && !footer
        ? message
        : { ...message, content: [{ type: 'text', text: finalText + footer }, ...images] }
    if (!cached) {
      const baseFrozen: AgentMessage =
        finalText === textOf(message.content)
          ? message
          : { ...message, content: [{ type: 'text', text: finalText }, ...images] }
      projected.set(message.content, baseFrozen)
    }
    out[i] = projectedMsg
    usedChars += finalText.length + footer.length
  }

  if (usedChars > maxTurnChars) {
    return clearOldToolResults(messages, maxTurnChars, options.formats, options.footers)
  }
  return out
}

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
      const images = text !== row.omitted ? row.message.content.filter(part => part.type === 'image') : []
      out[row.index] = { ...row.message, content: [{ type: 'text', text: text + row.footer }, ...images] }
    }
  }
  return out
}

