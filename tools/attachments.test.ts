import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { createBackup, restoreBackup, verifyHome } from '../apps/server/src/modules/backup/index.js'

const input = { name: '合成样本.mp4', type: 'video/mp4' as const, bytes: 8 }
const valid = () => true
async function* chunks() {
  yield Buffer.from('1234')
  yield Buffer.from('5678')
}

async function isolated(run: (store: ReturnType<typeof openAttachments>, home: string, db: ReturnType<typeof openDatabase>) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), 'aide-attachment-'))
  const db = openDatabase(home)
  try {
    await run(openAttachments(db, home), home, db)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}

test('每块写完再读下一块，上传期间不发布半份文件，原件随备份恢复', () => isolated(async (store, home, db) => {
  async function* upload() {
    yield Buffer.from('1234')
    const [part] = readdirSync(home).filter((name) => name.endsWith('.part'))
    expect(statSync(join(home, part!)).size).toBe(4)
    expect(store.list()).toEqual([])
    expect(await store.save(input, chunks(), valid)).toBe('busy')
    yield Buffer.from('5678')
  }
  const result = await store.save(input, upload(), valid)
  const [file] = store.list()
  expect(result).toEqual(file)
  expect(file).toMatchObject({ ...input, digest: createHash('sha256').update('12345678').digest('hex') })
  expect(statSync(join(home, 'attachments', file!.id)).mode & 0o777).toBe(0o600)
  const backup = join(home, 'backup')
  const restored = join(home, 'restored')
  expect(createBackup(db, home, backup).files).toContainEqual({ path: `attachments/${file!.id}`, size: 8, digest: file!.digest })
  expect(restoreBackup(backup, restored).missingAttachments).toEqual([])
  writeFileSync(join(restored, 'attachments', file!.id), '12345679')
  expect(verifyHome(restored).missingAttachments).toEqual([file!.id])
  writeFileSync(join(home, 'attachments', file!.id), '87654321')
  expect(await store.download(file!.id)).toBeNull()
  expect(store.remove(file!.id)).toBe(true)
  expect(store.list()).toEqual([])
  expect(readdirSync(join(home, 'attachments'))).toEqual([])
}))

test('100 MiB 流每写完 1 MiB 再继续，途中断流不占用下一次的额度', () => isolated(async (store, home) => {
  const chunk = Buffer.alloc(1024 * 1024, 42)
  const large = { ...input, bytes: 100 * chunk.length }
  async function* source(stopAt: number) {
    for (let n = 1; n <= 100; n++) {
      yield chunk
      const [part] = readdirSync(home).filter((name) => name.endsWith('.part'))
      expect(statSync(join(home, part!)).size).toBe(n * chunk.length)
      if (n === stopAt) throw Error('中断上传')
    }
  }
  await expect(store.save(large, source(50), valid)).rejects.toThrow('中断上传')
  expect(store.list()).toEqual([])
  expect(readdirSync(home).filter((name) => name.endsWith('.part'))).toEqual([])
  expect(await store.save(large, source(0), valid)).toMatchObject(large)
  expect(store.list()).toHaveLength(1)
}))

test('附件总量到上限时不拉取文件流', () => isolated(async (store, _home, db) => {
  const insert = db.prepare('INSERT INTO attachments VALUES(?,?,?,?,?,?)')
  for (let n = 0; n < 4; n++)
    insert.run(crypto.randomUUID(), input.name, input.type, 128 * 1024 * 1024, 'a'.repeat(64), n)
  async function* unexpected() { throw Error('不应拉取正文') }
  expect(await store.save(input, unexpected(), valid)).toBe('full')
}))

test('断流、少传、多传和登录失效都清理暂存，后续上传仍可用', () => isolated(async (store, home) => {
  async function* broken() {
    yield Buffer.from('1234')
    throw Error('模拟断流')
  }
  await expect(store.save(input, broken(), valid)).rejects.toThrow('模拟断流')
  expect(await store.save({ ...input, bytes: 9 }, chunks(), valid)).toBe('size')
  expect(await store.save({ ...input, bytes: 7 }, chunks(), valid)).toBe('size')
  let active = true
  async function* expired() {
    yield Buffer.from('12345678')
    active = false
  }
  expect(await store.save(input, expired(), () => active)).toBe('expired')
  expect(store.list()).toEqual([])
  expect(readdirSync(home).filter((name) => name.endsWith('.part'))).toEqual([])
  expect(readdirSync(join(home, 'attachments'))).toEqual([])
  expect(await store.save(input, chunks(), valid)).toMatchObject(input)
}))
