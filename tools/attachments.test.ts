import { beginArtifactAttempt } from '../apps/server/src/modules/chat/artifact-attempt.js'
import { mediaAccess } from '../apps/server/src/modules/chat/media-access.js'
import { inputPlan, stageInputFiles } from '../apps/server/src/modules/sandbox/staging.js'
import { once } from 'node:events'
import { serve } from '@hono/node-server'
import { attachmentRoutes } from '../apps/server/src/routes/attachments.js'
import { artifactRoutes } from '../apps/server/src/routes/artifacts.js'
import { sessionSearch } from '../apps/server/src/modules/history/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { markAsUntransferable } from 'node:worker_threads'
import { expect, test } from 'vitest'
import { safeSandboxFileName } from '@aide/contracts'
import { openArtifacts } from '../apps/server/src/modules/artifacts/index.js'
import { openDatabase } from '../apps/server/src/database.js'
import { hasFfmpegBinary, openAttachments, prepareImage } from '../apps/server/src/modules/attachments/index.js'
import { createBackup, restoreBackup, verifyHome } from '../apps/server/src/modules/backup/index.js'

const input = { name: '合成样本.mp4', type: 'video/mp4' as const, bytes: 8 }
const valid = () => true
async function* chunks() {
  yield Buffer.from('1234')
  yield Buffer.from('5678')
}

