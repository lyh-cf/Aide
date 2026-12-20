import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { openMaterials } from '../apps/server/src/modules/materials/index.js'
import { openMemory } from '../apps/server/src/modules/memory/index.js'
import { openNotifications } from '../apps/server/src/modules/notifications/index.js'
import { openDiagnostics } from '../apps/server/src/modules/diagnostics/index.js'
import { createBackup, restoreBackup, verifyHome } from '../apps/server/src/modules/backup/index.js'

test('一致性快照排除明文密钥，恢复后保留遗忘/撤权/待办且损坏文件明确不可用', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-backup-'))
  const target = mkdtempSync(join(tmpdir(), 'aide-backup-out-'))
  const restored = mkdtempSync(join(tmpdir(), 'aide-backup-restored-'))
  rmSync(restored, { recursive: true, force: true })
  const db = openDatabase(home)
  try {
    openAccount(home, db)
    writeFileSync(join(home, 'model.secret'), 'sk-DO_NOT_BACKUP_UP')
    const tasks = openDelegations(db)
    tasks.propose({ id: randomUUID(), question: '请研究项目 backup 的源码' })
    const draft = tasks.list()[0]!
    tasks.confirm(draft.id, { ...draft.terms, source: 'backup@1' })
    const materials = openMaterials(db, home)
    const material = materials.create({
      name: '简历',
      text: '可恢复资料',
      source: '粘贴',
      purpose: '测试',
      allowModel: true,
    })
    const current = materials.list().find((item) => item.id === material)!.current!
    const memory = openMemory(db, materials.isAvailable)
    const remembered = memory.consider({
      text: '长期偏好：可恢复记忆',
      quote: '以后记住可恢复记忆',
      source: 'user',
      scope: 'global',
    }).memory!
    memory.forget(remembered.id)
    const notifications = openNotifications(db)
    notifications.enqueue({
      delegation: draft.id,
      kind: 'test',
      title: '待恢复通知',
      body: '只恢复一次',
      dedupeKey: 'backup:test',
    }, 1000)
    notifications.dispatch(1000)

    const sourceText = '已授权来源快照'
    const sourceDigest = createHash('sha256').update(sourceText).digest('hex')
    mkdirSync(join(home, 'sources', 'grant-1'), { recursive: true })
    writeFileSync(join(home, 'sources', 'grant-1', sourceDigest), sourceText)
    db.prepare(
      'INSERT INTO grants(id,delegation,scope,label,recipient) VALUES(?,?,?,?,NULL)',
    ).run('grant-1', draft.id, 'delegation', '来源快照')
    db.prepare('INSERT INTO sources VALUES(?,?,?)').run(
      'grant-1',
      'snapshot.txt',
      sourceDigest,
    )
    mkdirSync(join(home, 'reports'), { recursive: true })
    const reportId = randomUUID()
    const reportText = '# 研究报告\n可恢复正文'
    writeFileSync(join(home, 'reports', reportId + '.md'), reportText)
    db.prepare(
      "UPDATE runs SET report=?,digest=?,draft=?,state='queued',lastError=? WHERE delegation=?",
    ).run(reportId, createHash('sha256').update(reportText).digest('hex'), reportText, 'Bearer sk-leak-check', draft.id)
    const runId = db.prepare('SELECT id FROM runs WHERE delegation=?').pluck().get(draft.id) as string
    db.prepare(
      "INSERT INTO decisions(id,delegation,run,reason,needed,options,status,created) VALUES(?,?,?,?,?,?,'pending',?)",
    ).run(randomUUID(), draft.id, runId, '缺少资料', '补充授权', '[]', 1000)
    db.prepare(
      "INSERT INTO run_events(run,attempt,kind,payload,at) VALUES(?, 'attempt-1', 'context', ?, 1000)",
    ).run(runId, JSON.stringify({ offloaded: 2, reason: 'threshold', beforeChars: 9000, afterChars: 4000 }))

    const manifest = createBackup(db, home, target)
    expect(existsSync(join(target, 'model.secret'))).toBe(false)
    expect(manifest.files.some((file) => file.path.includes('model.secret'))).toBe(false)
    expect(manifest.excluded).toContain('model.secret')
    const diagnostics = openDiagnostics(db).overview()
    expect(JSON.stringify(diagnostics)).not.toContain('sk-leak-check')
    expect(JSON.stringify(diagnostics)).toContain('[redacted]')
    expect(JSON.stringify(diagnostics)).toContain('threshold')
    expect(JSON.stringify(diagnostics)).toContain('offloaded')
    expect(diagnostics.runs[0]).toMatchObject({ state: 'queued', attempt: null })
    expect(diagnostics.eventCounts).toContainEqual({ kind: 'context', count: 1 })

    const summary = restoreBackup(target, restored)
    expect(summary).toMatchObject({
      databaseVersion: 43,
      missingMaterials: [],
      missingReports: [],
      missingSources: [],
      pendingRuns: 1,
      pendingDecisions: 1,
      memorySuppressions: 1,
      inboxNotifications: 1,
    })
    expect(summary.revokedMaterials).toBe(0)
    expect(existsSync(join(restored, 'model.secret'))).toBe(false)
    expect(existsSync(join(restored, 'sources', 'grant-1', sourceDigest))).toBe(true)
    const restoredDb = openDatabase(restored)
    try {
      const notificationsAfter = openNotifications(restoredDb)
      expect(notificationsAfter.dispatch(100000)).toBe(0)
      expect(notificationsAfter.overview().items).toHaveLength(1)
    } finally {
      restoredDb.close()
    }
    writeFileSync(join(restored, 'reports', reportId + '.md'), '损坏')
    writeFileSync(join(restored, 'sources', 'grant-1', sourceDigest), '损坏来源')
    expect(verifyHome(restored).missingReports).toEqual([reportId])
    expect(verifyHome(restored).missingSources).toEqual([
      { grant: 'grant-1', name: 'snapshot.txt' },
    ])
    expect(current.id).toBeTruthy()
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
    rmSync(target, { recursive: true, force: true })
    rmSync(restored, { recursive: true, force: true })
  }
})


