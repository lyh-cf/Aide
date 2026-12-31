import { enqueueWeb, maskedPreview } from '../outbox/index.js'
import type { DelegationService } from '../delegation/index.js'
import Database from 'better-sqlite3'
import { ArtifactRef, Profile, SchedulePlan, type ToolActivity, type Turn, TurnSourceChannel } from '@aide/contracts'
import { type Account, collectForbiddenSecrets, ensureCanarySecret } from '../account/index.js'
import type { ArtifactService } from '../artifacts/index.js'
import { type AttachmentService, type SpilloverStore } from '../attachments/index.js'
import { type MemoryService } from '../memory/index.js'
import type { BrowserService } from '../browser/index.js'
import type { RetrievalService } from '../retrieval/index.js'
import type { SandboxService } from '../sandbox/index.js'
import type { SearchService } from '../search/index.js'
import {
  openCredentialVault,
  openPermissionEngine,
  type CredentialVault,
  type PermissionConfig,
  type PermissionEngine,
} from '../permissions/index.js'
import { type ConverseTool } from '../../adapters/pi/index.js'
import type { Observer } from '../../adapters/langfuse/index.js'
import type { trackSecrets } from '../../inference-guard.js'
import { drainWithin } from '../../drain.js'
import type { GuardedAsk } from './history-secrets.js'
import type { CheckpointAttempt } from './checkpoint-request.js'

export type MemoryRerankFn = (
  query: string,
  documents: string[],
  signal?: AbortSignal,
) => Promise<{ ok: true; scores: number[]; threshold: number } | { ok: false; fallback: true }>

export type ActivityItem = typeof ToolActivity._output & { id: string }
export type HealthAlert = { delegation?: string; dedupeKey: string; title: string; body: string }

export const DEFAULT_DAILY_BG_RUN_CAP = 48
export const DEFAULT_DAILY_BG_CALL_CAP = 240

export type MainDeliveryEvent = {
  turnId: string
  question: string
  answer: string
  artifacts: ArtifactRef[]
  delegationId?: string
  topic?: number
  memoryDisabled?: boolean
  significance?: number
  backgroundJobId?: string
  timerId?: string
  sourceChannel?: TurnSourceChannel
  recurring?: boolean
  onTime?: boolean
  manual?: boolean
  at?: number
}

export type AskTurnOptions = {
  channel?: string
  sourceChannel?: TurnSourceChannel
  unattended?: boolean
  onTurnInserted?: (turnId: string) => void
}

export type InboundPolicy = {
  flushReadyImBeforeWeb: () => void
  access: (id: string) => 'allow' | 'defer' | 'deny'
  rejectInTx: (id: string) => void
  enqueueReplyInTx: (id: string) => void
  enqueueBroadcastInTx?: (deliveryId: string, text: string, onTime: boolean, meta?: { kind: string; plainText?: boolean }) => boolean
  wakeOutbox?: () => void
  recover: (id: string) => void
  wake: () => void
}

export type ChatOptions = {
  channelsOverview?: () => import('@aide/contracts').ChannelsOverview | null
  home?: string
  clock?: () => number
  minTimerDelayMs?: number
  dailyTimerRunCap?: number
  dailyBgCallCap?: number
  dailyBgRunCap?: number
  onMainDelivery?: (delivery: MainDeliveryEvent) => void | Promise<void>
  picture?: AttachmentService['picture']
  attachments?: AttachmentService
  retrieval?: RetrievalService
  rerankMemories?: MemoryRerankFn
  sandbox?: SandboxService
  browser?: Pick<BrowserService, 'overview' | 'executeAction'> & Partial<Pick<BrowserService, 'endBatch' | 'inspectActionTarget'>>
  permissions?: PermissionConfig
  unattended?: boolean
  channel?: string
  artifacts?: ArtifactService
  spillover?: SpilloverStore
  extraTools?: ConverseTool[]
  search?: SearchService
  fetchPage?: (url: string, signal: AbortSignal, onNavigation?: (url: string) => void) =>
    Promise<{ url: string; html: boolean; body: string; truncated: boolean }>
  configureSchedule?: (delegation: string, plan: typeof SchedulePlan._output) => boolean
  notify?: (input: {
    delegation?: string | null
    timerId?: string | null
    topic?: number
    memoryDisabled?: boolean
    artifacts?: ArtifactRef[]
    significance?: number
    kind: string
    title: string
    body: string
    dedupeKey: string
    action: string | null
    onTime?: boolean
  }) => unknown
  observer?: Observer
  compactionBudget?: number
  compactionTailTokens?: number
  onCheckpointAttempt?: (attempt: CheckpointAttempt) => void
}

