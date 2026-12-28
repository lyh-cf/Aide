import type { AgentMessage } from '@earendil-works/pi-agent-core'
import { truncateToolText } from '../../untrusted-content.js'
type FitResult = (limit: number) => string | null
function textOf(parts: { type: string; text?: string }[]) { return parts.map(p => p.text ?? '').join('') }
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

