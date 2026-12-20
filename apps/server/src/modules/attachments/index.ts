import type Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import { constants, mkdirSync, renameSync, rmSync } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { Attachment, type AttachmentInput } from '@aide/contracts'
import { readImageHeader } from './image-header.js'
import { readVideoHeader } from './video-header.js'
import { prepareImage, type Picture } from './image-input.js'
export type { Picture } from './image-input.js'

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

  const processing = new Map<string, Promise<void>>()
  const waiting = new Set<string>()
  async function picture(id: string, mode: Picture['mode'] | 'thumbnail', signal: AbortSignal) {
    const slot = mode === 'thumbnail' ? 'thumbnail' : 'content'
    const previous = processing.get(slot)
    if (previous) {
      if (waiting.has(slot)) return '正在处理其他图片，请稍后重试。'
      waiting.add(slot)
      await previous
      waiting.delete(slot)
    }
    const file = find(id)
    if (!file?.type.startsWith('image/')) return '图片已删除或不可用，请重新选择。'
    if (signal.aborted) return '已停止处理图片。'
    const task = mediaHeader(id, 'image', (handle) => prepareImage(handle, file, mode, signal))
    processing.set(slot, task.then(() => {}, () => {}))
    try {
      return (await task) ?? '图片已删除或不可用，请重新选择。'
    } catch {
      return '图片读取失败，请重新选择或重试。'
    } finally {
      processing.delete(slot)
    }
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
    list, save, download, remove, picture,
    imageHeader: (id: string) => mediaHeader(id, 'image', readImageHeader),
    videoHeader: (id: string) => mediaHeader(id, 'video', readVideoHeader),
  }
}
export type AttachmentService = ReturnType<typeof openAttachments>
