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
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { openDatabase } from '../../database.js'
import { cjkBigrams } from '../../keywords.js'
import { ensureTurnsFtsIndex } from '../history/index.js'
import { embedLocalBatchSync, serializeEmbedding } from '../memory/index.js'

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

const copyRoots = ['materials', 'sources', 'reports', 'attachments', 'artifacts']

function attachments(db: Database.Database) {
  return Attachment.array().parse(db.prepare('SELECT * FROM attachments ORDER BY id').all())
}

function isSecretFileName(name: string) {
  const lower = name.toLowerCase()
  return lower === '.secret' || lower.endsWith('.secret') || lower.includes('.secret.')
}

function excluded(name: string) {
  const lower = name.toLowerCase()
  return (
    name === 'browser-profile' ||
    name === 'cache' ||
    name === 'spillover' ||
    name === 'tmp' ||
    name === 'temp' ||
    name === 'uploads' ||
    isSecretFileName(name) ||
    lower.endsWith('.part') ||
    lower.endsWith('.tmp') ||
    lower.endsWith('.sqlite-wal') ||
    lower.endsWith('.sqlite-shm')
  )
}

export const BACKUP_EXCLUDED_PATTERNS = [
  'browser-profile',
  'model.secret',
  'model.secret.*',
  'embedding.secret',
  'embedding.secret.*',
  'search.secret',
  'search.secret.*',
  'channels.secret',
  'channels.secret.*',
  'langfuse.secret',
  'langfuse.secret.*',
  '*.secret',
  '*.secret.*',
  '*.part',
  '*.tmp',
  'aide.sqlite-wal',
  'aide.sqlite-shm',
  'cache',
  'cache/spillover',
] as const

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
  const segments = rel.split(sep)
  const first = segments[0]
  if (!first || !allowedRoots.includes(first) || segments.some((seg) => excluded(seg)))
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

function syncMemoriesFtsIfNeeded(db: Database.Database) {
  const memCount = Number(db.prepare('SELECT COUNT(*) FROM memories').pluck().get() ?? 0)
  const ftsCount = Number(db.prepare('SELECT COUNT(*) FROM memories_fts').pluck().get() ?? 0)
  if (memCount === ftsCount) return
  db.exec('DELETE FROM memories_fts;')
  const insert = db.prepare(
    'INSERT INTO memories_fts(rowid, memory_id, text, triggers_text, bigrams) VALUES (?, ?, ?, ?, ?)',
  )
  const rows = db
    .prepare('SELECT rowid, id, text, triggers FROM memories ORDER BY rowid ASC')
    .all() as { rowid: number; id: string; text: string; triggers: string }[]
  for (const row of rows) {
    let trigList: string[] = []
    try {
      const parsed = JSON.parse(row.triggers)
      if (Array.isArray(parsed)) trigList = parsed.filter((x): x is string => typeof x === 'string')
    } catch {}
    const trigText = trigList.join(' ')
    insert.run(
      row.rowid,
      row.id,
      row.text,
      trigText,
      cjkBigrams(trigText ? `${row.text}\n${trigText}` : row.text),
    )
  }
}

function syncMemoriesEmbeddingsIfNeeded(db: Database.Database) {
  const missing = db
    .prepare('SELECT id, text, triggers FROM memories WHERE embedding IS NULL ORDER BY rowid ASC')
    .all() as { id: string; text: string; triggers: string }[]
  if (!missing.length) return
  const composed = missing.map((row) => {
    let trigList: string[] = []
    try {
      const parsed = JSON.parse(row.triggers)
      if (Array.isArray(parsed)) trigList = parsed.filter((x): x is string => typeof x === 'string')
    } catch {}
    return trigList.length ? `${row.text}\n${trigList.join(' ')}` : row.text
  })
  const batch = embedLocalBatchSync(composed)
  if (batch.length !== missing.length) return
  const update = db.prepare('UPDATE memories SET embedding = ?, embeddingModel = ? WHERE id = ?')
  db.transaction(() => {
    for (let i = 0; i < missing.length; i++) {
      const emb = batch[i]!
      update.run(serializeEmbedding(emb), emb.modelKey, missing[i]!.id)
    }
  }).immediate()
}

