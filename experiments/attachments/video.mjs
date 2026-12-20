import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from '../../apps/server/dist/database.js'
import { openAttachments } from '../../apps/server/dist/modules/attachments/index.js'

const mp4 = readFileSync(new URL('./blue.mp4', import.meta.url))
const webm = readFileSync(new URL('./green.webm', import.meta.url))
const moov = mp4.indexOf('moov') - 4
const mdat = mp4.indexOf('mdat') - 4
assert.equal(mdat + mp4.readUInt32BE(mdat), moov)
const home = mkdtempSync(join(tmpdir(), 'aide-video-read-'))
const db = openDatabase(home)
const store = openAttachments(db, home)
const probe = await open(join(home, 'probe'), 'wx')
const prototype = Object.getPrototypeOf(probe)
await probe.close()
const original = prototype.read
const rows = []
const deletions = []
const padding = Buffer.alloc(64 * 1024)
const expectedMp4 = { type: 'video/mp4', width: 320, height: 180, durationMs: 1250 }
const expectedWebm = { type: 'video/webm', width: 192, height: 108, durationMs: 1600 }

async function* padded(extra) {
  const start = Buffer.from(mp4.subarray(0, moov))
  start.writeUInt32BE(moov - mdat + extra, mdat)
  yield start
  for (let n = 0; n < extra; n += padding.length) yield padding.subarray(0, extra - n)
  yield mp4.subarray(moov)
}

async function measure(data, bytes, expected, movieAt = null) {
  const type = expected === expectedWebm ? 'video/webm' : 'video/mp4'
  const file = await store.save({ name: '合成片段', bytes, type }, data, () => true)
  assert.equal(file.bytes, bytes)
  for (const maxRead of [128, 23]) {
    const reads = []
    prototype.read = async function (buffer, offset, length, position) {
      assert.ok(reads.length < 256 && length <= 128 && position + length <= bytes)
      const result = await original.call(this, buffer, offset, Math.min(length, maxRead), position)
      reads.push([position, result.bytesRead])
      return result
    }
    const header = await store.videoHeader(file.id)
    prototype.read = original
    assert.deepEqual(header, expected)
    const total = reads.reduce((sum, [, length]) => sum + length, 0)
    assert.ok(total <= 32768)
    for (let i = 1; i < reads.length; i++) {
      const [start, length] = reads[i - 1]
      assert.ok(start + length <= reads[i][0], `上次结束于 ${start + length}，本次从 ${reads[i][0]} 开始`)
    }
    if (movieAt !== null) {
      assert.ok(reads.some(([start]) => start === movieAt))
      assert.ok(reads.every(([start, count]) => start >= movieAt || start + count <= mdat + 128))
    }
    if (expected === 'unknown') {
      assert.equal(reads.length, 256)
      if (bytes > 32768 && maxRead === 128) assert.equal(total, 32768)
    }
    rows.push({ bytes, maxRead, movieAt, calls: reads.length, total, header })
  }
  if (movieAt === null) {
    assert.ok(store.remove(file.id))
    return
  }
  let deletedAt
  prototype.read = async function (buffer, offset, length, position) {
    const result = await original.call(this, buffer, offset, length, position)
    if (position === movieAt) {
      assert.ok(store.remove(file.id))
      deletedAt = position
    }
    return result
  }
  const afterDelete = await store.videoHeader(file.id)
  prototype.read = original
  assert.equal(deletedAt, movieAt)
  assert.equal(afterDelete, null)
  deletions.push({ bytes, deletedAt, afterDelete })
}

try {
  for (const extra of [0, 100 * 1024 * 1024, 128 * 1024 * 1024 - mp4.length])
    await measure(padded(extra), mp4.length + extra, expectedMp4, moov + extra)
  for (const maxRead of [128, 23]) {
    const totals = rows.filter((row) => row.maxRead === maxRead).map((row) => row.total)
    assert.equal(new Set(totals).size, 1)
  }
  async function* single(data) { yield data }
  await measure(single(webm), webm.length, expectedWebm)
  const crowded = Buffer.concat([mp4.subarray(0, 28), Buffer.from('0000000866726565'.repeat(300), 'hex'), mp4.subarray(moov)])
  await measure(single(crowded), crowded.length, 'unknown')
  const aligned = Buffer.concat([
    Buffer.from('00000080', 'hex'), mp4.subarray(4, 28), Buffer.alloc(100),
    Buffer.from(('0000008066726565' + '00'.repeat(120)).repeat(300), 'hex'), mp4.subarray(moov),
  ])
  await measure(single(aligned), aligned.length, 'unknown')
} finally {
  prototype.read = original
  db.close()
  rmSync(home, { recursive: true, force: true })
}
console.log(JSON.stringify({ node: process.version, rows, deletions }, null, 2))
