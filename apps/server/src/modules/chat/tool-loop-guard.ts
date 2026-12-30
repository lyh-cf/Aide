import { TOOL_RESULT_BUDGET, type ConverseTool } from '../../adapters/pi/index.js'
import { isSecretFailure } from '../../inference-guard.js'
import type { SpilloverStore } from '../attachments/index.js'
import { fenceExternal } from '../../untrusted-content.js'
import { SandboxReceipt } from './tool-context.js'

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

export const isExternalTool = (name: string) => EXTERNAL_TAINT_TOOL_NAMES.has(name) || name.startsWith('browser_')

class RepeatedCall extends Error {}

type Result = Awaited<ReturnType<ConverseTool['execute']>>
type CheckResult = (text: string, source?: string, refit?: boolean) => void
export type SpilloverReceiptHook = (info: {
  spilloverId: string
  toolName: string
  rawLength: number
  summary: string
  tainted: boolean
}) => string | null

// Single source of truth for execution tools allowed to register 7-day tool_result_refs
// and replay in historical evidence blocks. Excludes list_library, session_search, file_read, memory_*, artifact/media tools.
const BASE_EVIDENCE_TOOLS = new Set(['web_search', 'fetch_page', 'browser'])
const ARTIFACT_CAPABLE_EVIDENCE_TOOLS = new Set(['web_search', 'fetch_page', 'browser', 'sandbox_exec'])
const NON_SPILLOVER_BUILTIN_TOOLS = new Set([
  'file_read',
  'list_library',
  'session_search',
  'memory_search',
  'memory_read',
  'remember',
  'forget_memory',
  'create_artifact',
  'update_artifact',
  'inspect_media',
  'view_media',
  'list_delegations',
  'create_delegation',
  'update_delegation',
  'control_delegation',
  'list_timers',
  'set_followup_timer',
  'cancel_timer',
  'ask_user',
  'notify_user',
  'task_progress_read',
  'task_progress_update',
  'reported_check',
  'mark_reported',
])

export function isAllowedEvidenceTool(toolName: string, allowArtifacts: boolean): boolean {
  return (allowArtifacts ? ARTIFACT_CAPABLE_EVIDENCE_TOOLS : BASE_EVIDENCE_TOOLS).has(toolName)
}

function renderResult(
  result: Result,
  spillover?: SpilloverStore,
  source?: string,
  check?: CheckResult,
  toolName?: string,
  onSpill?: SpilloverReceiptHook,
): Result {
  const render = (raw: string): { text: string; recoveryReceipt?: string } => {
    check?.(raw, source)
    const allowSpill = !toolName || !NON_SPILLOVER_BUILTIN_TOOLS.has(toolName)
    const spilled = allowSpill ? spillover?.spill(raw) : undefined
    let text = spilled?.text ?? raw
    const receiptParts: string[] = []
    if (spilled?.spilled && spilled.id) {
      receiptParts.push(`[完整输出已写入溢出文件 spillover:${spilled.id}，可用 file_read 分页读取]`)
      if (onSpill && toolName && isAllowedEvidenceTool(toolName, true)) {
        const refId = onSpill({
          spilloverId: spilled.id,
          toolName,
          rawLength: raw.length,
          summary: raw.replace(/\s+/g, ' ').trim().slice(0, 280).replace(/[\uD800-\uDBFF]$/, ''),
          tainted: Boolean(source),
        })
        if (refId) {
          const refLine = `[跨轮回读索引: result_ref=${refId}（7天内可用 session_search 传入 result_ref="${refId}" 授权回读）]`
          text += `\n${refLine}`
          receiptParts.push(refLine)
        }
      }
    }
    const fenced = source ? fenceExternal(source, text, raw) : text
    return receiptParts.length ? { text: fenced, recoveryReceipt: receiptParts.join('\n') } : { text: fenced }
  }
  if (typeof result === 'string') {
    const rendered = render(result)
    return rendered.recoveryReceipt ? rendered : rendered.text
  }
  if (typeof result === 'object') {
    const rendered = render(result.text)
    return {
      ...result,
      text: rendered.text,
      ...(rendered.recoveryReceipt ? { recoveryReceipt: rendered.recoveryReceipt } : {}),
    }
  }
  if (!source) return result
  const full = result(TOOL_RESULT_BUDGET * 2)
  if (full) check?.(full, source)
  const overhead = fenceExternal(source, '', full ?? '').length
  return limit => {
    let available = limit - overhead
    for (let pass = 0; pass < 2 && available > 0; pass++) {
      const body = result(available)
      if (body === null || body.length > available) return null
      if (body !== full) check?.(body, source, true)
      const text = fenceExternal(source, body, full ?? body)
      if (text.length <= limit) return text
      available -= text.length - limit
    }
    return null
  }
}