export const controlLabels: Record<string, string> = {
  pause: '暂停',
  resume: '恢复',
  cancel: '取消',
  stop_future: '停止后续执行',
}

export const LIMITS = {
  chat: { maxTurns: 20, softMs: 180000, hardMs: 240000 },
  task: { maxTurns: 24, softMs: 360000, hardMs: 480000 },
}

export function createChatRuntime(
  db: Database.Database,
  model: Account['model'],
  delegations: Pick<DelegationService, 'listScheduled' | 'createScheduled' | 'reviseTask'>,
  memory?: MemoryService,
  getProfile?: () => typeof Profile._output | null,
  options: ChatOptions = {},
) {
  const resolvedOptions: ChatOptions = options.attachments && !options.picture
    ? { ...options, picture: options.attachments.picture } : options
  const { home } = options
  if (home) ensureCanarySecret(home)
  const permissions: PermissionEngine = openPermissionEngine(options.permissions)
  const credentials: CredentialVault | null = home ? openCredentialVault(home) : null
  const chatClock = options.clock ?? Date.now
  const transactionalListeners = new Set<(delivery: MainDeliveryEvent) => void>()
  const healthAlertListeners = new Set<(alert: HealthAlert) => () => void>()
  const mainDeliveryListeners = new Set<(delivery: MainDeliveryEvent) => void | Promise<void>>()
  if (options.onMainDelivery) {
    mainDeliveryListeners.add(options.onMainDelivery)
  }

  function onMainDeliveryInTx(listener: (delivery: MainDeliveryEvent) => void) {
    transactionalListeners.add(listener)
    return () => { transactionalListeners.delete(listener) }
  }

  function emitMainDeliveryInTx(delivery: MainDeliveryEvent) {
    if (!db.inTransaction) throw Error('后台交付必须在结算事务内登记')
    // Synchronous writes participate in settlement. A failure must roll back the turn too.
    for (const listener of transactionalListeners) listener(delivery)
  }

  function onHealthAlertInTx(listener: (alert: HealthAlert) => () => void) {
    healthAlertListeners.add(listener)
    return () => { healthAlertListeners.delete(listener) }
  }

  function emitHealthAlertInTx(alert: HealthAlert) {
    if (!db.inTransaction) throw Error('巡检告警必须在结算事务内登记')
    const afterCommit = Array.from(healthAlertListeners, enqueue => enqueue(alert))
    return () => {
      for (const wake of afterCommit) {
        try { wake() } catch { /* The durable outbox will retry on its next tick. */ }
      }
    }
  }

  function emitMainDelivery(delivery: MainDeliveryEvent) {
    for (const listener of mainDeliveryListeners) {
      try {
        void Promise.resolve(listener(delivery)).catch(() => {})
      } catch {}
    }
  }

  // A retry keeps the timeline rowid but takes a fresh position at the back of the queue.
  const register = db.prepare(`UPDATE turns SET runPhase='queued',
    admissionSeq=CASE WHEN ? AND admissionSeq IS NOT NULL THEN admissionSeq ELSE
      (SELECT COALESCE(MAX(admissionSeq),0)+1 FROM turns WHERE admissionSeq IS NOT NULL) END,
    secretBlocked=?, unattended=? WHERE id=? AND kind='chat' AND state='writing'`)
  function recordAdmission(input: GuardedAsk, unattended = false, recovering = false) {
    if (!db.inTransaction || !register.run(Number(recovering), Number(Boolean(input.secretBlocked)), Number(unattended), input.id).changes)
      throw Error('对话准入未能写入')
  }

  let closing = false
  let inbox: InboundPolicy | undefined
  function beginShutdown() { closing = true }

  const answering = new Map<string, { stop: AbortController; secrets: ReturnType<typeof trackSecrets> }>()
  const topicQueues = new Map<number, Promise<void>>()
  const anonymous = new Map<Promise<void>, () => void>()
  // A synchronous retry may overwrite a stopped generation before its waiters resume.
  type StoppedTurn = typeof Turn._output
  const topicSlotReleases = new Map<string, (snapshot?: StoppedTurn) => void>()
  const turnCompletions = new Map<string, Promise<StoppedTurn | undefined>>()

  async function shutdown(timeoutMs = 3000, interrupt?: () => void) {
    beginShutdown()
    if (await drainWithin([...turnCompletions.values(), ...anonymous.keys()], timeoutMs)) return
    try {
      interrupt?.()
    } finally {
      for (const cancel of topicSlotReleases.values()) cancel()
      for (const cancel of anonymous.values()) cancel()
      for (const { stop } of answering.values()) stop.abort()
    }
  }

  async function enqueueTopicTask<T>(topic: number, turnId: string | null, task: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    if (closing) return
    const controller = new AbortController()
    const previous = topicQueues.get(topic)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    topicQueues.set(topic, gate)

    let started = false
    let cancelled = false
    let complete: ((snapshot?: StoppedTurn) => void) | undefined
    const finish = (snapshot?: StoppedTurn) => {
      if (turnId && topicSlotReleases.get(turnId) === cancel) {
        topicSlotReleases.delete(turnId)
        turnCompletions.delete(turnId)
        complete?.(snapshot)
      }
    }
    const cancel = (snapshot?: StoppedTurn) => {
      cancelled = true
      controller.abort()
      finish(snapshot)
      // A cancelled waiter must still pass its predecessor's gate before waking the next task.
      if (started) releaseSlot()
    }
    const releaseSlot = () => {
      anonymous.delete(gate)
      release()
      if (topicQueues.get(topic) === gate) topicQueues.delete(topic)
    }
    if (turnId) {
      const done = new Promise<StoppedTurn | undefined>(resolve => { complete = resolve })
      topicSlotReleases.set(turnId, cancel)
      turnCompletions.set(turnId, done)
    }
    try {
      if (previous) await previous
      if (cancelled || (!turnId && closing)) return
      started = true
      if (!turnId) anonymous.set(gate, cancel)
      return await task(controller.signal)
    } finally {
      finish()
      releaseSlot()
    }
  }

  return {
    db: db as Database.Database,
    model,
    forbiddenSecrets: home ? () => collectForbiddenSecrets(home, model.connection()?.key) : model.forbiddenSecrets,
    delegations,
    memory,
    getProfile,
    options: { ...resolvedOptions, notify(input: Parameters<NonNullable<ChatOptions['notify']>>[0]) {
      const safe = input.memoryDisabled ? { ...input, ...maskedPreview(input.kind) } : input
      return options.notify ? options.notify(safe) : enqueueWeb(db, safe, chatClock())
    } },
    chatClock,
    permissions,
    credentials,
    onMainDeliveryInTx,
    emitMainDeliveryInTx,
    onHealthAlertInTx,
    emitHealthAlertInTx,
    mainDeliveryListeners,
    emitMainDelivery,
    answering,
    get inbox() { return inbox },
    bindInbox(policy: InboundPolicy) { inbox = policy },
    recordAdmission,
    accepting: () => !closing,
    beginShutdown,
    shutdown,
    topicSlotReleases,
    turnCompletions,
    enqueueTopicTask,
  }
}
export type ChatRuntime = ReturnType<typeof createChatRuntime>
