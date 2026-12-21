import type { ArtifactKind } from '@aide/contracts'

export type ArtifactRow = {
  id: string
  kind: ArtifactKind
  title: string
  currentVersion: number
  turnId: string | null
  delegationId: string | null
  createdAt: number
  updatedAt: number
}

export type ArtifactVersionRow = {
  id: string
  artifactId: string
  version: number
  mimeType: string
  content: string | null
  attachmentId: string | null
  size: number
  digest: string
  summary: string
  turnId: string | null
  delegationId: string | null
  createdAt: number
}

export type ArtifactFollowupRow = {
  id: string
  artifactId: string
  version: number
  selection: string
  question: string
  answer: string
  createdAt: number
}