async function isolated(
  run: (store: ReturnType<typeof openAttachments>, home: string, db: ReturnType<typeof openDatabase>) => Promise<void>,
) {
  const home = mkdtempSync(join(tmpdir(), 'aide-attachment-'))
  const db = openDatabase(home)
  try {
    await run(openAttachments(db, home), home, db)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
}

test('每块写完再读下一块，上传期间不发布半份文件，原件随备份恢复', () =>
  isolated(async (store, home, db) => {
    async function* upload() {
      yield Buffer.from('1234')
      const [part] = readdirSync(home).filter((name) => name.endsWith('.part'))
      expect(statSync(join(home, part!)).size).toBe(4)
      expect(store.list()).toEqual([])
      const other = await store.save({ ...input, name: '并发.mp4' }, chunks(), valid)
      if (typeof other === 'string') throw Error(other)
      expect(store.list()).toEqual([other])
      expect(store.remove(other.id)).toBe(true)
      yield Buffer.from('5678')
    }
    const result = await store.save(input, upload(), valid)
    const [file] = store.list()
    expect(result).toEqual(file)
    expect(file).toMatchObject({ ...input, digest: createHash('sha256').update('12345678').digest('hex') })
    expect(statSync(join(home, 'attachments', file!.id)).mode & 0o777).toBe(0o600)
    const backup = join(home, 'backup')
    const restored = join(home, 'restored')
    expect(createBackup(db, home, backup).files).toContainEqual({
      path: `attachments/${file!.id}`,
      size: 8,
      digest: file!.digest,
    })
    expect(restoreBackup(backup, restored).missingAttachments).toEqual([])
    writeFileSync(join(restored, 'attachments', file!.id), '12345679')
    expect(verifyHome(restored).missingAttachments).toEqual([file!.id])
    writeFileSync(join(home, 'attachments', file!.id), 'short')
    expect(await store.download(file!.id)).toBeNull()
    expect(store.remove(file!.id)).toBe(true)
    expect(store.list()).toEqual([])
    expect(readdirSync(join(home, 'attachments'))).toEqual([])
  }))

test('同名同内容复用已校验的原件，同名异内容和已损坏文件不合并', () =>
  isolated(async (store, home) => {
    const photo = { name: '样本.png', type: 'image/png' as const, bytes: 8 }
    const first = await store.save(photo, chunks(), valid)
    if (typeof first === 'string') throw Error(first)
    expect(await store.save(photo, chunks(), valid)).toEqual(first)
    expect(store.list()).toHaveLength(1)
    expect(readdirSync(home).filter((name) => name.endsWith('.part'))).toEqual([])
    expect(readdirSync(join(home, 'attachments'))).toEqual([first.id])
    async function* different() {
      yield Buffer.from('87654321')
    }
    expect(await store.save(photo, different(), valid)).not.toEqual(first)
    writeFileSync(join(home, 'attachments', first.id), '00000000')
    expect(await store.save(photo, chunks(), valid)).not.toEqual(first)
    expect(store.list()).toHaveLength(3)
  }))

test('上传路由逐块归还独占缓冲区，保留共享切片与不可转移的内存', () =>
  isolated(async (store, home) => {
    const block = Buffer.alloc(64 * 1024, 0x61)
    const shared = Buffer.alloc(64 * 1024 + 2, 0x62)
    const pinned = Buffer.alloc(64 * 1024, 0x63)
    markAsUntransferable(pinned.buffer)
    const expected = Buffer.concat([block, shared.subarray(1, -1), pinned])
    async function* body() {
      yield block
      yield shared.subarray(1, -1)
      yield pinned
    }
    const response = await attachmentRoutes(store, valid).request('/', {
      method: 'POST', headers: {
        'x-aide-filename': 'sample.mp4', 'content-type': 'video/mp4', 'content-length': String(expected.length),
      },
    }, { incoming: Readable.from(body()) })
    expect(response.status).toBe(201)
    const [file] = store.list()
    expect(file?.digest).toBe(createHash('sha256').update(expected).digest('hex'))
    expect(statSync(join(home, 'attachments', file!.id)).size).toBe(expected.length)
    expect(block.byteLength).toBe(0)
    expect(shared.byteLength).toBe(64 * 1024 + 2)
    expect(pinned.byteLength).toBe(64 * 1024)
  }))

test('沙盒原件跨块和尾段的摘要一致，摘要不符不发布且释放暂存', () =>
  isolated(async (store, home, db) => {
    const bytes = Buffer.concat([Buffer.alloc(65536, 42), Buffer.alloc(65536, 43), Buffer.from('尾段')])
    const path = join(home, 'output.mp4')
    writeFileSync(path, bytes)
    const digest = createHash('sha256').update(bytes).digest('hex')
    await expect(store.saveFromPath(path, 'output.mp4', null, '0'.repeat(64))).rejects.toThrow('沙盒输出文件已变化')
    expect(readdirSync(home).filter(name => name.endsWith('.part'))).toEqual([])
    expect(db.prepare('SELECT count(*) FROM media_uploads').pluck().get()).toBe(0)
    const file = await store.saveFromPath(path, 'output.mp4', null, digest)
    expect(file).toMatchObject({ bytes: bytes.length, digest })
    const item = await store.download(file!.id, { start: 65535, end: bytes.length - 1 })
    expect(Buffer.concat(await item!.stream.toArray()).equals(bytes.subarray(65535))).toBe(true)
  }))

test.skipIf(!hasFfmpegBinary())('多块拼图与缓存一致，临时音轨已清理，缩略图按原字节返回', () =>
  isolated(async (store, home) => {
    const source = join(home, 'sample.mp4')
    execFileSync('ffmpeg', [
      '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=448x252:rate=5:duration=2',
      '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono:d=2', '-threads', '1', '-c:v', 'mpeg4', '-c:a', 'aac', source,
    ], { timeout: 10000, env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, LC_ALL: 'C' } })
    const file = (await store.saveFromPath(source, 'sample.mp4'))!
    const frames = join(home, 'cache', 'frames')
    const inspect = () => store.inspectMedia(file.id, AbortSignal.timeout(10000), {
      transcribeAudio: async path => {
        const wav = readFileSync(path)
        expect(wav.readUInt16LE(22)).toBe(1)
        expect(wav.readUInt32LE(24)).toBe(16000)
        return '合成音轨'
      },
    })
    const first = await inspect()
    const [sheet] = readdirSync(frames)
    const jpeg = readFileSync(join(frames, sheet!))
    expect(jpeg.length).toBeGreaterThan(64 * 1024)
    expect(jpeg.length).toBeLessThanOrEqual(2 * 1024 * 1024)
    const encoded = jpeg.toString('base64')
    for (const result of [first, await inspect()]) {
      expect(result.contactSheetJpeg).toBe(encoded)
      expect(result.contactSheetDataUrl).toBe('data:image/jpeg;base64,' + encoded)
      expect(result.transcript).toBe('合成音轨')
      expect(result.text).not.toContain(encoded)
    }
    expect(readdirSync(frames)).toEqual([sheet])

    const photo = await store.save({ name: 'sheet.jpg', type: 'image/jpeg', bytes: jpeg.length }, Readable.from([jpeg]), valid)
    if (typeof photo === 'string') throw Error(photo)
    const path = store.verifiedPath(photo.id)!.path
    const thumbnail = await prepareImage(path, photo, 'thumbnail', AbortSignal.timeout(10000), {
      platform: 'linux', cacheDir: join(home, 'cache', 'images'),
    })
    if (typeof thumbnail === 'string' || thumbnail.mode !== 'vision') throw Error('未能生成缩略图')
    const response = await attachmentRoutes(store, valid).request('/' + photo.id + '/thumbnail')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/jpeg')
    expect(Buffer.from(await response.arrayBuffer()).toString('base64')).toBe(thumbnail.jpeg)
  }), 30000)

