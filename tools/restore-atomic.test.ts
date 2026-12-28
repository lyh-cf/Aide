import Database from 'better-sqlite3'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openArtifacts } from '../apps/server/src/modules/artifacts/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { createBackup, restoreBackup, verifyHome } from '../apps/server/src/modules/backup/index.js'

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, copyFileSync: vi.fn(fs.copyFileSync), linkSync: vi.fn(fs.linkSync),
    renameSync: vi.fn(fs.renameSync), rmSync: vi.fn(fs.rmSync) }
})

const roots: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  vi.resetAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'aide-stage-'))
  roots.push(root)
  const home = join(root, 'original')
  const source = join(root, 'snapshot')
  const target = join(root, 'restore')
  const db = openDatabase(home)
  try {
    const attachments = openAttachments(db, home)
    await attachments.createNote({ title: '测试附件', content: '北岸' })
    openArtifacts(db, home, { attachments }).createText({ title: '方案', content: '南岸' })
    const manifest = createBackup(db, home, source)
    expect(manifest.files).toHaveLength(2)
    const save = (data = manifest) => writeFileSync(join(source, 'manifest.json'), JSON.stringify(data))
    const clean = () => {
      for (const parent of [root, target].filter(path => existsSync(path)))
        expect(readdirSync(parent).filter(path => path.startsWith('.aide-restore-stage-'))).toEqual([])
    }
    const retry = () => {
      save()
      clean()
      expect(existsSync(join(target, 'aide.sqlite'))).toBe(false)
      expect(restoreBackup(source, target)).toMatchObject({
        libraryItems: 1, artifacts: 1, missingAttachments: [], missingArtifacts: [],
      })
      for (const file of manifest.files) {
        expect(readFileSync(join(target, file.path))).toEqual(readFileSync(join(source, file.path)))
      }
      clean()
    }
    return { source, target, manifest, save, retry }
  } finally {
    db.close()
  }
}

test.each(['attachments', 'artifacts'])('清单漏列 %s 时按库中引用拒绝发布，可原地重试', async kind => {
  const { source, target, manifest, save, retry } = await fixture()
  const file = manifest.files.find(f => f.path.startsWith(kind + '/'))!
  const path = join(source, file.path)
  const original = readFileSync(path)
  rmSync(path)
  save({ ...manifest, files: manifest.files.filter(f => f !== file) })
  expect(() => restoreBackup(source, target)).toThrow(kind === 'attachments' ? /附件/ : /产物/)
  expect(existsSync(target)).toBe(false)
  writeFileSync(path, original)
  retry()
  expect(statSync(target).mode & 0o777).toBe(0o700)
})

test('第二次复制失败时清除暂存目录，原目标目录原封不动', async () => {
  const { source, target, retry } = await fixture()
  mkdirSync(target)
  writeFileSync(join(target, 'existing'), '保留')
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
  vi.mocked(copyFileSync).mockImplementationOnce(fs.copyFileSync).mockImplementationOnce(() => { throw Error('ENOSPC') })
  expect(() => restoreBackup(source, target)).toThrow(/恢复|复制/)
  expect(readdirSync(target)).toEqual(['existing'])
  retry()
  expect(readFileSync(join(target, 'existing'), 'utf8')).toBe('保留')
})

test('摘要正确但 SQLite 损坏时 CLI 只输出失败说明，原目录可重试', async () => {
  const { source, target, manifest, save, retry } = await fixture()
  const database = join(source, 'aide.sqlite')
  const original = readFileSync(database)
  const corrupt = Buffer.from('invalid SQLite')
  writeFileSync(database, corrupt)
  save({ ...manifest, database: { ...manifest.database, digest: createHash('sha256').update(corrupt).digest('hex') } })
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'tools/restore.ts', source, target], { encoding: 'utf8' })
  expect(result.status).toBe(1)
  expect(result.stderr).toMatch(/恢复失败/)
  expect(result.stderr).not.toContain('    at ')
  expect(result.stdout).toBe('')
  expect(existsSync(target)).toBe(false)
  writeFileSync(database, original)
  retry()
})

