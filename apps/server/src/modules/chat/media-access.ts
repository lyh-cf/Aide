import type Database from 'better-sqlite3'
import { MediaRef, safeSandboxFileName } from '@aide/contracts'
import { canReadArtifactFile } from '../artifacts/index.js'
import type { AttachmentService } from '../attachments/index.js'
import { artifactScope, type ArtifactToolContext } from './tool-context.js'

export function mediaReader(
  db: Database.Database,
  current: number,
  context?: ArtifactToolContext,
) {
  const delegation = context?.delegationId
  const topic = delegation
    ? (db.prepare('SELECT t.topic FROM delegations d JOIN turns t ON t.id=d.origin WHERE d.id=?').pluck().get(delegation) as
        | number
        | undefined)
    : current
  const { privateTopic, cutoffTurnId } = artifactScope(current, context)
  const maxRowid = cutoffTurnId
    ? Number(db.prepare('SELECT rowid FROM turns WHERE id=?').pluck().get(cutoffTurnId) ?? 0)
    : undefined
  const attachment = db.prepare('SELECT in_library FROM attachments WHERE id=?').pluck()
  function canReadMedia(id: string) {
    if (context?.attempt?.outputs.has(id)) return true
    const inLibrary = attachment.get(id)
    if (inLibrary === undefined) return false
    if (inLibrary) return true
    if (
      topic !== undefined &&
      db
        .prepare(
          `SELECT 1 FROM turns WHERE topic=@topic AND (@maxRowid IS NULL OR rowid<=@maxRowid) AND (
      json_extract(image,'$.id')=@id OR EXISTS (SELECT 1 FROM json_each(files) f WHERE f.value->>'id'=@id)
    ) LIMIT 1`,
        )
        .get({ topic, id, maxRowid: maxRowid ?? null })
    )
      return true
    return canReadArtifactFile(db, id, privateTopic, cutoffTurnId, delegation)
  }
  return { topic, maxRowid, canReadMedia }
}

export function mediaAccess(
  db: Database.Database,
  store: AttachmentService,
  current: number,
  context?: ArtifactToolContext,
) {
  const { topic, maxRowid, canReadMedia: allowed } = mediaReader(db, current, context)
  function canReadMedia(id: string) {
    if (!allowed(id)) return false
    context?.sources?.media.add(id)
    return true
  }
  // Use the same reservation order as sandbox staging, including names of deleted inputs.
  function inputs() {
    const rows = db
      .prepare(
        "SELECT files, json_extract(image,'$.id') AS image FROM turns WHERE topic=@topic AND (@maxRowid IS NULL OR rowid<=@maxRowid) AND (files!='[]' OR image IS NOT NULL) ORDER BY rowid",
      )
      .all({ topic: topic ?? null, maxRowid: maxRowid ?? null }) as { files: string; image: string | null }[]
    const refs = new Map<string, MediaRef>()
    const names = new Set<string>()
    const paths = new Map<string, string>()
    function reserve(ref: MediaRef) {
      if (refs.has(ref.id)) return
      refs.set(ref.id, ref)
      const name = safeSandboxFileName(ref.name, names)
      if (!/\.secret(?:\.|$)/i.test(ref.name) && !/\.secret(?:\.|$)/i.test(name)) paths.set(ref.id, '/inputs/' + name)
    }
    function reserveFile(file: NonNullable<ReturnType<AttachmentService['find']>>) {
      reserve({ id: file.id, name: file.name, size: file.bytes, mime: file.type })
    }
    for (const row of rows) MediaRef.array().parse(JSON.parse(row.files)).forEach(reserve)
    for (const row of rows) {
      const file = row.image && store.find(row.image)
      if (file) reserveFile(file)
    }
    const activeLibById = new Map(store.listLibrary().map((f) => [f.id, f]))
    for (const slot of store.librarySlotHistory()) {
      if (refs.has(slot.id)) continue
      const name = safeSandboxFileName(slot.name, names)
      if (!slot.active) continue
      const file = activeLibById.get(slot.id) ?? store.find(slot.id)
      if (!file) continue
      refs.set(file.id, { id: file.id, name: file.name, size: file.bytes, mime: file.type })
      if (!/\.secret(?:\.|$)/i.test(file.name) && !/\.secret(?:\.|$)/i.test(name)) paths.set(file.id, '/inputs/' + name)
    }
    for (const file of [...activeLibById.values()].reverse()) {
      if (!refs.has(file.id)) reserveFile(file)
    }
    return { refs: [...refs.values()].filter((ref) => paths.has(ref.id)), paths }
  }
  function correctPath(id: string, text: string) {
    const file = store.find(id)
    if (!file) return text
    const from = '/inputs/' + safeSandboxFileName(file.name)
    const path = inputs().paths.get(id) ?? 'attachment_id=' + id
    if (from === path || !text.includes(from)) return text
    const firstNl = text.indexOf('\n')
    if (firstNl < 0) return text.replaceAll(from, path)
    const lastNl = text.lastIndexOf('\n')
    const head = text.slice(0, firstNl).replaceAll(from, path)
    const body = text.slice(firstNl, lastNl)
    const tail = text.slice(lastNl).replaceAll(from, path)
    return head + body + tail
  }
  return { inputs, canReadMedia, correctPath }
}

export type MediaAccess = ReturnType<typeof mediaAccess>