export function createBackup(db: Database.Database, home: string, target: string) {
  mkdirSync(target, { recursive: true, mode: 0o700 })
  if (existsSync(join(target, 'aide.sqlite')))
    throw Error('目标目录已有 aide.sqlite')
  const database = join(target, 'aide.sqlite')
  db.prepare('VACUUM INTO ?').run(database)
  const files: { path: string; digest: string; size: number }[] = []
  for (const root of copyRoots) {
    if (root !== 'attachments' && root !== 'artifacts') filesUnder(home, root, files)
  }
  const snapshot = new Database(database, { fileMustExist: true })
  try {
    snapshot.prepare('DELETE FROM attachment_upload').run()
    snapshot.prepare('DELETE FROM sandbox_runs').run()
    snapshot.prepare("UPDATE turns SET state='interrupted' WHERE state='writing'").run()
    snapshot
      .prepare(
        `UPDATE channel_inbox
         SET state = 'queued',
             turnId = CASE
               WHEN turnId IS NOT NULL AND EXISTS (
                 SELECT 1 FROM turns WHERE turns.id = channel_inbox.turnId AND turns.state = 'done'
               )
               THEN turnId
               ELSE NULL
             END
         WHERE state = 'running'`,
      )
      .run()
    snapshot
      .prepare(
        "UPDATE task_runs SET state='retry', retryAt=COALESCE(retryAt, created), lastError=COALESCE(lastError, '备份快照恢复待重试') WHERE state='running'",
      )
      .run()
    snapshot
      .prepare(
        "UPDATE observation_checks SET state='unknown', finished=COALESCE(finished, started) WHERE state='running'",
      )
      .run()
    snapshot
      .prepare("UPDATE browser_sites SET status='needs_login', cookieCount=0 WHERE status='logged_in'")
      .run()
    ensureTurnsFtsIndex(snapshot)
    syncMemoriesFtsIfNeeded(snapshot)
    syncMemoriesEmbeddingsIfNeeded(snapshot)

    const attachmentRows = attachments(snapshot)
    const attachmentById = new Map(attachmentRows.map((item) => [item.id, item]))
    for (const file of attachmentRows) {
      const path = join('attachments', file.id)
      const info = pathInfo(join(home, path))
      if (!info || !info.isFile() || info.isSymbolicLink() || info.size !== file.bytes)
        throw Error('附件原件不可用')
      files.push({ path, digest: file.digest, size: file.bytes })
    }
    const artifactVersions = snapshot
      .prepare(
        'SELECT id, attachmentId, size, digest FROM artifact_versions ORDER BY artifactId, version',
      )
      .all() as { id: string; attachmentId: string | null; size: number; digest: string }[]
    for (const ver of artifactVersions) {
      if (ver.attachmentId !== null) {
        const linked = attachmentById.get(ver.attachmentId)
        if (!linked || linked.digest !== ver.digest)
          throw Error('产物关联附件原件不可用')
        continue
      }
      const path = join('artifacts', ver.id)
      const info = pathInfo(join(home, path))
      if (!info || !info.isFile() || info.isSymbolicLink() || info.size !== ver.size)
        throw Error('产物原件不可用')
      files.push({ path, digest: ver.digest, size: ver.size })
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
    excluded: [...BACKUP_EXCLUDED_PATTERNS],
  }
  writeFileSync(join(target, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', {
    mode: 0o600,
  })
  return manifest
}

export function verifyHome(home: string) {
  const db = openDatabase(home)
  try {
    ensureTurnsFtsIndex(db)
    syncMemoriesFtsIfNeeded(db)
    db.prepare("INSERT INTO turns_fts(turns_fts) VALUES('integrity-check')").run()
    db.prepare("INSERT INTO memories_fts(memories_fts) VALUES('integrity-check')").run()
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
    const missingArtifacts = (
      db
        .prepare(
          'SELECT id, attachmentId, digest FROM artifact_versions ORDER BY artifactId, version',
        )
        .all() as { id: string; attachmentId: string | null; digest: string }[]
    ).filter((row) => {
      try {
        const filePath = row.attachmentId
          ? join(home, 'attachments', row.attachmentId)
          : join(home, 'artifacts', row.id)
        return digest(filePath) !== row.digest
      } catch {
        return true
      }
    })
    const count = (sql: string) => Number(db.prepare(sql).pluck().get())
    return {
      databaseVersion: Number(db.pragma('user_version', { simple: true })),
      missingAttachments: missingAttachments.map((item) => item.id),
      missingMaterials: missingMaterials.map((item) => item.id),
      missingReports: missingReports.map((item) => item.report),
      missingSources,
      missingArtifacts: missingArtifacts.map((item) => item.id),
      pendingRuns: count(
        "SELECT COUNT(*) FROM runs WHERE state IN ('queued','running','waiting_for_input','paused','retry_scheduled')",
      ),
      pendingDecisions: count("SELECT COUNT(*) FROM decisions WHERE status='pending'"),
      memorySuppressions: count('SELECT COUNT(*) FROM memory_suppressions'),
      revokedMaterials: count('SELECT COUNT(*) FROM material_versions WHERE revoked IS NOT NULL'),
      revokedGrants: count('SELECT COUNT(*) FROM grants WHERE revoked IS NOT NULL'),
      inboxNotifications: count('SELECT COUNT(*) FROM inbox_notifications'),
      topics: count('SELECT COUNT(*) FROM chat_topics'),
      turns: count('SELECT COUNT(*) FROM turns'),
      compactedTurns: count('SELECT COUNT(*) FROM turns WHERE compacted = 1'),
      memories: count("SELECT COUNT(*) FROM memories WHERE status = 'active'"),
      embeddedMemories: count('SELECT COUNT(*) FROM memories WHERE embedding IS NOT NULL'),
      artifacts: count('SELECT COUNT(*) FROM artifacts'),
      delegations: count('SELECT COUNT(*) FROM delegations'),
      schedules: count('SELECT COUNT(*) FROM schedules'),
      queuedChannelInbox: count("SELECT COUNT(*) FROM channel_inbox WHERE state = 'queued'"),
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
