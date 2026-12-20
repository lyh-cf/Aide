import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAttachments, type AttachmentService } from '../apps/server/src/modules/attachments/index.js'
import { attachmentRoutes } from '../apps/server/src/routes/attachments.js'

const mp4 = readFileSync('experiments/attachments/blue.mp4')
const webm = readFileSync('experiments/attachments/green.webm')
const blue = { type: 'video/mp4', width: 320, height: 180, durationMs: 1250 }
const green = { type: 'video/webm', width: 192, height: 108, durationMs: 1600 }

async function upload(store: AttachmentService, buffer: Buffer) {
  async function* chunks() { yield buffer }
  const file = await store.save({ name: '样本.mp4', type: 'video/mp4', bytes: buffer.length }, chunks(), () => true)
  if (typeof file === 'string') throw Error(file)
  return file.id
}

async function isolated(run: (check: (data: Buffer) => ReturnType<AttachmentService['videoHeader']>, store: AttachmentService) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), 'aide-container-'))
  const db = openDatabase(home)
  const store = openAttachments(db, home)
  try {
    await run(async (data) => store.videoHeader(await upload(store, data)), store)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}

function replace(data: Buffer, before: string, after: string) {
  const source = Buffer.from(before, 'hex')
  const index = data.lastIndexOf(source)
  expect(index).toBeGreaterThanOrEqual(0)
  const result = Buffer.from(data)
  const value = Buffer.from(after, 'hex')
  expect(value.length).toBe(source.length)
  result.set(value, index)
  return result
}

test('MP4 识别前置索引、扩展长度和未知时长，不把音频轨尺寸当视频', () => isolated(async (check) => {
  const at = mp4.indexOf('moov') - 4
  const front = Buffer.concat([mp4.subarray(0, 28), mp4.subarray(at), mp4.subarray(28, at)])
  expect(await check(front)).toEqual(blue)
  const extended = Buffer.concat([mp4.subarray(0, at), Buffer.from('000000016d6f6f760000000000000370', 'hex'), mp4.subarray(at + 8)])
  expect(await check(extended)).toEqual(blue)
  expect(await check(replace(mp4, '000003e8000004e2', '000003e8ffffffff'))).toEqual({ ...blue, durationMs: null })
  expect(await check(replace(mp4, '76696465', '736f756e'))).toBe('unknown')
  expect(await check(replace(mp4, '6674797069736f6d', '6674797071742020'))).toBe('unknown')
}))

test('多轨 MP4 不能把第一条音频轨的宽高配给没有尺寸头的视频轨', () => isolated(async (check) => {
  const at = mp4.indexOf('trak') - 4
  const track = mp4.subarray(at, at + mp4.readUInt32BE(at))
  const audio = replace(track, '76696465', '736f756e')
  const movie = Buffer.concat([mp4.subarray(0, at), audio, mp4.subarray(at)])
  const sizeAt = movie.indexOf('moov') - 4
  movie.writeUInt32BE(movie.readUInt32BE(sizeAt) + audio.length, sizeAt)
  expect(await check(movie)).toEqual(blue)
  expect(await check(replace(movie, '746b6864', '66726565'))).toBe('unknown')
}))

test('WebM 区分时间刻度、缺失时长、非有限时长、未知段长、非视频轨和其他文档类型', () => isolated(async (check) => {
  expect(await check(replace(webm, '2ad7b1830f4240', '2ad7b1831e8480'))).toEqual({ ...green, durationMs: 3200 })
  expect(await check(replace(webm, '448988', '428888'))).toEqual({ ...green, durationMs: null })
  expect(await check(replace(webm, '4099000000000000', '7ff0000000000000'))).toEqual({ ...green, durationMs: null })
  expect(await check(replace(webm, '010000000000029b', '01ffffffffffffff'))).toEqual(green)
  expect(await check(replace(webm, '838101', '838102'))).toBe('unknown')
  expect(await check(replace(webm, '7765626d', '61626364'))).toBe('unknown')
}))

test('截断、越过父容器、无效长度和伪造索引均不交付尺寸', () => isolated(async (check) => {
  for (const bad of [
    mp4.subarray(0, -1), webm.subarray(0, -1), Buffer.from('1a45dfa300', 'hex'),
    replace(mp4, '0000005c746b6864', '00000294746b6864'),
    replace(mp4, '000004456d646174', '000000006d646174'),
    replace(mp4, '000004456d646174', '000000016d646174'),
    replace(webm, 'e090b081c0', 'e082b081c0'), replace(webm, 'e090b081c0', 'e090b08100'),
  ]) expect(await check(bad)).toBe('unknown')
}))

test('读取结果交付前复查登录，查看后下载字节一致，删除后查不到视频', () => isolated(async (_, store) => {
  const id = await upload(store, webm)
  let active = true
  const api = attachmentRoutes({
    ...store,
    async videoHeader(id) {
      const result = await store.videoHeader(id)
      expect(result).toEqual(green)
      active = false
      return result
    },
  }, () => active)
  expect((await api.request(`/${id}/video-header`)).status).toBe(401)
  expect(active).toBe(false)
  expect(await store.imageHeader(id)).toBeNull()
  const download = await store.download(id)
  const hash = createHash('sha256')
  for await (const chunk of download!.stream) hash.update(chunk)
  expect(hash.digest('hex')).toBe(createHash('sha256').update(webm).digest('hex'))
  expect(store.remove(id)).toBe(true)
  expect(await store.videoHeader(id)).toBeNull()
}))
