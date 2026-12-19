import Database from 'better-sqlite3'
import { Attachment } from '@aide/contracts'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  openSync,
  readSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { openDatabase } from '../../database.js'

function digest(path: string) {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(64 * 1024)
  const fd = openSync(path, 'r')
  try {
    for (;;) {
      const bytes = readSync(fd, buffer, 0, buffer.length, null)
      if (!bytes) return hash.digest('hex')
      hash.update(buffer.subarray(0, bytes))
    }
  } finally {
    closeSync(fd)
  }
}

const copyRoots = ['materials', 'sources', 'reports', 'attachments']

function attachments(db: Database.Database) {
  return Attachment.array().parse(db.prepare('SELECT * FROM attachments ORDER BY id').all())
}

function excluded(name: string) {
  return (
    name === 'model.secret' ||
    name.startsWith('model.secret.') ||
    name === 'search.secret' ||
    name.startsWith('search.secret.') ||
    name.endsWith('.sqlite-wal') ||
    name.endsWith('.sqlite-shm')
  )
}

type BackupFile = { path: string; digest: string; size: number }

function pathInfo(path: string) {
  try {
    return lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function rejectNestedSymlinks(root: string, destination: string) {
  const resolvedRoot = resolve(root)
  const rel = relative(resolvedRoot, destination)
  let current = resolvedRoot
  const parts = rel.split(sep)
  for (const part of parts.slice(0, -1)) {
    current = join(current, part)
    const info = pathInfo(current)
    if (!info) break
    if (info.isSymbolicLink())
      throw Error('恢复目标包含符号链接：' + relative(resolvedRoot, current))
  }
  if (pathInfo(destination)?.isSymbolicLink())
    throw Error('恢复目标包含符号链接：' + rel)
}

function containedPath(root: string, path: string, allowedRoots: readonly string[]) {
  if (
    typeof path !== 'string' ||
    !path ||
    path.includes('\0') ||
    path.includes('\\') ||
    isAbsolute(path)
  )
    throw Error('备份清单包含非法路径')
  const resolvedRoot = resolve(root)
  const destination = resolve(resolvedRoot, path)
  const rel = relative(resolvedRoot, destination)
  if (!rel || rel.startsWith('..') || isAbsolute(rel))
    throw Error('备份清单包含越界路径：' + path)
  const first = rel.split(sep)[0]
  if (!first || !allowedRoots.includes(first))
    throw Error('备份清单包含不允许恢复的路径：' + path)
  return destination
}

function filesUnder(root: string, directory: string, output: BackupFile[]) {
  const full = join(root, directory)
  if (!existsSync(full)) return
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    if (excluded(entry.name)) continue
    const path = join(full, entry.name)
    const info = lstatSync(path)
    if (info.isSymbolicLink()) continue
    if (info.isDirectory()) filesUnder(root, join(directory, entry.name), output)
    else if (info.isFile()) {
      output.push({
        path: join(directory, entry.name),
        digest: digest(path),
        size: info.size,
      })
    }
  }
}

export function createBackup(db: Database.Database, home: string, target: string) {
  mkdirSync(target, { recursive: true, mode: 0o700 })
  if (existsSync(join(target, 'aide.sqlite')))
    throw Error('目标目录已有 aide.sqlite')
  const database = join(target, 'aide.sqlite')
  db.prepare('VACUUM INTO ?').run(database)
  const files: { path: string; digest: string; size: number }[] = []
  for (const root of copyRoots) {
    if (root !== 'attachments') filesUnder(home, root, files)
  }
  const snapshot = new Database(database, { fileMustExist: true })
  try {
    snapshot.prepare('DELETE FROM attachment_upload').run()
    for (const file of attachments(snapshot)) {
      const path = join('attachments', file.id)
      const info = lstatSync(join(home, path))
      if (!info.isFile() || info.size !== file.bytes) throw Error('附件原件不可用')
      files.push({ path, digest: file.digest, size: file.bytes })
    }
  } finally {
    snapshot.close()
  }
  for (const file of files) {
    const destination = join(target, file.path)
    mkdirSync(join(destination, '..'), { recursive: true, mode: 0o700 })
    copyFileSync(join(home, file.path), destination)
  }
  for (const file of files) {
    const destination = join(target, file.path)
    if (digest(destination) !== file.digest) throw Error('备份文件校验失败：' + file.path)
  }
  const manifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    database: {
      path: 'aide.sqlite',
      digest: digest(database),
    },
    files,
    excluded: ['model.secret', 'model.secret.*', 'search.secret', 'aide.sqlite-wal', 'aide.sqlite-shm', 'cache'],
  }
  writeFileSync(join(target, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', {
    mode: 0o600,
  })
  return manifest
}