export function wrapToolsWithSpillover(
  tools: ConverseTool[],
  spillover?: SpilloverStore,
  check?: CheckResult,
  onSpill?: SpilloverReceiptHook,
): ConverseTool[] {
  return tools.map(tool => {
    const external = isExternalTool(tool.name) || tool.name === 'session_search' || tool.name === 'list_delegations' || tool.name === 'list_timers'
    if (!external && !spillover) return tool
    return {
      ...tool,
      async execute(args, signal) {
        try {
          return renderResult(await tool.execute(args, signal), spillover, external ? tool.name : undefined, check, tool.name, onSpill)
        } catch (error) {
          if (!external || signal.aborted || error instanceof RepeatedCall || isSecretFailure(error)) throw error
          const message = error instanceof Error ? error.message : '无法读取外部资料'
          check?.(message, tool.name)
          throw Error(fenceExternal(tool.name, message))
        }
      },
    }
  })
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

export function guardTools(tools: ConverseTool[], spillover?: SpilloverStore, check?: CheckResult,
  counts = new Map<string, number>(), onSpill?: SpilloverReceiptHook): ConverseTool[] {
  let last: { key: string; text: string; count: number } | undefined
  const repeatLimit = 2
  const repeated = '已拦截：相同工具和参数已调用两次。停止重复调用，依据已有结果综合回答或改用其他方案。'
  const filePrefix = (id: unknown) => 'file_read\n' + String(id).trim().replace(/^artifact:/, '') + '\n'
  function reset(prefix: string) {
    for (const key of counts.keys()) if (key.startsWith(prefix)) counts.delete(key)
  }
  function repetition(name: string, args: Record<string, unknown>) {
    const key = (name === 'file_read' ? filePrefix(args.attachment_id) : name + '\n') + canonicalArgsJson(args)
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
  const guarded = tools.map((tool): ConverseTool => ({
    ...tool,
    acceptsDelivery(args, signal) {
      if (repetition(tool.name, args).exhausted) return false
      return tool.acceptsDelivery?.(args, signal) ?? true
    },
    async execute(args, signal) {
      const { key, action, stateful, previous, exhausted } = repetition(tool.name, args)
      if (exhausted) throw new RepeatedCall(repeated)
      if (!stateful) {
        if (!['snapshot', 'screenshot', 'extract'].includes(action)) last = undefined
        counts.set(key, previous + 1)
      }
      if (['open', 'type', 'select', 'request_human_takeover'].includes(action)) {
        clearBrowserState(action === 'open' || action === 'request_human_takeover')
      }
      const result = await tool.execute(args, signal)
      if (['create_delegation', 'update_delegation', 'control_delegation'].includes(tool.name)) reset('list_delegations\n')
      if (['set_followup_timer', 'cancel_timer'].includes(tool.name)) reset('list_timers\n')
      if (['create_artifact', 'update_artifact', 'sandbox_exec'].includes(tool.name)) reset('list_library\n')
      if (tool.name === 'update_artifact') reset(filePrefix(args.id))
      if (result instanceof SandboxReceipt) {
        for (const id of result.artifactIds) reset(filePrefix(id))
        return result.text
      }
      if (stateful) {
        const text = typeof result === 'function' ? result(30_000) ?? '' : typeof result === 'string' ? result : result.text
        const count = last?.key === key && last.text === text ? last.count + 1 : 1
        if (!last || last.key !== key || last.text !== text) clearBrowserState(true)
        last = { key, text, count }
        if (count > repeatLimit) throw new RepeatedCall(repeated)
      }
      return result
    },
  }))
  return wrapToolsWithSpillover(guarded, spillover, check, onSpill)
}
