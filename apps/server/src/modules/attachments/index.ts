import type Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import { constants, mkdirSync, renameSync, rmSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { Attachment, type AttachmentInput } from '@aide/contracts'

const capacity = 512 * 1024 * 1024

export function openAttachments(db: Database.Database, home: string) {
  const root = join(home, 'attachments')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  let uploading = false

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
  ): Promise<typeof Attachment._output | 'busy' | 'full' | 'size' | 'expired'> {
    if (uploading) return 'busy'
    const { used, count } = db.prepare('SELECT COALESCE(SUM(bytes),0) AS used, COUNT(*) AS count FROM attachments').get() as { used: number; count: number }
    if (used + input.bytes > capacity || count >= 200) return 'full'
    const id = randomUUID()
    const temp = join(home, `${id}.part`)
    const path = join(root, id)
    const hash = createHash('sha256')
    let bytes = 0
    let staged = false
    uploading = true
    try {
      const handle = await open(temp, 'wx', 0o600)
      staged = true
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
      renameSync(temp, path)
      staged = false
      try {
        db.prepare('INSERT INTO attachments(id,name,type,bytes,digest,created) VALUES(@id,@name,@type,@bytes,@digest,@created)').run(file)
      } catch (error) {
        rmSync(path, { force: true })
        throw error
      }
      return file
    } finally {
      uploading = false
      if (staged) rmSync(temp, { force: true })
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

  return { list, save, download, remove }
}
export type AttachmentService = ReturnType<typeof openAttachments>
