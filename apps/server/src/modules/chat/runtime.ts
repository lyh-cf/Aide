import type { DelegationService } from '../delegation/index.js'
import Database from 'better-sqlite3'
import { ArtifactRef, Profile, SchedulePlan, TurnSourceChannel } from '@aide/contracts'
import type { Account } from '../account/index.js'
import type { ArtifactService } from '../artifacts/index.js'
import { type AttachmentService, type SpilloverStore } from '../attachments/index.js'
import { type MemoryService } from '../memory/index.js'
import type { BrowserService } from '../browser/index.js'
import type { SandboxService } from '../sandbox/index.js'
import type { SearchService } from '../search/index.js'
import { type ConverseTool } from '../../adapters/pi/index.js'
import type { Observer } from '../../adapters/langfuse/index.js'

export type ActivityItem = {
  id: string
  tool: string
  label: string
  status: 'running' | 'done' | 'error'
}

export const DEFAULT_DAILY_BG_RUN_CAP = 48
export const DEFAULT_DAILY_BG_CALL_CAP = 240

export type MainDeliveryEvent = {
  turnId: string
  question: string
  answer: string
  artifacts: ArtifactRef[]
  delegationId?: string
  backgroundJobId?: string
  sourceChannel?: TurnSourceChannel
  recurring?: boolean
  manual?: boolean
  at?: number
}

export type AskTurnOptions = {
  channel?: string
  sourceChannel?: TurnSourceChannel
  unattended?: boolean
  onTurnInserted?: (turnId: string) => void
}

export type ChatOptions = {
  channelsOverview?: () => import('@aide/contracts').ChannelsOverview | null
  home?: string
  clock?: () => number
  dailyBgCallCap?: number
  dailyBgRunCap?: number
  onMainDelivery?: (delivery: MainDeliveryEvent) => void | Promise<void>
  picture?: AttachmentService['picture']
  attachments?: AttachmentService
  sandbox?: SandboxService
  browser?: BrowserService
  unattended?: boolean
  channel?: string
  artifacts?: ArtifactService
  spillover?: SpilloverStore
  extraTools?: ConverseTool[]
  search?: SearchService
  fetchPage?: (url: string, signal: AbortSignal) => Promise<{ url: string; html: boolean; body: string; truncated: boolean }>
  configureSchedule?: (delegation: string, plan: typeof SchedulePlan._output) => boolean
  notify?: (input: {
    delegation: string
    kind: string
    title: string
    body: string
    dedupeKey: string
    action: string
    onTime?: boolean
  }) => unknown
  observer?: Observer
  compactionBudget?: number
  compactionTailTokens?: number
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
  const chatClock = options.clock ?? Date.now
  const mainDeliveryListeners = new Set<(delivery: MainDeliveryEvent) => void | Promise<void>>()
  if (options.onMainDelivery) {
    mainDeliveryListeners.add(options.onMainDelivery)
  }

  function emitMainDelivery(delivery: MainDeliveryEvent) {
    for (const listener of mainDeliveryListeners) {
      try {
        void Promise.resolve(listener(delivery)).catch(() => {})
      } catch {}
    }
  }

  const answering = new Map<string, AbortController>()
  const topicQueues = new Map<number, Promise<void>>()
  const topicSlotReleases = new Map<string, () => void>()

  function enqueueTopicTask<T>(topic: number, turnId: string | null, task: () => Promise<T>): Promise<T> {
    const previous = topicQueues.get(topic)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const chained = previous ? previous.then(() => gate) : gate
    topicQueues.set(topic, chained)

    let released = false
    const releaseSlot = () => {
      if (released) return
      released = true
      if (turnId && topicSlotReleases.get(turnId) === releaseSlot) {
        topicSlotReleases.delete(turnId)
      }
      release()
      if (topicQueues.get(topic) === chained) {
        topicQueues.delete(topic)
      }
    }
    if (turnId) {
      topicSlotReleases.set(turnId, releaseSlot)
    }

    const started = previous
      ? previous.then(task)
      : (() => {
          try {
            return Promise.resolve(task())
          } catch (err) {
            return Promise.reject(err)
          }
        })()
    return started.finally(releaseSlot)
  }

  return {
    db: db as Database.Database,
    model,
    delegations,
    memory,
    getProfile,
    options,
    chatClock,
    mainDeliveryListeners,
    emitMainDelivery,
    answering,
    enqueueTopicTask,
    topicSlotReleases,
  }
}
export type ChatRuntime = ReturnType<typeof createChatRuntime>