test('重复开库不修改既有对话，图片编号与发送方式随备份恢复', () =>
  isolated(async (store, home, db) => {
    const oldId = crypto.randomUUID()
    db.prepare("INSERT INTO turns(id,question,state) VALUES(?,'已有对话','done')").run(oldId)
    const upgraded = openDatabase(home)
    try {
      expect(upgraded.prepare('SELECT id,kind,title FROM chat_topics').all()).toEqual([
        { id: 1, kind: 'main', title: '主对话' },
      ])
      expect(upgraded.prepare('SELECT image FROM turns WHERE id=?').pluck().get(oldId)).toBeNull()
      const file = await store.save({ name: '截图.png', type: 'image/png', bytes: 8 }, chunks(), valid)
      if (typeof file === 'string') throw Error(file)
      const image = JSON.stringify({ id: file.id, mode: 'text', model: 'sample', base: 'http://127.0.0.1:1/v1' })
      const id = crypto.randomUUID()
      upgraded.prepare("INSERT INTO turns(id,question,state,image) VALUES(?,'这是什么','done',?)").run(id, image)
      const backup = join(home, 'backup')
      const restored = join(home, 'restored')
      createBackup(upgraded, home, backup)
      expect(restoreBackup(backup, restored).missingAttachments).toEqual([])
      const copy = openDatabase(restored)
      try {
        expect(copy.prepare('SELECT image FROM turns WHERE id=?').pluck().get(id)).toBe(image)
      } finally {
        copy.close()
      }
    } finally {
      upgraded.close()
    }
  }))

