import type Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, type Stats, mkdirSync, renameSync, rmSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { Attachment, AttachmentInput, LibraryNoteInput, LibraryPatchInput, inferAttachmentType, isRasterImage } from '@aide/contracts'
import { readImageHeader } from './image-header.js'
import { fileBlocks, fileDigest, readFlags } from './file-io.js'
import { readVideoHeader } from './video-header.js'
import { prepareImage, type ImageMime, type OcrStatus, type Picture } from './image-input.js'
import { readAttachmentDocument } from './extract.js'
import { extractAttachmentPlainText, type ExtractedDocumentText } from './plain-text.js'
import {
  hasFfmpegBinary,
  inspectMediaAttachment,
  type AudioStatus,
  type CloudSttConfig,
  type MediaInspection,
  type TranscribeAudioFn,
} from './inspect.js'
import {
  DEFAULT_FILE_READ_LIMIT,
  MAX_FILE_READ_LIMIT,
  SPILLOVER_PREVIEW_CHARS,
  SPILLOVER_THRESHOLD,
  normalizeSpilloverId,
  openSpillover,
  type SpilloverStore,
} from './spillover.js'
export {
  isLocalOcrAvailable,
  prepareImage,
  prepareVisionImageInput,
  recognizeImageDetailed,
  recognizeImagePart,
  type ImageMime,
  type OcrRecognition,
  type OcrStatus,
  type Picture,
} from './image-input.js'
export { type ExtractedDocumentText }
export {
  DEFAULT_FILE_READ_LIMIT,
  MAX_FILE_READ_LIMIT,
  SPILLOVER_PREVIEW_CHARS,
  SPILLOVER_THRESHOLD,
  hasFfmpegBinary,
  inspectMediaAttachment,
  normalizeSpilloverId,
  openSpillover,
  type AudioStatus,
  type CloudSttConfig,
  type MediaInspection,
  type SpilloverStore,
  type TranscribeAudioFn,
}

const capacity = 512 * 1024 * 1024
const localUploads = new Set<string>()
// Staging and artifact services can open separate handles to the same home.
const pendingBlobs = new Map<string, { count: number; cleanup: boolean }>()

export type LibraryChangeEvent = { kind: 'upsert' | 'remove'; id: string }

export type AttachmentOptions = {
  onLibraryChange?: (event: LibraryChangeEvent) => void
  getSttConfig?: () => CloudSttConfig | null
}

