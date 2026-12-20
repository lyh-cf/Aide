import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { crc32 } from 'node:zlib'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAttachments, type AttachmentService } from '../apps/server/src/modules/attachments/index.js'
import { attachmentRoutes } from '../apps/server/src/routes/attachments.js'

async function isolated(run: (store: AttachmentService, home: string) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), 'aide-header-'))
  const db = openDatabase(home)
  try {
    await run(openAttachments(db, home), home)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}

async function upload(store: AttachmentService, data: Buffer) {
  async function* chunks() { yield data }
  const file = await store.save({ name: '测试.png', type: 'image/png', bytes: data.length }, chunks(), () => true)
  if (typeof file === 'string') throw Error(file)
  return file.id
}

function png(width: number, height: number) {
  const data = Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001080600000000000000', 'hex')
  data.writeUInt32BE(width, 16)
  data.writeUInt32BE(height, 20)
  data.writeUInt32BE(crc32(data.subarray(12, 29)), 29)
  return data
}

test('只报告 PNG 头声明的宽高，超大尺寸不分配画布，校验失败、截断或非法尺寸不返回结果', () => isolated(async (store) => {
  const data = png(0x7fffffff, 0x7fffffff)
  expect(await store.imageHeader(await upload(store, data))).toEqual({ type: 'image/png', width: 0x7fffffff, height: 0x7fffffff })
  data[20] = 0
  for (const bad of [data, png(1, 1).subarray(0, 32), png(0, 2), png(2, 0), png(0x80000000, 1), Buffer.from('x')])
    expect(await store.imageHeader(await upload(store, bad))).toBe('unknown')
}))

test('JPEG 跳过带伪帧的应用段，超过前缀一字节、提前开始扫描、坏段长或截断时停止', () => isolated(async (store) => {
  const frame = Buffer.from('ffc2000b08001d013d01011100', 'hex')
  function sample(end: number) {
    const data = Buffer.alloc(end)
    data.set([0xff, 0xd8, 0xff, 0xe1])
    data.writeUInt16BE(end - 4 - frame.length, 4)
    data.set(frame, 6)
    data.set(frame, end - frame.length)
    return data
  }
  expect(await store.imageHeader(await upload(store, sample(65536)))).toEqual({ type: 'image/jpeg', width: 317, height: 29 })
  const padded = Buffer.concat([Buffer.from('ffd8ff', 'hex'), frame])
  expect(await store.imageHeader(await upload(store, padded))).toEqual({ type: 'image/jpeg', width: 317, height: 29 })
  const invalid = ['ffd8ffda0002', 'ffd8ffe00001', 'ffd8ffd9'].map((s) => Buffer.concat([Buffer.from(s, 'hex'), frame]))
  for (const bad of [sample(65537), sample(100).subarray(0, 99), Buffer.from('ffd8ff', 'hex'), ...invalid])
    expect(await store.imageHeader(await upload(store, bad)), bad.subarray(0, 8).toString('hex')).toBe('unknown')
}))

test('WebP 按有损、无损和扩展头解析，核对文件与分块长度', () => isolated(async (store) => {
  for (const hex of [
    '524946461600000057454250565038200a0000001000009d012a3d011d00',
    '5249464612000000574542505650384c050000002f3c01070000',
    '524946461600000057454250565038580a000000000000003c01001c0000',
  ]) {
    const data = Buffer.from(hex, 'hex')
    expect(await store.imageHeader(await upload(store, data))).toEqual({ type: 'image/webp', width: 317, height: 29 })
    expect(await store.imageHeader(await upload(store, data.subarray(0, -1)))).toBe('unknown')
    data[16] = 12
    expect(await store.imageHeader(await upload(store, data))).toBe('unknown')
  }
}))

test('原件缺失、长度变化和删除时不可查看，同长度尾部变化仍由下载校验拦截', () => isolated(async (store, home) => {
  const data = Buffer.concat([png(5, 4), Buffer.from('A')])
  const id = await upload(store, data)
  const path = join(home, 'attachments', id)
  data[33] = 66
  writeFileSync(path, data)
  expect(await store.imageHeader(id)).toEqual({ type: 'image/png', width: 5, height: 4 })
  expect(await store.download(id)).toBeNull()
  writeFileSync(path, data.subarray(0, 33))
  expect(await store.imageHeader(id)).toBeNull()
  rmSync(path)
  expect(await store.imageHeader(id)).toBeNull()
  const second = await upload(store, data)
  const reading = store.imageHeader(second)
  store.remove(second)
  expect(await reading).toBeNull()
}))

test('图片信息返回前重新核对会话', () => isolated(async (store) => {
  const id = await upload(store, png(5, 4))
  let active = true
  let expireOnRead = false
  const api = attachmentRoutes({
    ...store,
    async imageHeader(id) {
      const header = await store.imageHeader(id)
      expect(header).toEqual({ type: 'image/png', width: 5, height: 4 })
      if (expireOnRead) active = false
      return header
    },
  }, (token) => active && token === 'sample')
  const read = () => api.request(`/${id}/image-header`, { headers: { cookie: 'aide=sample' } })
  expect((await read()).status).toBe(200)
  expireOnRead = true
  expect((await read()).status).toBe(401)
  expect(active).toBe(false)
}))
