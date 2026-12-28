import { hash } from 'node:crypto'
import { visibleArtifact } from '../artifacts/index.js'
import { replayTurns } from '../history/index.js'
import { mediaReader } from './media-access.js'
import { renderMemoryLine, type Entry } from './memory-context.js'
import type { ChatRuntime } from './runtime.js'
import type { ArtifactSource, ReadSources } from './tool-context.js'

type Revision = { id: string; generation: number | null }
type HistoryRef = { turnId: string; topicId: number }
type Listing = ReturnType<ChatRuntime['delegations']['listScheduled']>

export function activeWindow(turns: readonly Revision[], epoch: number) {
  return JSON.stringify([epoch, turns.map(t => [t.id, t.generation])])
}

// Search can include archived turns and other topics outside the active window.
// Retain the selected references and a digest, without a second copy of the text.
function historySignature(db: ChatRuntime['db'], refs: HistoryRef[]) {
  const rows = db.prepare(`SELECT t.id, t.generation, t.topic, c.title, t.kind, t.created, t.compacted,
      t.state, t.tainted, t.history_tainted, t.replayQuestion, t.replayAnswer
    FROM json_each(?) r JOIN ${replayTurns} t ON t.id=r.value->>'turnId' AND t.topic=r.value->>'topicId'
    JOIN chat_topics c ON c.id=t.topic
    WHERE t.memoryDisabled=0 AND t.state!='writing' AND t.kind IN ('chat','task') ORDER BY r.key`)
    .all(JSON.stringify(refs))
  return rows.length === refs.length ? hash('sha256', JSON.stringify(rows)) : undefined
}

function listingSignature(items: Listing) {
  // Pausing a schedule or completing a check can change the listing without a new revision.
  return hash('sha256', JSON.stringify(items.map(d => [
    d.id, d.revision, d.state, d.terms.goal, d.schedule, d.lastCheckOutcome, d.silentChecksCount, d.consecutiveReadFailures,
  ])))
}

// Record identifiers at the point of access, before any untrusted text is rendered.
// Replay requires today's permissions at the original turn's visibility boundary.
export class ParentSources implements ReadSources {
  readonly media = new Set<string>()
  readonly artifacts = new Map<string, ArtifactSource>()
  private readonly searches: { refs: HistoryRef[]; signature?: string }[] = []
  private readonly listings: string[] = []
  memories: readonly Entry[] = []

  history(db: ChatRuntime['db'], turns: readonly HistoryRef[]) {
    if (!turns.length) return
    const refs = turns.map(({ turnId, topicId }) => ({ turnId, topicId }))
    this.searches.push({ refs, signature: historySignature(db, refs) })
  }

  listing(items: Listing) {
    this.listings.push(listingSignature(items))
  }

  artifact({ id, currentVersion, attachmentId }: ArtifactSource) {
    // Replayed tools can report v1 after v2 has already been restored.
    if ((this.artifacts.get(id)?.currentVersion ?? 0) > currentVersion) return
    this.artifacts.set(id, { id, currentVersion, attachmentId })
  }

  available({ db, memory, delegations }: ChatRuntime, topic: number, origin: string, now: number) {
    for (const { refs, signature } of this.searches) {
      if (!signature || historySignature(db, refs) !== signature) return false
    }
    if (this.listings.length) {
      const current = listingSignature(delegations.listScheduled())
      if (this.listings.some(signature => signature !== current)) return false
    }
    if (this.media.size) {
      const reader = mediaReader(db, topic, { turnId: origin })
      for (const id of this.media) if (!reader.canReadMedia(id)) return false
    }
    for (const source of this.artifacts.values()) {
      const pointer = visibleArtifact(db, source.id, topic, origin)
      if (!pointer || pointer.currentVersion !== source.currentVersion || pointer.attachmentId !== source.attachmentId)
        return false
      if (source.attachmentId && !db.prepare('SELECT 1 FROM attachments WHERE id=?').get(source.attachmentId))
        return false
    }
    if (this.memories.length) {
      const pending = new Map(this.memories.map(e => [e.id, e.line]))
      // Use the same active, scope and privacy filters as the original recall.
      for (const item of memory?.modelCandidates({ exchange: origin, at: now }) ?? []) {
        if (!pending.has(item.id)) continue
        if ((item.expiresAt !== null && item.expiresAt <= now) ||
          renderMemoryLine(item, now).line !== pending.get(item.id)) return false
        pending.delete(item.id)
        if (!pending.size) break
      }
      if (pending.size) return false
    }
    return true
  }
}

// Limit the check to the pinned prefix so appends during the flush remain valid.
export function windowStillCurrent({ db }: ChatRuntime, topic: number, count: number, window: string) {
  const epoch = db.prepare('SELECT compaction_count FROM chat_topics WHERE id=?').pluck().get(topic)
  if (typeof epoch !== 'number') return false
  const rows = db.prepare(`SELECT t.id,o.generation FROM turns t LEFT JOIN turn_output o ON o.turn_id=t.id
    WHERE t.topic=? AND t.compacted=0 AND t.state!='writing' AND t.kind IN ('chat','task')
      AND t.rowid>(SELECT compacted_through_rowid FROM chat_topics WHERE id=t.topic)
    ORDER BY t.rowid LIMIT ?`).all(topic, count) as Revision[]
  return activeWindow(rows, epoch) === window
}