test('备份恢复会从旧 schema 迁移，并实际执行备份与恢复 CLI 演练命令', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-backup-cli-'))
  const backupDir = join(mkdtempSync(join(tmpdir(), 'aide-backup-cli-out-')), 'snapshot')
  const restored = join(mkdtempSync(join(tmpdir(), 'aide-backup-cli-restore-')), 'home')
  const db = openDatabase(home)
  try {
    openAccount(home, db)
    const tasks = openDelegations(db)
    tasks.propose({ id: randomUUID(), question: '请研究项目 legacy 的源码' })
    const draft = tasks.list()[0]!
    tasks.confirm(draft.id, { ...draft.terms, source: 'legacy@1' })
    db.exec('ALTER TABLE turns DROP COLUMN image; DROP INDEX turns_topic_window; DROP INDEX turns_topic_time; DROP INDEX observation_live; DROP TABLE attachment_upload; DROP TABLE attachments; DROP TABLE tracking_continues; ALTER TABLE turns DROP COLUMN activity; DROP TABLE task_runs; ALTER TABLE turns DROP COLUMN stopped; ALTER TABLE turns DROP COLUMN suggestions; ALTER TABLE turns DROP COLUMN failure; ALTER TABLE turns DROP COLUMN memories; DROP TRIGGER progress_inbox_read; ALTER TABLE inbox_notifications DROP COLUMN readAt; ALTER TABLE memories DROP COLUMN reviewAt; ALTER TABLE memories DROP COLUMN forgottenTurn; ALTER TABLE memories DROP COLUMN expiresAt; PRAGMA user_version=25;')
    db.close()

    const saved = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'tools/backup.ts', backupDir],
      { env: { ...process.env, AIDE_HOME: home }, encoding: 'utf8' },
    )
    expect(saved.status, saved.stderr).toBe(0)
    const restoredRun = spawnSync(
      process.execPath,
      ['--import', 'tsx', 'tools/restore.ts', backupDir, restored],
      { encoding: 'utf8' },
    )
    expect(restoredRun.status, restoredRun.stderr).toBe(0)
    expect(restoredRun.stdout).toContain('"databaseVersion": 43')

    const migrated = openDatabase(restored)
    try {
      expect(
        migrated
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='tracking_continues'")
          .pluck()
          .get(),
      ).toBe('tracking_continues')
      expect(migrated.pragma('user_version', { simple: true })).toBe(43)
    } finally {
      migrated.close()
    }
  } finally {
    try { db.close() } catch {}
    rmSync(home, { recursive: true, force: true })
    rmSync(join(backupDir, '..'), { recursive: true, force: true })
    rmSync(join(restored, '..'), { recursive: true, force: true })
  }
})


