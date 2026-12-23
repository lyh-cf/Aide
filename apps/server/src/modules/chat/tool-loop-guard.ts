import type { ConverseTool } from '../../adapters/pi/index.js'
import type { SpilloverStore } from '../attachments/index.js'

export const EXTERNAL_TAINT_TOOL_NAMES = new Set([
  'web_search',
  'fetch_page',
  'browser',
  'sandbox_exec',
  'file_read',
  'list_library',
  'inspect_media',
  'view_media',
])

export function wrapToolsWithSpillover(tools: ConverseTool[], spillover?: SpilloverStore): ConverseTool[] {
  if (!spillover) return tools
  return tools.map((tool) => ({
    ...tool,
    async execute(args, signal) {
      const result = await tool.execute(args, signal)
      if (typeof result === 'string') {
        return spillover.spill(result).text
      }
      if (typeof result === 'object' && result !== null && 'text' in result) {
        return {
          ...result,
          text: spillover.spill(result.text).text,
        }
      }
      return result
    },
  }))
}

function canonicalArgsJson(args: unknown): string {
  return JSON.stringify(args, (_, value) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, value[key]]),
    )
  })
}

function enclose(source: string, text: string) {
  const open = '<untrusted_web_content source="' + source + '">\n'
  const close = '\n</untrusted_web_content>'
  // Browser snapshots already have a URL-delimited envelope. Normalize it once.
  if (source === 'browser' && text.includes('<untrusted_web_content url="') && text.endsWith('</untrusted_web_content>'))
    return text.replace('<untrusted_web_content url="', '<untrusted_web_content source="browser" url="')
  return open + text.replace(/<(\/?untrusted_web_content\b)/gi, '&lt;$1') + close
}

export function guardTools(tools: ConverseTool[]): ConverseTool[] {
  const counts = new Map<string, number>()
  let last: { key: string; text: string; count: number } | undefined
  const repeatLimit = 2
  const repeated = '相同工具和参数已调用两次。停止重复调用，依据已有结果综合回答或改用其他方案。'
  function repetition(name: string, args: Record<string, unknown>) {
    const key = name + '\n' + canonicalArgsJson(args)
    const action = name === 'browser' ? String(args.action) : ''
    const stateful = ['click', 'scroll', 'press', 'wait'].includes(action)
    const previous = stateful ? (last?.key === key ? last.count : 0) : (counts.get(key) ?? 0)
    return { key, action, stateful, previous, exhausted: previous >= repeatLimit }
  }
  const clearBrowserState = (includeInputs = false) => {
    const pattern = includeInputs
      ? /"action":"(?:snapshot|screenshot|extract|type|select)"/
      : /"action":"(?:snapshot|screenshot|extract)"/
    for (const k of [...counts.keys()]) if (k.startsWith('browser\n') && pattern.test(k)) counts.delete(k)
  }
  return tools.map((tool) => ({
    ...tool,
    acceptsDelivery(args, signal) {
      if (repetition(tool.name, args).exhausted) return false
      return tool.acceptsDelivery?.(args, signal) ?? true
    },
    async execute(args, signal) {
      const { key, action, stateful, previous, exhausted } = repetition(tool.name, args)
      if (exhausted) throw Error(repeated)
      if (!stateful) {
        if (!['snapshot', 'screenshot', 'extract'].includes(action)) last = undefined
        counts.set(key, previous + 1)
      }
      if (['open', 'type', 'select', 'request_human_takeover'].includes(action)) {
        clearBrowserState(action === 'open' || action === 'request_human_takeover')
      }
      const web = ['web_search', 'fetch_page', 'browser'].includes(tool.name)
      try {
        const result = await tool.execute(args, signal)
        if (stateful) {
          const text = typeof result === 'function' ? result(30_000) ?? '' : typeof result === 'string' ? result : result.text
          const count = last?.key === key && last.text === text ? last.count + 1 : 1
          if (!last || last.key !== key || last.text !== text) clearBrowserState(true)
          last = { key, text, count }
          if (count > repeatLimit) throw Error(repeated)
        }
        if (!web) return result
        if (typeof result === 'function')
          return (limit: number) => {
            const text = result(limit - enclose(tool.name, '').length)
            return text === null ? null : enclose(tool.name, text)
          }
        if (typeof result === 'string') return enclose(tool.name, result)
        return { ...result, text: enclose(tool.name, result.text) }
      } catch (error) {
        if (!web || signal.aborted) throw error
        throw Error(enclose(tool.name, error instanceof Error ? error.message : '无法读取网页'))
      }
    },
  }))
}
