import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../apps/server/dist/database.js'
import { openAttachments } from '../../apps/server/dist/modules/attachments/index.js'

const home = mkdtempSync(join(tmpdir(), 'aide-image-header-'))
const db = openDatabase(home)
const store = openAttachments(db, home)
const sample = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const probe = await open(join(home, 'probe'), 'wx')
const prototype = Object.getPrototypeOf(probe)
await probe.close()
const original = prototype.read
const rows = []
const deletions = []
try {
  const jpeg = Buffer.alloc(65536)
  jpeg.set([0xff, 0xd8, 0xff, 0xe1])
  const frame = Buffer.from('ffc2000b08001d013d01011100', 'hex')
  jpeg.writeUInt16BE(jpeg.length - 4 - frame.length, 4)
  jpeg.set(frame, jpeg.length - frame.length)
  const png = { type: 'image/png', width: 1, height: 1 }
  for (const [prefix, bytes, expected] of [
    [sample, sample.length, png],
    [sample, 100 * 1024 * 1024, png],
    [sample, 128 * 1024 * 1024, png],
    [jpeg, 100 * 1024 * 1024, { type: 'image/jpeg', width: 317, height: 29 }],
  ]) {
    async function* chunks() {
      yield prefix
      const padding = Buffer.alloc(64 * 1024)
      for (let n = prefix.length; n < bytes; n += padding.length) yield padding.subarray(0, bytes - n)
    }
    const file = await store.save({ name: '合成样本', bytes, type: expected.type }, chunks(), () => true)
    assert.equal(file.bytes, bytes)
    for (const maxRead of [65536, 17]) {
      let total = 0
      let calls = 0
      prototype.read = async function (buffer, offset, length, position) {
        assert.equal(position, total)
        assert.ok(total + length <= Math.min(bytes, 65536))
        const result = await original.call(this, buffer, offset, Math.min(length, maxRead), position)
        total += result.bytesRead
        calls++
        return result
      }
      const header = await store.imageHeader(file.id)
      prototype.read = original
      assert.deepEqual(header, expected)
      assert.equal(total, expected.type === 'image/png' ? 33 : 65536)
      rows.push({ bytes, maxRead, calls, total, header })
    }
    let removedAfterBytes = 0
    prototype.read = async function (...args) {
      const result = await original.apply(this, args)
      if (!removedAfterBytes) {
        removedAfterBytes = result.bytesRead
        assert.ok(store.remove(file.id))
      }
      return result
    }
    const result = await store.imageHeader(file.id)
    prototype.read = original
    assert.equal(removedAfterBytes, 33)
    assert.equal(result, null)
    deletions.push({ bytes, type: expected.type, removedAfterBytes, result })
  }
} finally {
  prototype.read = original
  db.close()
  rmSync(home, { recursive: true, force: true })
}
console.log(JSON.stringify({ node: process.version, rows, deletions }, null, 2))
