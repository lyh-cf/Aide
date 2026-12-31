import { z } from 'zod'
import { DelegationCheckOutcome, ScheduleState } from './delegation.js'

const count = z.number().int().nonnegative()
const timestamp = z.number().int()
const runState = z.enum(['queued', 'running', 'paused', 'deferred', 'retry', 'cancelled', 'failed', 'succeeded'])
const states = z.record(z.string(), count)

export const DreamSummary = z.object({
  lastRunAt: timestamp.nullable(),
  lastStatus: z.enum(['running', 'completed', 'failed', 'skipped']).nullable(),
  totalCompleted: count, activeTaskProgress: count, activeReportedItems: count,
  stats: states.optional(), error: z.string().nullable().optional(),
})
const deliveries = z.object({ pending: count, sent: count, failed: count })
export const DiagnosticsOverview = z.object({
  outboxBySurface: z.object({ web: deliveries, feishu: deliveries, telegram: deliveries }),
  runOutcomes: z.object({ delivered: count, silent: count, deferred: count, failed: count, cancelled: count }),
  dreaming: DreamSummary.optional(),
  runs: z.array(z.object({
    id: z.string(), delegation: z.string(), state: runState, attempts: count, calls: count,
    inputTokens: count, outputTokens: count, cacheTokens: count, lastError: z.string().nullable(),
    created: timestamp, finished: timestamp.nullable(), outcome: DelegationCheckOutcome.nullable(),
  })),
  attempts: z.array(z.object({
    run: z.string(), attempt: count, revision: count, state: runState,
    started: timestamp, finished: timestamp.nullable(), calls: count,
  })),
  eventCounts: z.array(z.object({ kind: runState, count })),
  schedules: z.array(z.object({
    delegation: z.string(), status: ScheduleState.shape.status, nextRun: timestamp.nullable(),
    lastRun: timestamp.nullable(), missed: count,
  })),
  timers: z.object({
    pending: count, running: count, deferred: count.default(0), retry: count, done: count, cancelled: count, failed: count,
  }).default({ pending: 0, running: 0, deferred: 0, retry: 0, done: 0, cancelled: 0, failed: 0 }),
  promptCache: z.object({
    inputTokens: count, outputTokens: count, cacheReadTokens: count, cacheWriteTokens: count,
    hitRate: z.number().min(0).max(1),
  }),
  channels: z.object({
    inboundByState: states, outboxByState: states, pendingOutbox: count, failedOutbox: count, outboxRetryBacklog: count,
  }),
  compaction: z.object({
    topicCount: count, checkpointCount: count, activeCoreMemories: count, activeEpisodicMemories: count,
  }),
  storage: z.object({
    journalMode: z.string(), pageCount: count, pageSizeBytes: count, approxBytes: count, pendingSandboxSettlements: count,
  }),
  security: z.object({
    taintedTurns: count, historyTaintedTurns: count, interruptedTurns: count, readFailedStreaks: count,
  }),
  secretsIncluded: z.literal(false),
})
export type DiagnosticsOverview = z.infer<typeof DiagnosticsOverview>