test('新目录整体改名失败后无残留', async () => {
  const { source, target, retry } = await fixture()
  vi.mocked(renameSync).mockImplementationOnce(() => { throw Error('EACCES') })
  expect(() => restoreBackup(source, target)).toThrow(/发布|恢复/)
  expect(existsSync(target)).toBe(false)
  retry()
})

test.each([2, 3])('已有目录第 %i 次发布失败，回滚本次文件且保留原内容', async failAt => {
  const { source, target, manifest, retry } = await fixture()
  mkdirSync(join(target, 'attachments'), { recursive: true })
  const keep = join(target, 'attachments', 'keep')
  writeFileSync(keep, '保留')
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
  const attempted: string[] = []
  vi.mocked(linkSync).mockImplementation((from, to) => {
    attempted.push(String(to))
    if (attempted.length === failAt) throw Error('EACCES')
    fs.linkSync(from, to)
  })
  expect(() => restoreBackup(source, target)).toThrow(/发布|恢复/)
  expect(attempted).toEqual([...manifest.files.map(f => join(target, f.path)), join(target, 'aide.sqlite')].slice(0, failAt))
  expect(readdirSync(target)).toEqual(['attachments'])
  expect(readdirSync(join(target, 'attachments'))).toEqual(['keep'])
  retry()
  expect(readFileSync(keep, 'utf8')).toBe('保留')
})

test('拒绝源目录中间符号链接、内嵌回跳和带有密钥后缀的路径', async () => {
  const { source, target, manifest, save, retry } = await fixture()
  const file = manifest.files[0]!
  const root = join(source, 'attachments')
  renameSync(root, root + '-real')
  symlinkSync(root + '-real', root)
  expect(() => restoreBackup(source, target)).toThrow(/符号链接/)
  rmSync(root)
  renameSync(root + '-real', root)
  for (const path of ['artifacts/../' + file.path, 'attachments/key.secret.bak']) {
    save({ ...manifest, files: [{ ...file, path }] })
    expect(() => restoreBackup(source, target)).toThrow(/路径/)
  }
  expect(existsSync(target)).toBe(false)
  retry()
})

test('摘要匹配但 quick_check 发现约束损坏时中止，修复快照后可重试', async () => {
  const { source, target, manifest, save, retry } = await fixture()
  const path = join(source, 'aide.sqlite')
  const bytes = readFileSync(path)
  const corrupt = new Database(path)
  try {
    corrupt.exec("PRAGMA ignore_check_constraints=ON; UPDATE chat_topics SET kind='unknown'")
  } finally { corrupt.close() }
  save({ ...manifest, database: { ...manifest.database, digest: createHash('sha256').update(readFileSync(path)).digest('hex') } })
  expect(() => restoreBackup(source, target)).toThrow(/快速检查失败/)
  expect(existsSync(target)).toBe(false)
  writeFileSync(path, bytes)
  retry()
})

test('已有目录遇到文件冲突保留原件，消除冲突后可直接复用相同原件', async () => {
  const { source, target, manifest, retry } = await fixture()
  const path = manifest.files[1]!.path
  mkdirSync(join(target, 'artifacts'), { recursive: true })
  writeFileSync(join(target, path), '另一份内容')
  expect(() => restoreBackup(source, target)).toThrow(/拒绝覆盖/)
  expect(readFileSync(join(target, path), 'utf8')).toBe('另一份内容')
  expect(readdirSync(target)).toEqual(['artifacts'])
  copyFileSync(join(source, path), join(target, path))
  const original = statSync(join(target, path)).ino
  retry()
  expect(statSync(join(target, path)).ino).toBe(original)
})

