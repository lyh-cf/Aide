import type { BrowserActivity } from '@aide/contracts'
import type { ConverseTool } from '../../adapters/pi/index.js'
import type { ArtifactAttempt } from './artifact-attempt.js'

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

export type ArtifactToolContext = {
  turnId?: string
  delegationId?: string
  runId?: string
  unattended?: boolean
  attempt?: ArtifactAttempt
}
