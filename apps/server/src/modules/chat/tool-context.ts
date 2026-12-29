import type { BrowserActivity } from '@aide/contracts'
import type { ConverseTool } from '../../adapters/pi/index.js'
import type { trackSecrets } from '../../inference-guard.js'
import type { ArtifactAttempt } from './artifact-attempt.js'

// Registration receipts are local metadata. Never infer writes by parsing sandbox stdout.
export class SandboxReceipt {
  constructor(readonly text: string, readonly artifactIds: string[]) {}
}

type BrowserProgress = {
  batchKey: string
  onStaleRef: () => void
  onActivity: (activity: BrowserActivity) => void
  onWaiting: (waiting: boolean) => void
}

export type WorkTool = Omit<ConverseTool, 'execute'> & {
  execute: (
    args: Record<string, unknown>,
    signal: AbortSignal,
    progress?: BrowserProgress,
  ) => ReturnType<ConverseTool['execute']>
}

export type ArtifactSource = { id: string; head?: number; currentVersion: number; attachmentId: string | null }
export type ReadSources = {
  media: Set<string>
  mediaSnapshot?(db: import('better-sqlite3').Database, id: string): void
  artifact(source: ArtifactSource): void
}

export type ArtifactToolContext = {
  sources?: ReadSources
  canSearchHistory?: boolean
  memoryDisabled?: boolean
  turnId?: string
  generation?: number
  cutoffTurnId?: string
  delegationId?: string
  runId?: string
  unattended?: boolean
  attempt?: ArtifactAttempt
  secrets?: ReturnType<typeof trackSecrets>
}

export function artifactScope(topic: number, context?: ArtifactToolContext) {
  return {
    privateTopic: context?.delegationId || context?.attempt ? null : topic,
    cutoffTurnId: context?.cutoffTurnId ?? (context?.delegationId ? undefined : context?.turnId),
  }
}