test.each(['remove', 'replace'])('发布失败前另一写入者 %s 了第二份原件，回滚保留新文件且继续清理第一份', async action => {
  const { source, target, manifest, retry } = await fixture()
  mkdirSync(target)
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
  const second = join(target, manifest.files[1]!.path)
  vi.mocked(linkSync).mockImplementation((from, to) => {
    if (to !== join(target, 'aide.sqlite')) return fs.linkSync(from, to)
    fs.unlinkSync(second)
    if (action === 'replace') writeFileSync(second, '并发新文件')
    throw Error('模拟发布中断')
  })
  expect(() => restoreBackup(source, target)).toThrow(/模拟发布中断/)
  expect(existsSync(join(target, 'attachments'))).toBe(false)
  if (action === 'replace') {
    expect(readFileSync(second, 'utf8')).toBe('并发新文件')
    rmSync(second)
  } else expect(readdirSync(target)).toEqual([])
  vi.mocked(linkSync).mockReset()
  retry()
})

test('已有目录在自身挂载点暂存，数据库发布后的清理失败只告警', async () => {
  const { source, target } = await fixture()
  mkdirSync(target)
  const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  let stage = ''
  vi.mocked(linkSync).mockImplementation((from, to) => {
    if (to === join(target, 'aide.sqlite')) {
      stage = dirname(String(from))
      if (dirname(stage) !== target) throw Error('EXDEV')
    }
    fs.linkSync(from, to)
  })
  vi.mocked(rmSync).mockImplementationOnce(() => { throw Error('EACCES') })
  expect(restoreBackup(source, target)).toMatchObject({ libraryItems: 1, artifacts: 1 })
  expect(warn).toHaveBeenCalledWith(expect.stringContaining(stage))
  expect(dirname(stage)).toBe(target)
  expect(verifyHome(target)).toMatchObject({ missingArtifacts: [], missingAttachments: [] })
})

test.each(['unrelated', 'foreign-key', 'schema_meta', 'event_inbox', 'runs', 'session_events', 'timers'])('验证与恢复均在写入前拒绝 %s 快照且可原地重试', async kind => {
  const { source, target, manifest, save, retry } = await fixture()
  const path = join(source, 'aide.sqlite')
  const original = readFileSync(path)
  if (kind === 'unrelated') rmSync(path)
  const snapshot = new Database(path)
  try {
    if (kind === 'unrelated') snapshot.exec('CREATE TABLE other(id INTEGER)')
    else if (kind === 'foreign-key') snapshot.exec("PRAGMA foreign_keys=OFF; UPDATE artifact_versions SET artifactId='absent'")
    else snapshot.exec(`DROP TABLE ${kind}`)
  } finally { snapshot.close() }
  const corrupt = readFileSync(path)
  save({ ...manifest, database: { ...manifest.database, digest: createHash('sha256').update(corrupt).digest('hex') } })
  const message = kind === 'foreign-key' ? /外键/ : /核心表/
  expect(() => verifyHome(source)).toThrow(message)
  expect(readFileSync(path).equals(corrupt)).toBe(true)
  expect(() => restoreBackup(source, target)).toThrow(message)
  expect(existsSync(target)).toBe(false)
  writeFileSync(path, original)
  retry()
})

test('导出时拒绝关联附件摘要一致但尺寸不同的产物版本', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-backup-size-'))
  roots.push(home)
  const db = openDatabase(home)
  try {
    const attachments = openAttachments(db, home)
    const file = await attachments.createNote({ title: '原件', content: '原始内容' })
    if (typeof file === 'string') throw Error(file)
    const artifacts = openArtifacts(db, home, { attachments })
    expect(artifacts.registerAttachment({ attachmentId: file.id })).toBeTruthy()
    db.exec('UPDATE artifact_versions SET size=size+1')
    expect(() => createBackup(db, home, join(home, 'snapshot'))).toThrow(/产物关联附件/)
  } finally { db.close() }
})
