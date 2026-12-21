import type { ArtifactAttempt } from './artifact-attempt.js'

export type ArtifactToolContext = {
  turnId?: string
  delegationId?: string
  runId?: string
  unattended?: boolean
  attempt?: ArtifactAttempt
}