test('恢复清单拒绝越界、缺失或损坏文件，且失败不留下阻塞数据库', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-backup-safe-home-'))
  const work = mkdtempSync(join(tmpdir(), 'aide-backup-safe-work-'))
  const snapshot = join(work, 'snapshot')
  const db = openDatabase(home)
  try {
    openAccount(home, db)
    const materials = openMaterials(db, home)
    materials.create({
      name: '合成资料',
      text: '仅用于恢复边界测试',
      source: '粘贴',
      purpose: '测试',
      allowModel: true,
    })
    const manifest = createBackup(db, home, snapshot)

    const escaped = structuredClone(manifest)
    escaped.files.push({
      path: '../escaped.txt',
      digest: createHash('sha256').update('escape').digest('hex'),
      size: 6,
    })
    writeFileSync(join(snapshot, 'manifest.json'), JSON.stringify(escaped))
    const escapedTarget = join(work, 'escaped-restore')
    expect(() => restoreBackup(snapshot, escapedTarget)).toThrow(
      /非法路径|越界/,
    )
    expect(existsSync(join(escapedTarget, 'aide.sqlite'))).toBe(false)

    writeFileSync(join(snapshot, 'manifest.json'), JSON.stringify(manifest))
    const materialFile = manifest.files.find((file) =>
      file.path.startsWith('materials/'),
    )!
    const corrupt = join(work, 'corrupt-snapshot')
    cpSync(snapshot, corrupt, { recursive: true })
    writeFileSync(join(corrupt, materialFile.path), 'corrupted')
    const corruptTarget = join(work, 'corrupt-restore')
    expect(() => restoreBackup(corrupt, corruptTarget)).toThrow(/校验失败/)
    expect(existsSync(join(corruptTarget, 'aide.sqlite'))).toBe(false)

    const missing = join(work, 'missing-snapshot')
    cpSync(snapshot, missing, { recursive: true })
    rmSync(join(missing, materialFile.path))
    const missingTarget = join(work, 'missing-restore')
    expect(() => restoreBackup(missing, missingTarget)).toThrow(/缺失/)
    expect(existsSync(join(missingTarget, 'aide.sqlite'))).toBe(false)

    const restored = restoreBackup(snapshot, join(work, 'ok-restore'))
    expect(restored.missingMaterials).toEqual([])
    expect(restored.missingReports).toEqual([])
    expect(restored.missingSources).toEqual([])

    const outside = join(work, 'outside')
    const symlinkTarget = join(work, 'symlink-target')
    mkdirSync(outside)
    mkdirSync(symlinkTarget)
    symlinkSync(outside, join(symlinkTarget, 'materials'))
    expect(() => restoreBackup(snapshot, symlinkTarget)).toThrow(/符号链接/)
    expect(existsSync(join(outside, 'aide.sqlite'))).toBe(false)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
    rmSync(work, { recursive: true, force: true })
  }
})
