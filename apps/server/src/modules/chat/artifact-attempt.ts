import { randomUUID } from 'node:crypto'
import type { ArtifactRef } from '@aide/contracts'
import { assertSafeAttachmentMetadata, type ArtifactService } from '../artifacts/index.js'

// Keep drafts private across model/tool awaits. Only the delivery transaction can publish them.
export function beginArtifactAttempt(store: ArtifactService) {
  type Write = ReturnType<ArtifactService['createText']>
  const writes: Array<() => Write | null> = []
  const drafts = new Map<string, { title: string; currentVersion: number; content: string | null; lastAttachmentId?: string }>()
  const outputs = new Set<string>()
  // A later write can replace the draft head. Every earlier version is also published.
  const files: { attachmentId: string; artifactId: string; title: string; version: number; summary?: string }[] = []
  const cleanup = new Set<string>()
  const pending = new Set<string>()
  function releasePending() {
    for (const id of pending) {
      if (store.releasePendingBlob(id)) cleanup.add(id)
    }
    pending.clear()
  }
  const textVersions: string[] = []
  const outputTitles = new Map<string, string>()
  function reserveAttachment(id: string, created = false) {
    if (!pending.has(id)) {
      store.retainPendingBlob(id)
      pending.add(id)
    }
    if (created) cleanup.add(id)
  }
  function current(id: string) {
    const draft = drafts.get(id)
    if (!draft) return store.current(id)
    if (!draft.lastAttachmentId) return draft
    const source = store.attachmentSource(draft.lastAttachmentId)
    if (source) return { ...draft, content: source.content }
  }
  const preview = (id: string, title: string, version: number, content: string | null, lastAttachmentId?: string) => {
    drafts.set(id, { title, currentVersion: version, content, lastAttachmentId })
    return { artifact: { id, title }, version: { version } }
  }
  return {
    outputs,
    files,
    current,
    reserveAttachment,
    get size() {
      return writes.length
    },
    hasDraft(id: string) {
      return drafts.has(id)
    },
    createText(input: Parameters<ArtifactService['createText']>[0]) {
      const id = randomUUID()
      writes.push(() => store.createText(input, id))
      return preview(id, input.title, 1, input.content)
    },
    updateText(input: Parameters<ArtifactService['updateText']>[0]) {
      const base = current(input.id)
      if (!base) return null
      writes.push(() => {
        if (store.current(input.id)?.currentVersion !== base.currentVersion)
          throw Error('产物已在其他对话中修订，请重新读取后再更新')
        return store.updateText(input)
      })
      return preview(input.id, input.title?.trim() || base.title, base.currentVersion + 1, input.content)
    },
    registerAttachment(input: Parameters<ArtifactService['registerAttachment']>[0], created = false) {
      outputs.add(input.attachmentId)
      reserveAttachment(input.attachmentId, created)
      const source = store.attachmentSource(input.attachmentId)
      if (!source) throw Error('产物原件不可用或校验失败')
      const title = (input.title?.trim() || source.file.name).slice(0, 200)
      const id = outputTitles.get(title) ?? input.artifactId ?? randomUUID()
      outputTitles.set(title, id)
      const prev = drafts.get(id)
      if (prev && prev.lastAttachmentId === input.attachmentId) {
        return { artifact: { id, title }, version: { version: prev.currentVersion } }
      }
      writes.push(() => store.registerAttachment({ ...input, artifactId: id }, id))
      const version = (prev?.currentVersion ?? 0) + 1
      files.push({ attachmentId: input.attachmentId, artifactId: id, title, version, summary: input.summary })
      return preview(id, title, version, source.content, input.attachmentId)
    },
    publish(secrets?: readonly string[]) {
      const latest = new Map<string, ArtifactRef>()
      for (const write of writes) {
        const result = write()
        if (!result) throw Error('产物来源已失效')
        if (!result.version.attachmentId) textVersions.push(result.version.id)
        if (secrets) {
          const { artifact, version } = result
          assertSafeAttachmentMetadata({
            title: artifact.title, summary: version.summary, file: { name: artifact.title, type: version.mimeType },
          }, secrets, version.version, artifact.id)
        }
        latest.set(result.ref.id, result.ref)
      }
      // The surrounding transaction may still roll back. Retain files until its owner finishes.
      return [...latest.values()]
    },
    discard() {
      releasePending()
      store.discardUnpublished(textVersions, cleanup)
    },
  }
}
export type ArtifactAttempt = ReturnType<typeof beginArtifactAttempt>
