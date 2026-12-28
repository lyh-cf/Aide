import type Database from 'better-sqlite3'
import type { Artifact, ArtifactKind, ArtifactRef, ArtifactVersion } from '@aide/contracts'
import { deriveTextSummary, inferArtifactKind, sha256Buffer } from './format.js'
import { visibleArtifact } from './pointers.js'

type Creation = { title: string; content: string; kind?: ArtifactKind; mimeType?: string; summary?: string }
type Revision = { id: string; title?: string; summary?: string } & (
  { content: string } | { old_text: string; new_text: string }
)
type Write = { version: ArtifactVersion; ref: ArtifactRef }
type Store = {
  get(id: string): Artifact | null
  createText(input: Creation & { turnId: string }): Write
  updateText(input: { id: string; title?: string; summary?: string; content: string; turnId: string }): Write | null
  linkTurnArtifact(turnId: string, ref: ArtifactRef): void
  discardVersion(id: string): void
}

export function describeCreation(input: Creation) {
  const title = input.title.trim().slice(0, 200)
  const mimeType = input.mimeType?.trim() || (input.kind === 'data' ? 'text/csv' : 'text/markdown')
  const kind = input.kind ?? inferArtifactKind(mimeType, title)
  const summary = (input.summary?.trim() || deriveTextSummary(input.content, title)).slice(0, 1000)
  return { title, mimeType, kind, summary }
}

type Kind = 'create_artifact' | 'update_artifact'
function effectKey(kind: Kind, input: Creation | Revision) {
  if ('id' in input) {
    const change = 'content' in input ? ['content', sha256Buffer(input.content)]
      : ['patch', sha256Buffer(input.old_text), sha256Buffer(input.new_text)]
    return sha256Buffer(JSON.stringify([kind, input.id, input.title, input.summary || '', ...change]))
  }
  const { title, mimeType, kind: format, summary } = describeCreation(input)
  return sha256Buffer(JSON.stringify([kind, title, format, mimeType, summary, sha256Buffer(input.content)]))
}