export function openAttachments(db: Database.Database, home: string, options: AttachmentOptions = {}) {
  const notifyLibrary = (event: LibraryChangeEvent) => {
    try {
      options.onLibraryChange?.(event)
    } catch {}
  }
  const root = join(home, 'attachments')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const release = db.prepare('DELETE FROM media_uploads WHERE id=?')
  const columns = 'id,name,type,bytes,digest,created,in_library AS inLibrary,title,note'
  const findById = db.prepare(`SELECT ${columns} FROM attachments WHERE id=?`)

  // Only reclaim uploads owned by a dead process. An unrelated file is never a reservation.
  function recover() {
    const rows = db.prepare('SELECT id,pid FROM media_uploads').all() as { id: string; pid: number }[]
    for (const { id, pid } of rows) {
      if (!Attachment.shape.id.safeParse(id).success || localUploads.has(id)) continue
      if (pid !== process.pid) {
        try {
          process.kill(pid, 0)
          continue
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue
        }
      }
      try {
        rmSync(join(home, `${id}.part`), { force: true })
        if (!find(id)) rmSync(join(root, id), { force: true })
        release.run(id)
      } catch {
        // Keep the reservation for a later cleanup without blocking independent uploads.
      }
    }
  }
  db.transaction(recover).immediate()

  const userReference = `in_library=1 OR id IN (SELECT ref FROM (
    SELECT json_extract(image,'$.id') AS ref FROM turns WHERE image IS NOT NULL
    UNION ALL SELECT f.value->>'id' FROM turns t, json_each(t.files) f WHERE t.files!='[]'
  ) WHERE ref IS NOT NULL)`
  const artifactReference = 'EXISTS (SELECT 1 FROM artifact_versions WHERE attachmentId=attachments.id)'
  // Failed settlements reserve their originals across restart without making drafts public.
  const pendingOutput = `EXISTS (SELECT 1 FROM sandbox_completions c, json_each(c.payload,'$.outputs') f
    WHERE f.value->>'attachmentId'=attachments.id)`
  const visibleAttachment = `(id NOT IN (SELECT id FROM artifact_blobs) OR (${artifactReference}) OR (${userReference}))`

  function retainPendingBlob(id: string) {
    const key = join(root, id)
    const pending = pendingBlobs.get(key)
    if (pending) pending.count++
    else pendingBlobs.set(key, { count: 1, cleanup: false })
  }

  function releasePendingBlob(id: string) {
    const key = join(root, id)
    const pending = pendingBlobs.get(key)
    if (!pending || --pending.count > 0) return false
    pendingBlobs.delete(key)
    return pending.cleanup
  }

  function releaseArtifactBlob(id: string) {
    const pending = pendingBlobs.get(join(root, id))
    if (pending) {
      pending.cleanup = true
      return null
    }
    const row = db
      .prepare(
        `DELETE FROM attachments WHERE id=? AND id IN (SELECT id FROM artifact_blobs) AND NOT (${artifactReference})
      AND NOT (${userReference}) AND NOT (${pendingOutput}) RETURNING id`,
      )
      .get(id)
    return row ? join(root, Attachment.shape.id.parse(id)) : null
  }

  db.transaction(() => {
    const orphans = db.prepare<[], { id: string }>(
      `SELECT id FROM attachments WHERE id IN (SELECT id FROM artifact_blobs)
       AND NOT (${artifactReference}) AND NOT (${userReference}) AND NOT (${pendingOutput})`,
    ).all()
    for (const { id } of orphans) {
      const path = releaseArtifactBlob(id)
      if (path) rmSync(path, { force: true })
    }
  }).immediate()

  const reserve = db.transaction((id: string, bytes: number) => {
    recover()
    const { used, count } = db
      .prepare(
        `
      SELECT COALESCE(SUM(bytes),0) AS used, COUNT(*) AS count
      FROM (SELECT bytes FROM attachments WHERE (id NOT IN (SELECT id FROM artifact_blobs) AND NOT (${artifactReference})) OR ${userReference}
        UNION ALL SELECT bytes FROM media_uploads)
    `,
      )
      .get() as { used: number; count: number }
    if (used + bytes > capacity || count >= 200) return false
    db.prepare('INSERT INTO media_uploads(id,pid,bytes) VALUES(?,?,?)').run(id, process.pid, bytes)
    return true
  })

  function list() {
    return Attachment.array().parse(
      db.prepare(`SELECT ${columns} FROM attachments WHERE ${visibleAttachment} ORDER BY rowid DESC`).all(),
    )
  }

  function listLibrary() {
    return Attachment.array().parse(
      db.prepare(`SELECT ${columns} FROM attachments WHERE in_library=1 ORDER BY rowid DESC`).all(),
    )
  }

  function librarySlotHistory() {
    return db
      .prepare(
        `SELECT s.seq AS seq, s.id AS id, s.name AS name, COALESCE(a.in_library, 0) AS active
         FROM library_slots s
         LEFT JOIN attachments a ON a.id = s.id
         ORDER BY s.seq ASC`,
      )
      .all() as { seq: number; id: string; name: string; active: number }[]
  }

  function find(id: string) {
    const row = findById.get(id)
    return row ? Attachment.parse(row) : null
  }

  function updateLibraryMeta(
    id: string,
    input: typeof LibraryPatchInput._input,
    options?: string | { replacingReservationId?: string; publicOnly?: boolean },
  ): typeof Attachment._output | 'full' | null {
    const patch = LibraryPatchInput.parse(input)
    const replacingReservationId = typeof options === 'string' ? options : options?.replacingReservationId
    const publicOnly = typeof options === 'object' ? Boolean(options?.publicOnly) : false
    const updated = db
      .transaction(() => {
        const current = db
          .prepare(
            `SELECT bytes, CASE WHEN (id IN (SELECT id FROM artifact_blobs) OR (${artifactReference})) AND NOT (${userReference}) THEN 0 ELSE 1 END AS counted
             FROM attachments WHERE id=@id AND (@publicOnly=0 OR ${visibleAttachment})`,
          )
          .get({ id, publicOnly: Number(publicOnly) }) as
          | { bytes: number; counted: number }
          | undefined
        if (!current) return null
        if (patch.inLibrary === true && current.counted === 0) {
          recover()
          const { used, count } = db
            .prepare(
              `SELECT COALESCE(SUM(bytes),0) AS used, COUNT(*) AS count
               FROM (SELECT bytes FROM attachments WHERE (id NOT IN (SELECT id FROM artifact_blobs) AND NOT (${artifactReference})) OR ${userReference}
                 UNION ALL SELECT bytes FROM media_uploads WHERE (@skipId IS NULL OR id != @skipId))`,
            )
            .get({ skipId: replacingReservationId ?? null }) as { used: number; count: number }
          if (used + current.bytes > capacity || count >= 200) return 'full'
        }
        const changed = db
          .prepare(
            `
        UPDATE attachments SET in_library=COALESCE(@inLib,in_library),
          title=COALESCE(@title,title),note=COALESCE(@note,note) WHERE id=@id
      `,
          )
          .run({
            inLib: patch.inLibrary === undefined ? null : Number(patch.inLibrary),
            title: patch.title ?? null,
            note: patch.note ?? null,
            id,
          })
        if (changed.changes && patch.inLibrary === true) {
          db.prepare('DELETE FROM artifact_blobs WHERE id=?').run(id)
          db.prepare('INSERT OR IGNORE INTO library_slots(id,name) SELECT id,name FROM attachments WHERE id=?').run(id)
        }
        return changed.changes ? find(id) : null
      })
      .immediate()
    if (updated && typeof updated === 'object') {
      notifyLibrary({ kind: updated.inLibrary ? 'upsert' : 'remove', id: updated.id })
    }
    return updated
  }

  function createNote(input: typeof LibraryNoteInput._input, valid: () => boolean = () => true) {
    const { title, content, note } = LibraryNoteInput.parse(input)
    const name = title.replace(/[/\\\x00-\x1f\x7f]/g, '_').replace(/\.md$/i, '') + '.md'
    const body = Buffer.from(content, 'utf8')
    async function* chunks() {
      yield body
    }
    return save({ name, type: 'text/markdown', bytes: body.length }, chunks(), valid, { inLibrary: true, title, note })
  }

  function save(
    input: typeof AttachmentInput._output,
    chunks: AsyncIterable<Uint8Array>,
    valid: () => boolean,
    meta: typeof LibraryPatchInput._input = {},
  ) {
    return persist(input, chunks, valid, meta)
  }

  async function persist(
    input: typeof AttachmentInput._output,
    chunks: AsyncIterable<Uint8Array>,
    valid: () => boolean,
    meta: typeof LibraryPatchInput._input,
    generatedId?: string,
    expectedDigest?: string,
    signal?: AbortSignal,
  ): Promise<typeof Attachment._output | 'full' | 'size' | 'expired'> {
    if (!AttachmentInput.safeParse(input).success) return 'size'
    const patch = LibraryPatchInput.parse(meta)
    const id = generatedId ?? randomUUID()
    if (!reserve.immediate(id, input.bytes)) {
      if (localUploads.size >= 4) return 'full'
      const candidates = (
        db
          .prepare(
            `SELECT ${columns} FROM attachments
             WHERE name=@name AND type=@type AND bytes=@bytes
               AND (@isGenerated=1 OR (id NOT IN (SELECT id FROM artifact_blobs) AND NOT (${artifactReference})) OR (${userReference}))
             ORDER BY rowid DESC LIMIT 4`,
          )
          .all({
            name: input.name,
            type: input.type,
            bytes: input.bytes,
            isGenerated: Number(Boolean(generatedId)),
          }) as unknown[]
      ).map((row) => Attachment.parse(row))
      const verifiedCandidates: (typeof Attachment._output)[] = []
      for (const candidate of candidates) {
        if (await matchesDigest(candidate, signal)) verifiedCandidates.push(candidate)
      }
      if (!verifiedCandidates.length) return 'full'
      const hashOnly = createHash('sha256')
      let readBytes = 0
      localUploads.add(id)
      try {
        for await (const chunk of chunks) {
          if (!valid()) return 'expired'
          readBytes += chunk.byteLength
          if (readBytes > input.bytes) return 'size'
          hashOnly.update(chunk)
        }
      } finally {
        localUploads.delete(id)
      }
      if (readBytes !== input.bytes) return 'size'
      if (!valid()) return 'expired'
      const digest = hashOnly.digest('hex')
      if (expectedDigest && expectedDigest !== digest) throw Error('沙盒输出文件已变化')
      const matched = verifiedCandidates.find((c) => c.digest === digest)
      if (!matched) return 'full'
      const current = patch.inLibrary ? updateLibraryMeta(matched.id, patch) : find(matched.id)
      if (current === 'full') return 'full'
      if (!current) return 'full'
      if (!generatedId) db.prepare('DELETE FROM artifact_blobs WHERE id=?').run(matched.id)
      return current
    }
    const temp = join(home, `${id}.part`)
    const path = join(root, id)
    const hash = createHash('sha256')
    let bytes = 0
    let pending: string | null = null
    let published = false
    localUploads.add(id)
    try {
      const handle = await open(temp, 'wx', 0o600)
      pending = temp
      try {
        for await (const chunk of chunks) {
          if (!valid()) return 'expired'
          bytes += chunk.byteLength
          if (bytes > input.bytes) return 'size'
          hash.update(chunk)
          await handle.writeFile(chunk)
        }
        if (bytes !== input.bytes) return 'size'
        await handle.sync()
      } finally {
        await handle.close()
      }
      if (!valid()) return 'expired'
      const file = Attachment.parse({ ...input, ...patch, id, digest: hash.digest('hex'), created: Date.now() })
      if (expectedDigest && expectedDigest !== file.digest) throw Error('沙盒输出文件已变化')
      const existing = db
        .prepare(`SELECT ${columns} FROM attachments WHERE name=? AND type=? AND digest=? ORDER BY rowid DESC LIMIT 1`)
        .get(file.name, file.type, file.digest)
      if (existing) {
        const prior = Attachment.parse(existing)
        if (await matchesDigest(prior, signal)) {
          if (!valid()) return 'expired'
          const current = patch.inLibrary ? updateLibraryMeta(prior.id, patch, id) : find(prior.id)
          if (current === 'full') return 'full'
          if (current) {
            // A later user upload also claims an otherwise disposable generated blob.
            if (!generatedId) db.prepare('DELETE FROM artifact_blobs WHERE id=?').run(prior.id)
            return current
          }
        }
      }
      if (!valid()) return 'expired'
      renameSync(temp, path)
      pending = path
      db.transaction(() => {
        db.prepare(
          `INSERT INTO attachments(id,name,type,bytes,digest,created,in_library,title,note)
          VALUES(@id,@name,@type,@bytes,@digest,@created,@inLibrary,@title,@note)`,
        ).run({ ...file, inLibrary: Number(file.inLibrary) })
        if (file.inLibrary) {
          db.prepare('INSERT OR IGNORE INTO library_slots(id,name) VALUES(?,?)').run(file.id, file.name)
        }
        if (generatedId) db.prepare('INSERT INTO artifact_blobs(id) VALUES(?)').run(id)
        release.run(id)
      }).immediate()
      published = true
      if (file.inLibrary) notifyLibrary({ kind: 'upsert', id: file.id })
      return file
    } finally {
      localUploads.delete(id)
      if (!published) {
        if (pending) rmSync(pending, { force: true })
        release.run(id)
      }
    }
  }

  async function mediaHeader<T>(
    id: string,
    kind: 'image' | 'video',
    read: (handle: FileHandle, bytes: number) => Promise<T>,
  ) {
    const file = find(id)
    if (!file || !(kind === 'image' ? isRasterImage(file.type) : file.type.startsWith('video/'))) return null
    const handle = await open(join(root, file.id), readFlags).catch(() => null)
    if (!handle) return null
    let header
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size !== file.bytes) return null
      header = await read(handle, file.bytes)
      if ((await handle.stat()).size !== file.bytes) return null
    } finally {
      await handle.close()
    }
    return find(id) ? header : null
  }

  const cacheDir = join(home, 'cache', 'images')
  const extractedCacheDir = join(home, 'cache', 'extracted')
  const framesCacheDir = join(home, 'cache', 'frames')
  const spillover = openSpillover(home)

  function verifiedPath(id: string): { file: typeof Attachment._output; path: string } | null {
    const file = find(id)
    if (!file) return null
    const path = join(root, file.id)
    try {
      const info = lstatSync(path)
      if (!info.isFile() || info.isSymbolicLink() || info.size !== file.bytes) return null
      return { file, path }
    } catch {
      return null
    }
  }

  async function readDocument(
    rawId: string,
    options: { offset?: number | null; limit?: number | null } = {},
  ): Promise<string> {
    const trimmed = rawId.trim()
    if (trimmed.toLowerCase().startsWith('spillover:') || spillover.has(trimmed)) {
      const spilled = spillover.read(trimmed, options.offset ?? 0, options.limit)
      if (!spilled) throw Error(`溢出文件 ${trimmed} 不存在或已清理`)
      return spilled
    }
    const located = verifiedPath(trimmed)
    if (!located) throw Error(`附件 ${trimmed} 不存在或已被删除`)
    return readAttachmentDocument(located.file, located.path, {
      offset: options.offset,
      limit: options.limit,
      cacheDir: extractedCacheDir,
    })
  }

  async function extractPlainText(rawId: string, maxBytes?: number): Promise<ExtractedDocumentText | null> {
    const located = verifiedPath(rawId.trim())
    if (!located) return null
    return extractAttachmentPlainText(located.file, located.path, { cacheDir: extractedCacheDir, maxBytes })
  }

  async function inspectMedia(
    id: string,
    signal: AbortSignal,
    inspectOpts: {
      startSec?: number
      ffmpegPath?: string | null
      ffprobePath?: string | null
      transcribeAudio?: TranscribeAudioFn
      sttConfig?: CloudSttConfig | null
    } = {},
  ): Promise<MediaInspection> {
    return inspectMediaAttachment({
      attachments: { verifiedPath },
      attachmentId: id.trim(),
      signal,
      cacheDir: framesCacheDir,
      sttConfig: inspectOpts.sttConfig ?? options.getSttConfig?.() ?? null,
      ...inspectOpts,
    })
  }

  async function saveFromPath(
    sourcePath: string, name: string, rawType?: string | null, expectedDigest?: string, signal?: AbortSignal,
  ) {
    signal?.throwIfAborted()
    const info = lstatSync(sourcePath)
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0) return null
    const mime = inferAttachmentType(name, rawType) ?? 'text/plain'
    async function* streamFile() {
      const handle = await open(sourcePath, readFlags)
      try {
        if (!(await handle.stat()).isFile()) throw Error('输出原件不是普通文件')
        yield* fileBlocks(handle, info.size, signal)
      } finally {
        await handle.close()
      }
    }
    const id = randomUUID()
    const saved = await persist({ name: name.slice(0, 255), type: mime, bytes: info.size }, streamFile(),
      () => !signal?.aborted, {}, id, expectedDigest, signal)
    return typeof saved === 'string' ? null : { ...saved, createdByAttempt: saved.id === id }
  }
  const queues = new Map<string, Promise<void>>()
  async function picture(id: string, mode: Picture['mode'] | 'thumbnail', signal: AbortSignal) {
    const slot = mode === 'thumbnail' ? 'thumbnail' : 'content'
    const previous = queues.get(slot) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const chained = previous.then(() => gate)
    queues.set(slot, chained)
    await previous
    try {
      const located = verifiedPath(id)
      if (!located || !isRasterImage(located.file.type)) return '图片已删除或不可用，请重新选择。'
      if (signal.aborted) return '已停止处理图片。'
      const result = await prepareImage(located.path, located.file, mode, signal, { cacheDir })
      return verifiedPath(id) ? result : '图片已删除或不可用，请重新选择。'
    } catch {
      return '图片读取失败，请重新选择或重试。'
    } finally {
      release()
      if (queues.get(slot) === chained) queues.delete(slot)
    }
  }

  function extractImageText(id: string, signal: AbortSignal) {
    return picture(id, 'text', signal)
  }

  // Share the in-progress digest across concurrent ranges. Hash and serve the same descriptor.
  const digests = new Map<string, Promise<string>>()
  const identity = (st: Stats) => [st.dev, st.ino, st.mtimeMs, st.ctimeMs, st.size].join(':')
  async function verifiedHandle(file: typeof Attachment._output, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const handle = await open(join(root, file.id), readFlags).catch(() => null)
    if (!handle) return null
    try {
      const stat = await handle.stat()
      if (stat.isFile() && stat.size === file.bytes) {
        const key = identity(stat)
        // A cancellable verifier owns its reads. Its abort must not cancel other range reads.
        let pending = signal ? fileDigest(handle, stat.size, signal) : digests.get(key)
        if (!pending) {
          if (digests.size >= 256) digests.delete(digests.keys().next().value!)
          pending = fileDigest(handle, stat.size)
          digests.set(key, pending)
          void pending.catch(() => digests.delete(key))
        }
        if ((await pending) === file.digest && identity(await handle.stat()) === key && find(file.id) && !signal?.aborted)
          return handle
      }
    } catch {
      // A disappearing or unreadable file cannot be published.
    }
    await handle.close()
    signal?.throwIfAborted()
    return null
  }

  async function matchesDigest(file: typeof Attachment._output, signal?: AbortSignal) {
    const handle = await verifiedHandle(file, signal)
    await handle?.close()
    return Boolean(handle)
  }

  async function download(id: string, range?: { start: number; end: number; signal?: AbortSignal } | { signal?: AbortSignal }) {
    const signal = range?.signal
    signal?.throwIfAborted()
    const file = find(id)
    if (!file) return null
    const { start, end } = range && 'start' in range ? range : { start: 0, end: file.bytes - 1 }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end >= file.bytes)
      return null
    const handle = await verifiedHandle(file, signal)
    return handle ? { file, stream: handle.createReadStream({ start, end, signal }) } : null
  }

  async function upload({ body, ...input }: typeof AttachmentInput._output & { body: AsyncIterable<Uint8Array> }) {
    const attachment = await save(input, body, () => true)
    return typeof attachment === 'string'
      ? { ok: false as const, error: attachment }
      : { ok: true as const, attachment }
  }

  function remove(id: string) {
    const file = find(id)
    if (!file) return false
    const removed = db
      .transaction(() => {
        if (db.prepare(`SELECT 1 FROM attachments WHERE id=? AND ${visibleAttachment}
          AND (${artifactReference} OR ${pendingOutput})`).get(id)) return 'in-use' as const
        db.prepare(
          'INSERT OR IGNORE INTO library_slots(id,name) SELECT id,name FROM attachments WHERE id=? AND in_library=1',
        ).run(id)
        if (!db.prepare(`DELETE FROM attachments WHERE id=? AND ${visibleAttachment}`).run(id).changes) return false
        rmSync(join(root, file.id), { force: true })
        return true
      })
      .immediate()
    if (removed === true && file.inLibrary) notifyLibrary({ kind: 'remove', id: file.id })
    return removed
  }

  return {
    list,
    listLibrary,
    librarySlotHistory,
    createNote,
    updateLibraryMeta,
    find,
    verifiedPath,
    save,
    upload,
    saveFromPath,
    retainPendingBlob,
    releasePendingBlob,
    releaseArtifactBlob,
    download,
    remove,
    picture,
    extractImageText,
    extractPlainText,
    readDocument,
    inspectMedia,
    spillover,
    imageHeader: (id: string) => mediaHeader(id, 'image', readImageHeader),
    videoHeader: (id: string) => mediaHeader(id, 'video', readVideoHeader),
  }
}
export type AttachmentService = ReturnType<typeof openAttachments>
