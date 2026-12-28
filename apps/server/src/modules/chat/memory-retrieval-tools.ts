import { z } from 'zod'
import { MemoryOrigin, MemoryTier } from '@aide/contracts'
import type { ConverseTool } from '../../adapters/pi/index.js'
import { fenceExternal } from '../../untrusted-content.js'
import type { MemoryService, openLedgers } from '../memory/index.js'
import type { TurnTaint } from './taint-lock.js'
import { renderMemoryLine, type Memory } from './memory-context.js'

type Evidence = Memory & { contentRevision: number }
type Ledgers = ReturnType<typeof openLedgers>
function expose(rows: { tainted: number }[], taint: TurnTaint, kind: 'reported' | 'task_progress', text = JSON.stringify(rows)) {
  if (!rows.some(row => row.tainted)) return text
  taint.mark(kind === 'reported' ? 'reported_items' : kind)
  return fenceExternal(kind, text)
}
export function ledgerRecap(ledger: Ledgers, taint: TurnTaint) {
  const tasks = ledger.read(), reports = ledger.reports()
  return [tasks.length ? '任务进度：' + expose(tasks, taint, 'task_progress', JSON.stringify(tasks).slice(0, 600)) : '',
  reports.length ? '近期已报告：' + expose(reports, taint, 'reported', reports.map(r => r.title).join('\n').slice(0, 400)) : ''].filter(Boolean).join('\n')
}
export function memoryRetrievalTools(memory: MemoryService, ledger: Ledgers, scope: { exchange?: string; delegation?: string },
  taint: TurnTaint, clock: () => number, mode: 'foreground' | 'delegation' | 'timer', cite?: (row: Evidence) => void) {
  const tools: ConverseTool[] = []
  function add<T>(name: string, label: string, parameters: Record<string, unknown>, schema: z.ZodType<T>,
    execute: (input: T, signal: AbortSignal) => string | Promise<string>) {
    tools.push({
      name, label, description: label, parameters, async execute(args, signal) {
        signal.throwIfAborted()
        return execute(schema.parse(args), signal)
      }
    })
  }
  function render(rows: Evidence[]) {
    return rows.map(row => {
      cite?.(row)
      const line = renderMemoryLine(row, clock()).line
      if (row.origin !== 'external_untrusted') return line
      taint.mark('external_memory')
      return fenceExternal('memory', line)
    }).join('\n') || '未找到相关记忆'
  }
  const key = z.string().trim().min(1).max(2048)
  const limit = z.number().int().optional()
  add('memory_search', '按需检索个人记忆',
    { type: 'object', properties: { query: { type: 'string' }, tier: { type: 'string', enum: ['core', 'episodic'] }, origin: { type: 'string', enum: ['owner', 'assistant_inferred', 'external_untrusted'] }, limit: { type: 'integer' } }, required: ['query'] },
    z.strictObject({ query: key, tier: MemoryTier.optional(), origin: MemoryOrigin.optional(), limit }), async (input, signal) => {
      await memory.prepareQueryEmbedding(input.query, signal)
      signal.throwIfAborted()
      const at = clock()
      return render(memory.recall({
        ...input, ...scope, at, limit: Math.min(10, Math.max(1, input.limit ?? 5)), budgetChars: 3200,
        minRelevance: 0.04, renderLength: m => renderMemoryLine(m, at).line.length
      }).items.map(r => r.item))
    })
  add('task_progress_read', '读取任务进度',
    { type: 'object', properties: { task_key: { type: 'string' } } },
    z.strictObject({ task_key: key.optional() }),
    input => expose(ledger.read(input.task_key), taint, 'task_progress'))
  add('reported_check', '检查已报告条目',
    { type: 'object', properties: { keys: { type: 'array', items: { type: 'string' } }, query: { type: 'string' }, limit: { type: 'integer' } } },
    z.strictObject({ keys: z.array(key).max(20).optional(), query: key.optional(), limit }),
    input => expose(ledger.reports(input.keys, input.query, Math.min(20, Math.max(1, input.limit ?? 5))), taint, 'reported'))
  if (mode === 'timer') return tools
  add('memory_read', '按 ID 读取记忆',
    { type: 'object', properties: { ids: { type: 'array', items: { type: 'string' } } }, required: ['ids'] },
    z.strictObject({ ids: z.array(z.uuid()).min(1).max(10) }),
    input => render(memory.visibleByIds(input.ids, { ...scope, at: clock() })))
  add('task_progress_update', '保存任务进度',
    { type: 'object', properties: { task_key: { type: 'string' }, title: { type: 'string' }, summary: { type: 'string' }, state: { type: 'object' }, status: { type: 'string', enum: ['active', 'blocked', 'completed', 'archived'] }, expected_revision: { type: 'integer' }, ...(mode === 'foreground' ? { scope: { type: 'string', enum: ['topic', 'global'] } } : {}) }, required: ['task_key', 'title', 'summary'] },
    z.strictObject({
      task_key: key, title: key, summary: z.string(), state: z.record(z.string(), z.unknown()).optional(),
      status: z.enum(['active', 'blocked', 'completed', 'archived']).optional(), expected_revision: z.number().int().optional(),
      ...(mode === 'foreground' ? { scope: z.enum(['topic', 'global']).optional() } : {})
    }), input => JSON.stringify(ledger.update({ ...input, scope: input.scope === "global" ? "global" : "topic" }, taint.isPrivilegedLocked())))
  if (mode === 'delegation') add('mark_reported', '暂存交付去重条目',
    { type: 'object', properties: { key: { type: 'string' }, title: { type: 'string' }, summary: { type: 'string' }, source_url: { type: 'string' } }, required: ['key', 'title'] },
    z.strictObject({ key, title: key, summary: z.string().optional(), source_url: key.optional() }), input => {
      ledger.stage(input)
      return '已暂存'
    })
  return tools
}