test('100 MiB 流每写完 1 MiB 再继续，途中断流不占用下一次的额度', () =>
  isolated(async (store, home) => {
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

test('附件总量到上限时不拉取文件流', () =>
  isolated(async (store, _home, db) => {
    const insert = db.prepare('INSERT INTO attachments(id,name,type,bytes,digest,created) VALUES(?,?,?,?,?,?)')
    for (let n = 0; n < 4; n++)
      insert.run(crypto.randomUUID(), input.name, input.type, 128 * 1024 * 1024, 'a'.repeat(64), n)
    async function* unexpected() {
      throw Error('不应拉取正文')
    }
    expect(await store.save(input, unexpected(), valid)).toBe('full')
  }))

test('容量已满时重新发送已落盘的完全相同附件直接去重复用，不占用新配额', () =>
  isolated(async (store, _home, db) => {
    const saved = await store.save(input, chunks(), valid)
    if (typeof saved === 'string') throw Error(saved)
    const insert = db.prepare('INSERT INTO attachments(id,name,type,bytes,digest,created) VALUES(?,?,?,?,?,?)')
    for (let n = 0; n < 4; n++)
      insert.run(crypto.randomUUID(), 'filler.bin', 'application/octet-stream', 128 * 1024 * 1024, 'b'.repeat(64), n)
    const reused = await store.save(input, chunks(), valid)
    expect(reused).toMatchObject({ id: saved.id, digest: saved.digest })
  }))

test('断流、少传、多传和登录失效都清理暂存，后续上传仍可用', () =>
  isolated(async (store, home) => {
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

test('笔记和对话原件共享存储，编辑标题或移出资料库不会清空内容', () =>
  isolated(async (store) => {
    const note = await store.createNote({ title: '路线/周末', content: '# 集合地点\n北门', note: ' 备忘 ' })
    if (typeof note === 'string') throw Error(note)
    expect(note).toMatchObject({ name: '路线_周末.md', type: 'text/markdown', note: '备忘', inLibrary: true })
    const file = await store.save(input, chunks(), valid)
    if (typeof file === 'string') throw Error(file)
    expect(store.listLibrary()).toEqual([note])
    expect(store.updateLibraryMeta(file.id, { inLibrary: true, title: '  视频  ' })).toMatchObject({ title: '视频' })
    expect(store.updateLibraryMeta(note.id, { inLibrary: false })).toMatchObject({ note: '备忘', inLibrary: false })
    expect(store.listLibrary().map((item) => item.id)).toEqual([file.id])
    expect(await store.readDocument(note.id)).toContain('集合地点')
    expect(store.remove(note.id)).toBe(true)
    expect(await store.download(note.id)).toBeNull()
    expect(store.updateLibraryMeta(note.id, { title: '无效' })).toBeNull()
  }))

test('并发预留总量不能超过共享额度，失败后返还容量', () =>
  isolated(async (store) => {
    const large = { ...input, bytes: 256 * 1024 * 1024 }
    async function* nested() {
      expect(await store.save(input, chunks(), valid)).toBe('full')
      yield Buffer.from('x')
    }
    async function* outer() {
      expect(await store.save(large, nested(), valid)).toBe('size')
      expect(await store.save(input, chunks(), valid)).toMatchObject(input)
      yield Buffer.from('y')
    }
    expect(await store.save(large, outer(), valid)).toBe('size')
    expect(store.list()).toHaveLength(1)
  }))

test('从资料库移除已被成果引用的笔记，原件仍可读取且不会被误删', () =>
  isolated(async (store, home, db) => {
    const note = await store.createNote({ title: '记录', content: '完整版本' })
    if (typeof note === 'string') throw Error(note)
    const artifacts = openArtifacts(db, home, { attachments: store })
    const saved = artifacts.registerAttachment({ attachmentId: note.id })
    expect(saved?.version.attachmentId).toBe(note.id)
    expect(store.remove(note.id)).toBe('in-use')
    expect(store.updateLibraryMeta(note.id, { inLibrary: false })).toMatchObject({ inLibrary: false })
    expect(store.listLibrary()).toEqual([])
    expect(await store.readDocument(note.id)).toContain('完整版本')
    expect(verifyHome(home).missingArtifacts).toEqual([])
  }))

test('真实 HTTP GET 按字节范围返回 206，支持尾段、越界和取消下载', () =>
  isolated(async (store) => {
    const file = await store.save(input, chunks(), valid)
    if (typeof file === 'string') throw Error(file)
    const api = attachmentRoutes(store, (token) => token === 'test')
    const server = serve({ fetch: api.fetch, port: 0, hostname: '127.0.0.1' })
    await once(server, 'listening')
    const { port } = server.address() as { port: number }
    const url = `http://127.0.0.1:${port}/${file.id}`
    const get = (range?: string) => fetch(url, { headers: { cookie: 'aide=test', ...(range ? { range } : {}) } })
    try {
      expect((await fetch(url)).status).toBe(401)
      for (const [range, expected, span] of [
        ['bytes=2-5', '3456', '2-5'],
        ['bytes=5-', '678', '5-7'],
        ['bytes=-2', '78', '6-7'],
        ['bytes=7-99', '8', '7-7'],
        ['bytes=0-0', '1', '0-0'],
      ] as const) {
        const response = await get(range)
        expect(response.status).toBe(206)
        expect(response.headers.get('accept-ranges')).toBe('bytes')
        expect(response.headers.get('content-range')).toBe(`bytes ${span}/8`)
        expect(response.headers.get('content-length')).toBe(String(expected.length))
        expect(response.headers.get('content-type')).toBe('video/mp4')
        expect(await response.text()).toBe(expected)
      }
      const multipart = await get('bytes=1-2,4-5')
      expect(multipart.status).toBe(206)
      expect(multipart.headers.get('content-type')).toMatch(/^multipart\/byteranges; boundary=/)
      const body = await multipart.text()
      expect(body).toContain('Content-Range: bytes 1-2/8\r\n\r\n23\r\n')
      expect(body).toContain('Content-Range: bytes 4-5/8\r\n\r\n56\r\n')
      for (const range of ['bytes=8-', 'bytes=4-2', 'bytes=-0', 'bytes=a-b']) {
        const bad = await get(range)
        expect(bad.status).toBe(416)
        expect(bad.headers.get('content-range')).toBe('bytes */8')
      }
      const entire = await get()
      expect(entire.status).toBe(200)
      expect(await entire.text()).toBe('12345678')
      await (await get()).body?.cancel()
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }))

test('删除产物清除版本、追问与轮次卡片，仅回收无引用的磁盘原件', () =>
  isolated(async (store, home, db) => {
    const artifacts = openArtifacts(db, home, { attachments: store })
    const source = join(home, 'output.mp4')
    writeFileSync(source, '12345678')
    const files = await Promise.all(
      ['shared', 'internal', 'chat', 'library'].map(async (name) => {
        if (name === 'shared' || name === 'internal') return (await store.saveFromPath(source, name + '.mp4'))!.id
        const saved = await store.save({ ...input, name: name + '.mp4' }, chunks(), valid, {
          inLibrary: name === 'library',
        })
        if (typeof saved === 'string') throw Error(saved)
        return saved.id
      }),
    )
    const turnId = crypto.randomUUID()
    db.prepare("INSERT INTO turns(id,question,state,files) VALUES(?,'文件','done',?)").run(
      turnId,
      JSON.stringify([{ id: files[2] }]),
    )
    const other = artifacts.registerAttachment({ attachmentId: files[0]! })!
    const { artifact } = artifacts.createText({ title: '样本', content: '第一版', turnId })
    for (const attachmentId of files)
      expect(artifacts.registerAttachment({ attachmentId, artifactId: artifact.id, turnId })).toBeTruthy()
    db.prepare("INSERT INTO artifact_followups VALUES(?,?,1,'','追问','答复',1)").run(crypto.randomUUID(), artifact.id)
    expect(readdirSync(join(home, 'artifacts'))).toHaveLength(1)
    const routes = artifactRoutes(artifacts, (token) => token === 'local')
    const remove = () => routes.request('/' + artifact.id, { method: 'DELETE', headers: { cookie: 'aide=local' } })
    expect((await remove()).status).toBe(204)
    expect((await remove()).status).toBe(404)
    expect(readdirSync(join(home, 'artifacts'))).toEqual([])
    expect(db.prepare('SELECT artifacts FROM turns WHERE id=?').pluck().get(turnId)).toBe('[]')
    for (const table of ['artifact_versions', 'artifact_followups'])
      expect(db.prepare(`SELECT count(*) FROM ${table} WHERE artifactId=?`).pluck().get(artifact.id)).toBe(0)
    expect(store.find(files[1]!)).toBeNull()
    expect(readdirSync(join(home, 'attachments')).sort()).toEqual([files[0], files[2], files[3]].sort())
    expect(artifacts.remove(other.artifact.id)).toBe(true)
    expect(store.find(files[0]!)).toBeNull()
    expect(store.listLibrary()[0]?.id).toBe(files[3])
  }))

test(
  '200 份仅产物使用的快照不占用用户上传槽',
  () =>
    isolated(async (store, home, db) => {
      const artifacts = openArtifacts(db, home, { attachments: store })
      for (let n = 0; n < 200; n++) {
        const file = await store.save({ ...input, name: `file-${n}.mp4` }, chunks(), valid)
        if (typeof file === 'string') throw Error(file)
        expect(artifacts.registerAttachment({ attachmentId: file.id })).toBeTruthy()
      }
      expect(await store.save(input, chunks(), valid)).toMatchObject(input)
    }),
  15000,
)

test('历史搜索对任务与普通发言独立取候选，超过 200 次交付也保留普通命中', () =>
  isolated(async (_store, _home, db) => {
    const insert = db.prepare("INSERT INTO turns(id,question,kind,state) VALUES(?,?,?,'done')")
    const id = crypto.randomUUID()
    insert.run(id, '原始偏好记录 juniper', 'chat')
    db.transaction(() => {
      for (let i = 0; i < 250; i++) insert.run(crypto.randomUUID(), 'juniper', 'task')
    })()
    const hits = sessionSearch(db, { query: 'juniper' }).hits
    expect(hits[0]?.turnId).toBe(id)
    expect(hits.filter((hit) => hit.kind === 'task')).toHaveLength(2)
  }))

test('删除委托披露专属记忆数，清理全文索引、抑制恢复且不撤销核心画像', () =>
  isolated(async (_store, _home, db) => {
    const memory = openMemory(db)
    const tasks = openDelegations(db, memory)
    const id = crypto.randomUUID()
    db.prepare("INSERT INTO delegations(id,origin,state,terms) VALUES(?,?,'Active','{}')").run(id, crypto.randomUUID())
    const texts = ['青山路线选溪边', '日落时段拍摄']
    for (const text of texts) {
      expect(memory.consider({ text, quote: text, scope: 'delegation', delegation: id, source: 'user' }).status).toBe(
        'stored',
      )
    }
    expect(tasks.impact(id)?.effects.join('')).toContain('关联委托专属记忆 2 条')
    const before = memory.revocationVersion()
    expect(db.prepare('SELECT count(*) FROM memories_fts').pluck().get()).toBe(2)
    expect(tasks.remove(id, true)).toBe(204)
    expect(memory.revocationVersion()).toBe(before)
    expect(memory.list()).toHaveLength(0)
    expect(db.prepare('SELECT count(*) FROM memories_fts').pluck().get()).toBe(0)
    for (const text of texts) expect(memory.suppressed(text)).toBe(true)
  }))

test('清理未发布产物和删除已发布产物都保留去重命中的用户待发上传', () =>
  isolated(async (store, home, db) => {
    const upload = await store.save(input, chunks(), valid)
    if (typeof upload === 'string') throw Error(upload)
    const path = join(home, 'generated.mp4')
    writeFileSync(path, '12345678')
    const reused = await store.saveFromPath(path, input.name)
    const own = await store.saveFromPath(path, 'own.mp4')
    expect(reused).toMatchObject({ id: upload.id, createdByAttempt: false })
    expect(own?.createdByAttempt).toBe(true)
    const artifacts = openArtifacts(db, home, { attachments: store })
    artifacts.discardUnpublished([], new Set([upload.id, own!.id]))
    expect(store.find(own!.id)).toBeNull()
    expect(store.find(upload.id)).toEqual(upload)
    const published = artifacts.registerAttachment({ attachmentId: upload.id })!
    expect(artifacts.remove(published.artifact.id)).toBe(true)
    expect(store.verifiedPath(upload.id)?.file).toEqual(upload)
  }))

test('分段读取复用校验，同尺寸改写后拒绝原件与范围请求', () =>
  isolated(async (store, home) => {
    const file = await store.save(input, chunks(), valid)
    if (typeof file === 'string') throw Error(file)
    const part = (start: number) => store.download(file.id, { start, end: start + 1 })
    const slices = await Promise.all([part(0), part(3)])
    expect(await Promise.all(slices.map(async (item) => (await item!.stream.toArray()).join('')))).toEqual(['12', '45'])
    writeFileSync(join(home, 'attachments', file.id), 'abcdefgh')
    expect(await part(1)).toBeNull()
    expect(await store.download(file.id)).toBeNull()
  }))

test('归档精确复合编号不会被 201 个高频分词命中挤出', () =>
  isolated(async (_store, _home, db) => {
    const insert = db.prepare("INSERT INTO turns(id,question,compacted,state) VALUES(?,?,1,'done')")
    const id = crypto.randomUUID()
    insert.run(id, '合成回执 ORDER-1234')
    for (let i = 0; i < 201; i++) insert.run(crypto.randomUUID(), 'ORDER 1234')
    expect(sessionSearch(db, { query: 'ORDER-1234', limit: 1 }).hits).toMatchObject([{ turnId: id, compacted: true }])
    const cjkAdjacentId = crypto.randomUUID()
    insert.run(cjkAdjacentId, '订单AB-123已完成')
    expect(sessionSearch(db, { query: 'AB-123', limit: 1 }).hits).toMatchObject([{ turnId: cjkAdjacentId }])
    const insertWithAnswer = db.prepare("INSERT INTO turns(id,question,answer,compacted,state) VALUES(?,?,?,1,'done')")
    for (let i = 0; i < 6; i++) insertWithAnswer.run(crypto.randomUUID(), '随便聊聊', '今天喝 茶 吧')
    const embeddedCjkId = crypto.randomUUID()
    insertWithAnswer.run(embeddedCjkId, '我最喜欢喝龙井绿茶', '记下了')
    expect(sessionSearch(db, { query: '茶', limit: 3 }).hits.map((h) => h.turnId)).toContain(embeddedCjkId)
    for (let i = 0; i < 65; i++) insert.run(crypto.randomUUID(), `关于绿茶记录 ${i}`)
    expect(sessionSearch(db, { query: 'ORDER-1234 茶', limit: 1 }).hits).toMatchObject([{ turnId: id }])

    const used = new Set<string>()
    const started = performance.now()
    let lastAllocated = ''
    for (let i = 0; i < 2000; i++) lastAllocated = safeSandboxFileName('Report.CSV', used)
    expect(lastAllocated).toBe('Report_2000.CSV')
    expect(performance.now() - started).toBeLessThan(200)
    expect(safeSandboxFileName(`${'a'.repeat(130)}.xlsx`).endsWith('.xlsx')).toBe(true)
  }))

test('旅行和临时住宿不会替换常住城市，搬家后仅替换常住地', () =>
  isolated(async (_store, _home, db) => {
    const memory = openMemory(db)
    const remember = (text: string) => memory.consider({ text, quote: text, scope: 'global', source: 'user', tier: 'core' }).memory!
    const city = remember('我常住南京')
    expect(city.topicKey).toBe('slot:residence_city')
    for (const text of ['旅行时我喜欢住在安静的酒店', '出差住在会议中心附近', '常住在上海', '我父母住在成都', '家人住在北京', '朋友住在武汉', '老婆老家住在南京']) {
      expect(remember(text).topicKey).not.toBe(city.topicKey)
      expect(memory.list().find((m) => m.id === city.id)?.status).toBe('active')
    }
    expect(remember('我常住在上海').topicKey).toBe(city.topicKey)
    expect(memory.list().find((m) => m.id === city.id)?.status).toBe('superseded')
  }))

test('共享同一 CSV 的并发草稿丢弃后，另一个仍可发布，最后一份引用释放后清理', () =>
  isolated(async (store, home, db) => {
    const artifacts = openArtifacts(db, home, { attachments: store })
    const path = join(home, 'report.csv')
    writeFileSync(path, 'a,b\n1,2')
    async function stage() {
      const draft = beginArtifactAttempt(artifacts)
      const file = (await store.saveFromPath(path, 'report.csv'))!
      draft.registerAttachment({ attachmentId: file.id }, file.createdByAttempt)
      return { draft, file }
    }
    const first = await stage()
    const second = await stage()
    expect(second.file).toMatchObject({ id: first.file.id, createdByAttempt: false })
    first.draft.discard()
    const [ref] = second.draft.publish()
    second.draft.discard()
    expect(store.verifiedPath(first.file.id)).toBeTruthy()
    const third = await stage()
    expect(artifacts.remove(ref!.id)).toBe(true)
    expect(store.verifiedPath(first.file.id)).toBeTruthy()
    third.draft.discard()
    expect(store.find(first.file.id)).toBeNull()
    const a = await stage()
    const b = await stage()
    a.draft.discard()
    b.draft.discard()
    expect(store.find(a.file.id)).toBeNull()
  }))

for (const name of ['report.csv', 'Report.csv']) {
  test('沙盒文件名大小写去重并同步分页首尾路径 ' + name, () =>
    isolated(async (store, home, db) => {
      const path = join(home, 'sample.csv')
      const refs = []
      for (const n of ['Report.csv', name]) {
        writeFileSync(path, 'a,b\n1,' + refs.length)
        const file = (await store.saveFromPath(path, n))!
        refs.push({ id: file.id, name: n, mime: file.type, size: file.bytes })
      }
      db.prepare("INSERT INTO turns(id,question,state,files) VALUES(?,'读表','done',?)")
        .run(crypto.randomUUID(), JSON.stringify(refs))
      const inputsDir = join(home, 'inputs')
      mkdirSync(inputsDir)
      await stageInputFiles({ inputsDir, stagedFiles: new Map() }, inputPlan(db, home, store, { topic: 1 }))
      const resolved = name.replace('.csv', '_2.csv')
      expect(readdirSync(inputsDir).sort()).toEqual(['Report.csv', resolved])
      const page = '文件 /inputs/' + name + '\n下一页 /inputs/' + name
      expect(mediaAccess(db, store, 1).correctPath(refs[1]!.id, page))
        .toBe('文件 /inputs/' + resolved + '\n下一页 /inputs/' + resolved)
    }))
}

test('产物附件加入资料库时校验 200 文件与 512 MiB 配额，超限时返回 413 且不越界入库', () =>
  isolated(async (store, home, db) => {
    const artifacts = openArtifacts(db, home, { attachments: store })
    const sample = join(home, 'artifact-out.md')
    writeFileSync(sample, '# generated')
    const generated = (await store.saveFromPath(sample, 'artifact-out.md'))!
    artifacts.registerAttachment({ attachmentId: generated.id })

    const insertQuotaRow = db.prepare(
      'INSERT INTO attachments(id,name,type,bytes,digest,created,in_library,title,note) VALUES(?,?,?,?,?,?,1,?,?)',
    )
    db.transaction(() => {
      for (let i = 0; i < 200; i++) {
        insertQuotaRow.run(crypto.randomUUID(), `f-${i}.txt`, 'text/plain', 16, '0'.repeat(64), i + 1, '', '')
      }
    }).immediate()

    expect(store.updateLibraryMeta(generated.id, { inLibrary: true })).toBe('full')
    expect(store.find(generated.id)?.inLibrary).toBe(false)

    const routes = attachmentRoutes(store, (token) => token === 'ok')
    const res = await routes.request('/' + generated.id, {
      method: 'PATCH',
      headers: { cookie: 'aide=ok', 'content-type': 'application/json' },
      body: JSON.stringify({ inLibrary: true }),
    })
    expect(res.status).toBe(413)
    expect(store.find(generated.id)?.inLibrary).toBe(false)
  }))

test('未发布的后台暂存产物不出现在公开附件列表，且 120 字中文标题笔记暂存文件名不超过 UTF-8 字节上限', () =>
  isolated(async (store, home, db) => {
    const artifacts = openArtifacts(db, home, { attachments: store })
    const raw = join(home, 'tentative.md')
    writeFileSync(raw, 'tentative output')
    const unpublished = (await store.saveFromPath(raw, 'tentative.md'))!
    expect(store.list().map((f) => f.id)).not.toContain(unpublished.id)
    expect(store.remove(unpublished.id)).toBe(false)
    const registered = artifacts.registerAttachment({ attachmentId: unpublished.id })!
    expect(store.list().map((f) => f.id)).toContain(unpublished.id)
    expect(store.updateLibraryMeta(unpublished.id, { inLibrary: true })).toMatchObject({ inLibrary: true })
    expect(artifacts.remove(registered.artifact.id)).toBe(true)
    expect(store.updateLibraryMeta(unpublished.id, { inLibrary: false })).toMatchObject({ inLibrary: false })
    const reopened = openAttachments(db, home)
    expect(reopened.list().map((f) => f.id)).toContain(unpublished.id)
    expect(await reopened.download(unpublished.id)).not.toBeNull()

    const longTitle = '长'.repeat(115)
    const note = await store.createNote({ title: longTitle, content: '正文' })
    if (typeof note === 'string') throw Error(note)
    const inputsDir = join(home, 'long-inputs')
    mkdirSync(inputsDir)
    await stageInputFiles(
      { inputsDir, stagedFiles: new Map() },
      inputPlan(db, home, store, { topic: 1, includeLibrary: true }),
    )
    const [stagedName] = readdirSync(inputsDir)
    expect(stagedName?.endsWith('.md')).toBe(true)
    expect(Buffer.byteLength(stagedName ?? '', 'utf8')).toBeLessThanOrEqual(180)
  }))
