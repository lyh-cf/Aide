import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'

export const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

// The view is borrowed until the next read. Only use for sequential consumers
// that finish hashing or writing a block before advancing the iterator.
export async function* fileBlocks(handle: FileHandle, size: number, signal?: AbortSignal) {
  const block = Buffer.allocUnsafe(Math.min(64 * 1024, size))
  let position = 0
  // Probe one byte past the expected end so growth still fails the size check.
  while (position <= size) {
    signal?.throwIfAborted()
    const length = Math.min(block.length, size + 1 - position)
    const { bytesRead } = await handle.read(block, 0, length, position)
    signal?.throwIfAborted()
    if (!bytesRead) return
    position += bytesRead
    yield bytesRead === block.length ? block : block.subarray(0, bytesRead)
  }
}

export async function fileDigest(handle: FileHandle, size: number, signal?: AbortSignal) {
  const hash = createHash('sha256')
  let bytes = 0
  for await (const block of fileBlocks(handle, size, signal)) {
    bytes += block.length
    hash.update(block)
  }
  if (bytes !== size) throw Error('附件大小已变化')
  return hash.digest('hex')
}

// A cache entry can be replaced or grow between stat and read. Bound the read
// itself and use one descriptor for the size check and the data.
export async function readCachedFile(path: string, limit: number) {
  const handle = await open(path, readFlags).catch(() => null)
  if (!handle) return null
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size <= 0 || stat.size > limit) return null
    const bytes = Buffer.allocUnsafe(stat.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) return null
      offset += bytesRead
    }
    return (await handle.stat()).size === bytes.length ? bytes : null
  } catch {
    return null
  } finally {
    await handle.close()
  }
}
