import { z } from 'zod'
import { MemoryCategory, MemoryOrigin, MemoryTier } from '@aide/contracts'
import type { ConverseTool } from '../../adapters/pi/index.js'
import { fenceExternal } from '../../untrusted-content.js'
import type { MemoryService, openLedgers } from '../memory/index.js'
import type { TurnTaint } from './taint-lock.js'
import type { MemoryRerankFn } from './runtime.js'
import { renderMemoryLine, type Memory } from './memory-context.js'

type Evidence = Memory & { contentRevision: number }
type Ledgers = ReturnType<typeof openLedgers>
const shanghaiDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' })
function expose(rows: { tainted: number }[], taint: TurnTaint, kind: 'reported' | 'task_progress', text = JSON.stringify(rows)) {
  if (!rows.some(row => row.tainted)) return text
  taint.mark(kind === 'reported' ? 'reported_items' : kind)
  return fenceExternal(kind, text)
}
export function ledgerRecap(ledger: Ledgers, taint: TurnTaint) {
  const allTasks = ledger.read()
  const allReports = ledger.reports(undefined, '', 10)
  const shownTasks = allTasks.slice(0, 8)
  const taskPayload = shownTasks.length
    ? JSON.stringify({
        tasks: shownTasks.map(t => ({
          key: t.task_key,
          status: t.status,
          revision: t.revision,
          title: t.title.slice(0, 80),
          summary: t.summary.slice(0, 140),
          ...(t.state_json && t.state_json !== '{}' ? { has_state: true } : {}),
        })),
        ...(allTasks.length > shownTasks.length ? { omitted: allTasks.length - shownTasks.length } : {}),
      })
    : ''
  const shownReports = allReports.slice(0, 8)
  const reportPayload = shownReports.length
    ? JSON.stringify({
        reported: shownReports.map(r => ({
          key: r.canonical_key,
          title: r.title.slice(0, 100),
          ...(r.source_url ? { source_url: r.source_url } : {}),
          reported_at: shanghaiDay.format(r.reported_at),
        })),
        ...(allReports.length > shownReports.length ? { omitted: allReports.length - shownReports.length } : {}),
      })
    : ''
  return [
    shownTasks.length ? '任务进度：' + expose(shownTasks, taint, 'task_progress', taskPayload) : '',
    shownReports.length ? '近期已报告：' + expose(shownReports, taint, 'reported', reportPayload) : '',
  ].filter(Boolean).join('\n')
}
export type { MemoryRerankFn }

export function memoryRetrievalTools(memory: MemoryService, ledger: Ledgers, scope: { exchange?: string; delegation?: string },
  taint: TurnTaint, clock: () => number, mode: 'foreground' | 'delegation' | 'timer', cite?: (row: Evidence) => void,
  rerankMemories?: MemoryRerankFn) {
  const tools: ConverseTool[] = []
  function add<T>(name: string, label: string, parameters: Record<string, unknown>, schema: z.ZodType<T>,
    execute: (input: T, signal: AbortSignal) => string | Promise<string>, description = label) {
    tools.push({
      name, label, description, parameters, async execute(args, signal) {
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
    {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词或自然语言问题' },
        alt_queries: { type: 'array', items: { type: 'string' }, maxItems: 3, description: '可选 1-3 个同义或跨语种改写查询' },
        category: {
          type: 'string',
          enum: ['travel', 'comms', 'schedule', 'diet', 'work', 'learning', 'lifestyle', 'device_home', 'other'],
          description: '可选按记忆目录类目过滤',
        },
        tier: { type: 'string', enum: ['core', 'episodic'] },
        origin: { type: 'string', enum: ['owner', 'assistant_inferred', 'external_untrusted'] },
        include_history: { type: 'boolean', description: '默认 false；仅当需核查已过期或已被取代的旧记录时传 true' },
        limit: { type: 'integer' },
      },
      required: ['query'],
    },
    z.strictObject({
      query: key,
      alt_queries: z.array(z.string().trim().min(1).max(200)).max(3).optional(),
      category: MemoryCategory.optional(),
      tier: MemoryTier.optional(),
      origin: MemoryOrigin.optional(),
      include_history: z.boolean().optional(),
      limit,
    }),
    async (input, signal) => {
      const queries = [input.query, ...(input.alt_queries ?? [])]
      await Promise.all(queries.map(q => memory.prepareQueryEmbedding(q, signal)))
      signal.throwIfAborted()
      const at = clock()
      const requestedLimit = Math.min(10, Math.max(1, input.limit ?? 5))
      const result = memory.recall({
        query: input.query,
        altQueries: input.alt_queries,
        category: input.category,
        tier: input.tier,
        origin: input.origin,
        includeHistory: input.include_history,
        ...scope,
        at,
        limit: rerankMemories ? Math.min(12, Math.max(requestedLimit, 10)) : requestedLimit,
        budgetChars: rerankMemories ? 6400 : 3200,
        minRelevance: 0.04,
        renderLength: m => renderMemoryLine(m, at).line.length,
      })
      if (result.items.length) {
        let rows = result.items.map(r => r.item)
        let calibrated = false
        if (rerankMemories) {
          const rr = await rerankMemories(input.query, rows.map(r => r.text), signal).catch(() => ({ ok: false as const, fallback: true as const }))
          if (rr.ok && rr.scores.length === rows.length) {
            calibrated = true
            rows = rows
              .map((row, idx) => ({ row, score: rr.scores[idx]! }))
              .filter(entry => entry.score >= rr.threshold)
              .sort((a, b) => b.score - a.score)
              .slice(0, requestedLimit)
              .map(entry => entry.row)
          } else {
            rows = rows.slice(0, requestedLimit)
          }
        }
        if (rows.length) {
          const rendered = render(rows)
          return calibrated
            ? rendered
            : `${rendered}\n（注：当前未启用精排校准，以上为粗排线索；若条目未直接印证用户所问，请如实说明未查到，切勿推测补全。）`
        }
      }
      if (!input.include_history) {
        const hint = memory.recallHistoricalHint({
          query: input.query,
          altQueries: input.alt_queries,
          category: input.category,
          tier: input.tier,
          origin: input.origin,
          ...scope,
          at,
          minRelevance: 0.04,
        })
        if (hint.count > 0) {
          const span = hint.newestAt ? `（最近变更于 ${shanghaiDay.format(hint.newestAt)}）` : ''
          return `未找到当前有效记忆，但历史归档中存在 ${hint.count} 条已过期或已被取代的相关记录${span}。若需核查旧约定请传 include_history=true；否则直接如实说明当前无有效记录并停止重复检索。`
        }
      }
      return '未找到相关记忆'
    },
    '按需检索个人长期记忆（未置顶核心偏好、过往经历、情景归纳与外部线索）。当用户询问个人偏好、约定、过往经历或涉及目录中未置顶类目时先调用；纯通用技术或百科问答不要调用。支持 category 按类目筛选、alt_queries 提供同义/跨语种改写，include_history=true 仅在需要核查已过期或已被取代的旧记录时使用。',
  )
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
