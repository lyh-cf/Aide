import type Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import { constants, lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { Attachment, inferAttachmentType, type AttachmentInput } from '@aide/contracts'
import { readImageHeader } from './image-header.js'
import { readVideoHeader } from './video-header.js'
import { prepareImage, type ImageMime, type Picture } from './image-input.js'
import { readAttachmentDocument } from './extract.js'
import {
  hasFfmpegBinary,
  inspectMediaAttachment,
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
export { prepareImage, type ImageMime, type Picture } from './image-input.js'
export {
  DEFAULT_FILE_READ_LIMIT,
  MAX_FILE_READ_LIMIT,
  SPILLOVER_PREVIEW_CHARS,
  SPILLOVER_THRESHOLD,
  hasFfmpegBinary,
  normalizeSpilloverId,
  openSpillover,
  type MediaInspection,
  type SpilloverStore,
  type TranscribeAudioFn,
}

const capacity = 512 * 1024 * 1024
const localUploads = new Set<string>()

export function openAttachments(db: Database.Database, home: string) {
  const root = join(home, 'attachments')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const release = db.prepare('DELETE FROM attachment_upload WHERE id=?')

  function recover(): 'busy' | 'unavailable' | null {
    const row = db.prepare('SELECT id,pid FROM attachment_upload WHERE slot=1').get() as
      { id: string; pid: number } | undefined
    if (!row) return null
    const parsed = Attachment.shape.id.safeParse(row.id)
    if (!parsed.success || !Number.isSafeInteger(row.pid) || row.pid <= 0) return 'unavailable'
    const id = parsed.data
    if (row.pid === process.pid) {
      if (localUploads.has(id)) return 'busy'
    } else {
      try {
        process.kill(row.pid, 0)
        return 'busy'
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) return 'unavailable'
      }
    }
    if (!db.prepare('SELECT 1 FROM attachments WHERE id=?').get(id)) {
      try {
        rmSync(join(home, `${id}.part`), { force: true })
        rmSync(join(root, id), { force: true })
      } catch {
        return 'unavailable'
      }
    }
    release.run(id)
    return null
  }
  db.transaction(recover).immediate()

  const reserve = db.transaction((id: string, bytes: number) => {
    const blocked = recover()
    if (blocked) return blocked
    const { used, count } = db.prepare('SELECT COALESCE(SUM(bytes),0) AS used, COUNT(*) AS count FROM attachments').get() as { used: number; count: number }
    if (used + bytes > capacity || count >= 200) return 'full' as const
    db.prepare('INSERT INTO attachment_upload(slot,id,pid) VALUES(1,?,?)').run(id, process.pid)
    return null
  })

  function list() {
    return Attachment.array().parse(db.prepare('SELECT * FROM attachments ORDER BY rowid DESC').all())
  }

  function find(id: string) {
    const row = db.prepare('SELECT * FROM attachments WHERE id=?').get(id)
    return row ? Attachment.parse(row) : null
  }

  async function save(
    input: typeof AttachmentInput._output,
    chunks: AsyncIterable<Uint8Array>,
    valid: () => boolean,
  ): Promise<typeof Attachment._output | 'busy' | 'unavailable' | 'full' | 'size' | 'expired'> {
    const id = randomUUID()
    const blocked = reserve.immediate(id, input.bytes)
    if (blocked) return blocked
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
      const file = { ...input, id, digest: hash.digest('hex'), created: Date.now() }
      const existing = db.prepare('SELECT * FROM attachments WHERE name=? AND type=? AND digest=? ORDER BY rowid DESC LIMIT 1')
        .get(file.name, file.type, file.digest)
      if (existing) {
        const prior = Attachment.parse(existing)
        const verified = await download(prior.id)
        if (verified) {
          verified.stream.destroy()
          return valid() ? prior : 'expired'
        }
      }
      renameSync(temp, path)
      pending = path
      db.transaction(() => {
        db.prepare('INSERT INTO attachments(id,name,type,bytes,digest,created) VALUES(@id,@name,@type,@bytes,@digest,@created)').run(file)
        release.run(id)
      }).immediate()
      published = true
      return file
    } finally {
      localUploads.delete(id)
      if (!published) {
        if (pending) rmSync(pending, { force: true })
        release.run(id)
      }
    }
  }

  async function mediaHeader<T>(id: string, kind: 'image' | 'video', read: (handle: FileHandle, bytes: number) => Promise<T>) {
    const file = find(id)
    if (!file?.type.startsWith(`${kind}/`)) return null
    const handle = await open(join(root, file.id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null)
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

  async function inspectMedia(
    id: string,
    signal: AbortSignal,
    options: {
      ffmpegPath?: string | null
      ffprobePath?: string | null
      transcribeAudio?: TranscribeAudioFn
    } = {},
  ): Promise<MediaInspection> {
    const located = verifiedPath(id.trim())
    if (!located) throw Error(`媒体附件 ${id} 不存在或已被删除`)
    return inspectMediaAttachment(located.file, located.path, signal, {
      cacheDir: framesCacheDir,
      ...options,
    })
  }

  async function saveFromPath(sourcePath: string, name: string, rawType?: string | null) {
    const info = lstatSync(sourcePath)
    if (!info.isFile() || info.isSymbolicLink() || info.size <= 0) return null
    const mime = inferAttachmentType(name, rawType) ?? 'text/plain'
    const handle = await open(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW)
    async function* streamFile() {
      try {
        for await (const chunk of handle.createReadStream({ autoClose: false })) {
          yield chunk as Uint8Array
        }
      } finally {
        await handle.close()
      }
    }
    const saved = await save({ name: name.slice(0, 255), type: mime, bytes: info.size }, streamFile(), () => true)
    return typeof saved === 'string' ? null : saved
  }
  const queues = new Map<string, Promise<void>>()
  async function picture(id: string, mode: Picture['mode'] | 'thumbnail', signal: AbortSignal) {
    const slot = mode === 'thumbnail' ? 'thumbnail' : 'content'
    const previous = queues.get(slot) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const chained = previous.then(() => gate)
    queues.set(slot, chained)
    await previous
    try {
      const file = find(id)
      if (!file?.type.startsWith('image/')) return '图片已删除或不可用，请重新选择。'
      if (signal.aborted) return '已停止处理图片。'
      return (await mediaHeader(id, 'image', (handle) => prepareImage(handle, file, mode, signal, { cacheDir })))
        ?? '图片已删除或不可用，请重新选择。'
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

  async function download(id: string) {
    const file = find(id)
    if (!file) return null
    const handle = await open(join(root, file.id), constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null)
    if (!handle) return null
    try {
      const stat = await handle.stat()
      if (stat.isFile() && stat.size === file.bytes) {
        const hash = createHash('sha256')
        for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk)
        if (hash.digest('hex') === file.digest && find(id))
          return { file, stream: handle.createReadStream({ start: 0 }) }
      }
    } catch (error) {
      await handle.close()
      throw error
    }
    await handle.close()
    return null
  }

  function remove(id: string) {
    const file = find(id)
    if (!file) return false
    rmSync(join(root, file.id), { force: true })
    db.prepare('DELETE FROM attachments WHERE id=?').run(id)
    return true
  }

  return {
    list,
    find,
    verifiedPath,
    save,
    saveFromPath,
    download,
    remove,
    picture,
    extractImageText,
    readDocument,
    inspectMedia,
    spillover,
    imageHeader: (id: string) => mediaHeader(id, 'image', readImageHeader),
    videoHeader: (id: string) => mediaHeader(id, 'video', readVideoHeader),
  }
}
export type AttachmentService = ReturnType<typeof openAttachments>
