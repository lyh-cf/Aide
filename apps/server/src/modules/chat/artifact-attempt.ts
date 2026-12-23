import { randomUUID } from 'node:crypto'
import type { ArtifactRef } from '@aide/contracts'
import type { ArtifactService } from '../artifacts/index.js'

// Keep drafts private across model/tool awaits. Only the delivery transaction can publish them.
export function beginArtifactAttempt(store: ArtifactService) {
  type Write = ReturnType<ArtifactService['createText']>
  const writes: Array<() => Write | null> = []
  const drafts = new Map<string, { title: string; currentVersion: number; lastAttachmentId?: string }>()
  const outputs = new Set<string>()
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
  const preview = (id: string, title: string, version: number, lastAttachmentId?: string) => {
    drafts.set(id, { title, currentVersion: version, lastAttachmentId })
    return { artifact: { id, title }, version: { version } }
  }
  return {
    outputs,
    get size() {
      return writes.length
    },
    has(id: string) {
      return drafts.has(id) || store.has(id)
    },
    createText(input: Parameters<ArtifactService['createText']>[0]) {
      const id = randomUUID()
      writes.push(() => store.createText(input, id))
      return preview(id, input.title, 1)
    },
    updateText(input: Parameters<ArtifactService['updateText']>[0]) {
      const base = drafts.get(input.id) ?? store.get(input.id)
      if (!base) return null
      writes.push(() => {
        if (store.get(input.id)?.currentVersion !== base.currentVersion)
          throw Error('产物已在其他对话中修订，请重新读取后再更新')
        return store.updateText(input)
      })
      return preview(input.id, input.title?.trim() || base.title, base.currentVersion + 1)
    },
    registerAttachment(input: Parameters<ArtifactService['registerAttachment']>[0], created = false) {
      const title = input.title ?? input.attachmentId
      const id = outputTitles.get(title) ?? randomUUID()
      outputTitles.set(title, id)
      outputs.add(input.attachmentId)
      if (!pending.has(input.attachmentId)) {
        store.retainPendingBlob(input.attachmentId)
        pending.add(input.attachmentId)
      }
      if (created) cleanup.add(input.attachmentId)
      const prev = drafts.get(id)
      if (prev && prev.lastAttachmentId === input.attachmentId) {
        return { artifact: { id, title }, version: { version: prev.currentVersion } }
      }
      writes.push(() => store.registerAttachment({ ...input, artifactId: id }, id))
      return preview(id, title, (prev?.currentVersion ?? 0) + 1, input.attachmentId)
    },
    publish() {
      const latest = new Map<string, ArtifactRef>()
      for (const write of writes) {
        const result = write()
        if (!result) throw Error('产物来源已失效')
        if (!result.version.attachmentId) textVersions.push(result.version.id)
        latest.set(result.ref.id, result.ref)
      }
      releasePending()
      return [...latest.values()]
    },
    discard() {
      releasePending()
      store.discardUnpublished(textVersions, cleanup)
    },
  }
}
export type ArtifactAttempt = ReturnType<typeof beginArtifactAttempt>