export function verifyHome(home: string) {
  const db = openDatabase(home)
  try {
    const missingAttachments = attachments(db).filter((file) => {
      try {
        return digest(join(home, 'attachments', file.id)) !== file.digest
      } catch {
        return true
      }
    })
    const missingMaterials = (
      db
        .prepare(
          'SELECT id,digest FROM material_versions WHERE revoked IS NULL ORDER BY id',
        )
        .all() as { id: string; digest: string }[]
    ).filter((version) => {
      try {
        return digest(join(home, 'materials', version.id)) !== version.digest
      } catch {
        return true
      }
    })
    const missingReports = (
      db
        .prepare(
          "SELECT report,digest FROM runs WHERE report IS NOT NULL AND digest IS NOT NULL ORDER BY id",
        )
        .all() as { report: string; digest: string }[]
    ).filter((row) => {
      try {
        return digest(join(home, 'reports', row.report + '.md')) !== row.digest
      } catch {
        return true
      }
    })
    const missingSources = (
      db
        .prepare(
          `SELECT s.grantId AS grant,s.name,s.digest FROM sources s
           JOIN grants g ON g.id=s.grantId
           WHERE g.revoked IS NULL ORDER BY s.grantId,s.name`,
        )
        .all() as { grant: string; name: string; digest: string }[]
    )
      .filter((row) => {
        try {
          return digest(join(home, 'sources', row.grant, row.digest)) !== row.digest
        } catch {
          return true
        }
      })
      .map(({ grant, name }) => ({ grant, name }))
    const count = (sql: string) => Number(db.prepare(sql).pluck().get())
    return {
      databaseVersion: Number(db.pragma('user_version', { simple: true })),
      missingAttachments: missingAttachments.map((item) => item.id),
      missingMaterials: missingMaterials.map((item) => item.id),
      missingReports: missingReports.map((item) => item.report),
      missingSources,
      pendingRuns: count(
        "SELECT COUNT(*) FROM runs WHERE state IN ('queued','running','waiting_for_input','paused','retry_scheduled')",
      ),
      pendingDecisions: count("SELECT COUNT(*) FROM decisions WHERE status='pending'"),
      memorySuppressions: count('SELECT COUNT(*) FROM memory_suppressions'),
      revokedMaterials: count('SELECT COUNT(*) FROM material_versions WHERE revoked IS NOT NULL'),
      revokedGrants: count('SELECT COUNT(*) FROM grants WHERE revoked IS NOT NULL'),
      inboxNotifications: count('SELECT COUNT(*) FROM inbox_notifications'),
    }
  } finally {
    db.close()
  }
}

export function restoreBackup(source: string, targetHome: string) {
  if (existsSync(join(targetHome, 'aide.sqlite')))
    throw Error('目标环境已有数据库，拒绝覆盖')
  const manifest = JSON.parse(
    readFileSync(join(source, 'manifest.json'), 'utf8'),
  ) as {
    version: number
    database: { path: string; digest: string }
    files: BackupFile[]
  }
  if (
    !manifest ||
    manifest.version !== 1 ||
    manifest.database?.path !== 'aide.sqlite' ||
    typeof manifest.database.digest !== 'string' ||
    !Array.isArray(manifest.files)
  )
    throw Error('备份清单无效')
  const sourceDatabase = join(source, 'aide.sqlite')
  if (!existsSync(sourceDatabase) || !lstatSync(sourceDatabase).isFile())
    throw Error('数据库快照缺失')
  if (digest(sourceDatabase) !== manifest.database.digest)
    throw Error('数据库快照校验失败')

  const seen = new Set<string>()
  const entries = manifest.files.map((file) => {
    if (
      !file ||
      typeof file.path !== 'string' ||
      typeof file.digest !== 'string' ||
      !/^[0-9a-f]{64}$/i.test(file.digest) ||
      !Number.isInteger(file.size) ||
      file.size < 0
    )
      throw Error('备份清单无效')
    if (seen.has(file.path))
      throw Error('备份清单包含重复路径：' + file.path)
    seen.add(file.path)
    const sourceFile = containedPath(source, file.path, copyRoots)
    const destination = containedPath(targetHome, file.path, copyRoots)
    if (!existsSync(sourceFile) || !lstatSync(sourceFile).isFile())
      throw Error('备份文件缺失：' + file.path)
    rejectNestedSymlinks(targetHome, destination)
    let sourceDigest: string
    try {
      sourceDigest = digest(sourceFile)
    } catch {
      throw Error('备份文件缺失或损坏：' + file.path)
    }
    if (sourceDigest !== file.digest)
      throw Error('备份文件校验失败：' + file.path)
    return { file, sourceFile, destination }
  })

  mkdirSync(targetHome, { recursive: true, mode: 0o700 })
  for (const { file, sourceFile, destination } of entries) {
    mkdirSync(join(destination, '..'), { recursive: true, mode: 0o700 })
    copyFileSync(sourceFile, destination)
    if (digest(destination) !== file.digest)
      throw Error('备份文件校验失败：' + file.path)
  }
  const stagedDatabase = join(targetHome, `.aide.sqlite.restore-${randomUUID()}`)
  try {
    copyFileSync(sourceDatabase, stagedDatabase)
    if (digest(stagedDatabase) !== manifest.database.digest)
      throw Error('数据库快照校验失败')
    renameSync(stagedDatabase, join(targetHome, 'aide.sqlite'))
  } catch (error) {
    rmSync(stagedDatabase, { force: true })
    throw error
  }
  return verifyHome(targetHome)
}