export function turnEffects(db: Database.Database, store: Store, turnId: string, generation: number,
  topic: number, onTainted: () => void) {
  const active = db.prepare(`SELECT t.tainted OR t.history_tainted FROM turns t JOIN turn_output o ON o.turn_id=t.id
    WHERE t.id=? AND t.topic=? AND o.generation=? AND t.kind='chat' AND t.state='writing' AND t.runPhase='running'`).pluck()
  const next = db.prepare(`SELECT COALESCE(MAX(occurrence)+1,0) FROM turn_effect_receipts
    WHERE turnId=? AND effectKey=? AND generation=?`).pluck()
  const prior = db.prepare<[string, string, number, number, Kind], {
    artifactId: string; versionId: string; title: string | null; digest: string; tainted: number
  }>(`SELECT r.artifactId,r.versionId,v.title,r.digest,r.tainted
    FROM turn_effect_receipts r JOIN artifact_versions v ON v.id=r.versionId AND v.artifactId=r.artifactId
      AND v.turnId=r.turnId AND v.turnGeneration>=r.generation
    WHERE r.turnId=? AND r.effectKey=? AND r.occurrence=? AND r.generation<? AND r.kind=?`)
  // Only this question's intact text writes can bridge a gap to the library head.
  // Editing clears the receipts even though the turn id stays the same.
  const verified = `v.turnId=@turnId AND v.artifactId=@id AND v.turnGeneration<=@generation
      AND v.attachmentId IS NULL
      AND EXISTS (SELECT 1 FROM turn_effect_receipts r
        WHERE r.turnId=v.turnId AND r.artifactId=v.artifactId AND r.versionId=v.id
          AND r.kind=CASE WHEN v.version=1 THEN 'create_artifact' ELSE 'update_artifact' END
          AND r.digest=v.digest AND r.generation<=v.turnGeneration)`
  const successors = db.prepare(`SELECT COUNT(*) FROM artifact_versions v
    WHERE ${verified} AND v.version>@version AND v.version<=@head`).pluck()
  // Restore visibility through the requested version. Only save() advances the
  // replay position, so neither ancestors nor delivery probes consume occurrences.
  const rebind = db.prepare(`UPDATE artifact_versions AS v SET turnGeneration=@generation
    WHERE ${verified} AND v.version<=@version
    RETURNING id`).pluck()
  const save = db.prepare(`INSERT INTO turn_effect_receipts(turnId,effectKey,occurrence,kind,generation,artifactId,versionId,digest,tainted)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(turnId,effectKey,occurrence) DO UPDATE SET
      generation=excluded.generation,artifactId=excluded.artifactId,versionId=excluded.versionId,
      digest=excluded.digest,tainted=excluded.tainted`)

  function lookup(key: string, occurrence: number, kind: Kind) {
    const row = prior.get(turnId, key, occurrence, generation, kind)
    if (!row?.title) return
    // get verifies the bytes on disk. A creation can still be v1 of a later revision.
    const artifact = store.get(row.artifactId)
    const version = artifact?.versions.find(v => v.id === row.versionId)
    if (!artifact || !version || version.digest !== row.digest || version.attachmentId !== null) return
    if (kind === 'create_artifact') {
      if (version.version !== 1) return
    } else {
      const head = artifact.currentVersion
      if (version.version < 2 || version.version > head) return
      if (version.version < head && successors.get({
        turnId, generation, id: artifact.id, version: version.version, head,
      }) !== head - version.version) return
    }
    const ref: ArtifactRef = {
      id: artifact.id, title: row.title, kind: artifact.kind, version: version.version, size: version.size,
      mimeType: version.mimeType, summary: version.summary, attachmentId: null,
    }
    return { version, ref, tainted: row.tainted }
  }

  function commit(kind: Kind, input: Creation | Revision, write: () => Write | null) {
    const key = effectKey(kind, input)
    let staged: string | undefined
    try {
      return db.transaction(() => {
        const tainted = active.get(turnId, topic, generation)
        if (tainted === undefined) throw Error('产物写入所属的对话代次已失效')
        // Only committed occurrences in this generation count. Delivery probes never consume one.
        const occurrence = Number(next.get(turnId, key, generation))
        const previous = lookup(key, occurrence, kind)
        const result = previous ?? write()
        if (!result) return null
        const { version, ref } = result
        if (!previous) staged = version.id
        else {
          if (!rebind.all({ turnId, generation, id: ref.id, version: ref.version }).includes(version.id))
            throw Error('产物回执未绑定当前代次')
          const pointer = visibleArtifact(db, ref.id, topic, turnId)
          if (!pointer || pointer.currentVersion < ref.version) throw Error('产物来源已失效，无法复用该版本')
          store.linkTurnArtifact(turnId, ref)
          if (previous.tainted) {
            if (!db.prepare('UPDATE turns SET tainted=1 WHERE id=?').run(turnId).changes)
              throw Error('未能保留产物外部来源标记')
            onTainted()
          }
        }
        if (!save.run(turnId, key, occurrence, kind, generation, ref.id, version.id, version.digest,
          Number(Boolean(tainted || previous?.tainted))).changes) throw Error('产物回执未提交')
        return { artifact: { id: ref.id, title: ref.title }, version: { version: ref.version } }
      }).immediate()
    } catch (cause) {
      if (staged) store.discardVersion(staged)
      throw cause
    }
  }

  return {
    createText(input: Creation) {
      return commit('create_artifact', input, () => store.createText({ ...input, turnId }))!
    },
    hasUpdate(input: Revision) {
      const key = effectKey('update_artifact', input)
      return Boolean(lookup(key, Number(next.get(turnId, key, generation)), 'update_artifact'))
    },
    updateText(input: Revision, resolve: () => { content: string; id: string; title?: string; summary?: string }) {
      return commit('update_artifact', input, () => store.updateText({ ...resolve(), turnId }))
    },
  }
}
