import { createHash } from 'node:crypto'
import type { SchedulePlan, Terms } from '@aide/contracts'
import type { ConverseTask, ConverseToolResult, Resume } from '../../adapters/pi/index.js'
import type { MemoryInputValue, MemoryRevisionRef, SafetyConflictRef } from '../memory/index.js'
import type { ObservationLog } from './delegation-baseline.js'
import { stripInvisibleUnicode } from '../../untrusted-content.js'

type Plan = typeof SchedulePlan._output
type TaskTerms = typeof Terms._output
type Target = { id: string; revision: string }
export type DeferredCommand =
  | { name: 'remember'; input: MemoryInputValue; targets: unknown[]; targetRevisions?: MemoryRevisionRef[]; safetyConflicts?: SafetyConflictRef[] }
  | { name: 'forget_memory'; id: string; target: unknown; targetRevision?: number }
  | { name: 'create_delegation'; terms: TaskTerms; plan: Plan; initialObservation?: ReturnType<ObservationLog['snapshot']> }
  | ({ name: 'update_delegation'; terms: TaskTerms; plan: Plan | null } & Target)
  | ({ name: 'control_delegation'; action: 'pause' | 'resume' | 'cancel' | 'stop_future' } & Target)
  | {
      name: 'set_followup_timer'
      fireAt: number
      title: string
      prompt: string
      mode: string
      timezone: string
      index: number
      originKind?: 'chat' | 'delegation' | 'timer'
      originDelegationId?: string | null
      parentTimerId?: string | null
      rootOriginId?: string | null
      originRunId?: string | null
      chainDepth?: number
    }
  | { name: 'cancel_timer'; id: string; target: unknown }
  | { name: 'tool_approval'; toolName: string; args: Record<string, unknown> }

export function createTurnTaint(historyTainted = false, persist?: () => void) {
  return {
    historyTainted, externalHistoryTainted: false, hasAttachment: false, sources: new Set<string>(),
    get taintedByExternal() { return this.sources.size > 0 },
    approvedCanonicalKeys: new Set<string>(),
    rejectedCanonicalKeys: new Set<string>(), savedMemoryKeys: new Set<string>(), timerEffectIndex: 0,
    freshReceipt: '', priorActivityJson: '', priorLoop: undefined as ConverseTask['priorLoop'],
    repetitions: new Map<string, number>(),
    resumeFrom: undefined as Resume | undefined, clarification: false,
    mark(source: string) {
      this.sources.add(source)
      persist?.()
    },
    isPrivilegedLocked() { return this.taintedByExternal || this.historyTainted || this.externalHistoryTainted },
  }
}
export type TurnTaint = ReturnType<typeof createTurnTaint>
export const backgroundBlocked = '已拦截：受外部不可信内容污染的后台运行禁止修改核心记忆、委托或跟进计时器。'

export function reviewUrls(value: unknown) {
  const urls = new Set<string>()
  JSON.stringify(value, (_, v) => {
    if (typeof v === 'string') for (const match of stripInvisibleUnicode(v).matchAll(/(?:[a-z]+:\/\/|\/\/|(?:[a-z\d-]+\.)+[a-z]{2,}\b|(?:\d{1,3}\.){3}\d{1,3}|\[[a-f\d:]+\]|[\p{L}\d-]+\.[\p{Script=Han}]{2,})[^\s<>"'，。；、）]*/giu))
      urls.add(match[0])
    return v
  })
  return [...urls]
}

export function canonicalApprovalKey(name: DeferredCommand['name'], args: unknown): string {
  return createHash('sha256')
    .update(
      JSON.stringify([name, args], (_, value) =>
        value && typeof value === 'object' && !Array.isArray(value)
          ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
          : value,
      ),
    )
    .digest('hex')
}

export function approval(lock: TurnTaint, command: DeferredCommand, summary: string, args: unknown = command): ConverseToolResult | string {
  const canonicalKey = canonicalApprovalKey(command.name, args)
  if (lock.rejectedCanonicalKeys.has(canonicalKey)) return '已拦截：用户已拒绝该操作，请勿重试。'
  const { name, ...details } = command
  if ('revision' in details) Object.assign(details, { revision: JSON.parse(details.revision) })
  return {
    text: '已提交待确认操作，等待用户批准。', defer: {
      kind: 'taint_approval', canonicalKey, command, summary,
      uiPayload: { ...details, urls: reviewUrls(details) },
    }
  }
}
