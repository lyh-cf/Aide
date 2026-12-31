import { verifyOutboxInBackup } from '../outbox/index.js'
import { finalizeOneShotIfSettled, patrolStatements } from '../delegation/index.js'
import { recoverInterruptedDreams } from '../memory/index.js'
import type Database from 'better-sqlite3'
import { Attachment } from '@aide/contracts'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { openDatabase, V4_SCHEMA_VERSION } from '../../database.js'
import { interruptRunsInTx, recoverForegroundInTx } from '../session-log/index.js'
import { openNotifications } from '../notifications/index.js'
import { requeueClaimedInTx } from '../inbox/index.js'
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

import { verifyDeferred } from '../deferred/index.js'
const copyRoots = ['attachments', 'artifacts']

function attachments(db: Database.Database) {
  return Attachment.array().parse(db.prepare('SELECT id,name,type,bytes,digest,created,in_library AS inLibrary,title,note FROM attachments ORDER BY id').all())
}

function isSecretFileName(name: string) {
  const lower = name.toLowerCase()
  return lower === '.secret' || lower.endsWith('.secret') || lower.includes('.secret.')
}

function excluded(name: string) {
  const lower = name.toLowerCase()
  return (
    lower === 'browser-profile' ||
    lower === 'cache' ||
    lower === 'spillover' ||
    lower === 'tmp' ||
    lower === 'temp' ||
    lower === 'uploads' ||
    isSecretFileName(name) ||
    lower.endsWith('.part') ||
    lower.endsWith('.tmp') ||
    lower.endsWith('.sqlite-wal') ||
    lower.endsWith('.sqlite-shm') ||
    lower.endsWith('.sqlite-journal')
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
  'credentials.secret',
  'credentials.secret.*',
  '*.secret',
  '*.secret.*',
  '*.part',
  '*.tmp',
  'aide.sqlite-wal',
  'aide.sqlite-shm',
  'aide.sqlite-journal',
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

function existingDatabaseFile(home: string) {
  return ['aide.sqlite', 'aide.sqlite-wal', 'aide.sqlite-shm', 'aide.sqlite-journal']
    .find(name => pathInfo(join(home, name)) !== null)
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
      throw Error('恢复路径包含符号链接：' + relative(resolvedRoot, current))
  }
  if (pathInfo(destination)?.isSymbolicLink())
    throw Error('恢复路径包含符号链接：' + rel)
}

function containedPath(root: string, path: string, allowedRoots: readonly string[]) {
  if (
    typeof path !== 'string' ||
    !path ||
    path.includes('\0') ||
    path.includes('\\') ||
    path.split('/').some(segment => !segment || segment === '.' || segment === '..') ||
    isAbsolute(path)
  )
    throw Error('备份清单包含非法路径')
  const resolvedRoot = resolve(root)
  const destination = resolve(resolvedRoot, path)
  const rel = relative(resolvedRoot, destination)
  if (!rel || rel.startsWith('..') || isAbsolute(rel))
    throw Error('备份清单包含越界路径：' + path)
  if (/^deferred-blobs\/[a-f0-9]{64}\.bin$/.test(path)) return destination
  const segments = rel.split(sep)
  const first = segments[0]
  if (segments.length < 2 || !first || !allowedRoots.includes(first) || segments.some((seg) => excluded(seg)))
    throw Error('备份清单包含不允许恢复的路径：' + path)
  return destination
}

function syncMemoriesEmbeddingsIfNeeded(db: Database.Database) {
  // Only backfill non-forgotten memories when a real native local encoder is available (never write hash fallback vectors on Linux).
  const missing = db.prepare<[], {
    id: string; text: string; triggers: string; contentRevision: number; status: string
  }>("SELECT id,text,triggers,contentRevision,status FROM memories WHERE status!='forgotten' AND embedding IS NULL ORDER BY rowid").all()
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
  if (batch.length !== missing.length || batch.some((emb) => emb.kind === 'ngram_fallback')) return
  const update = db.prepare(`UPDATE memories SET embedding=?, embeddingModel=?
    WHERE id=? AND status=? AND contentRevision=? AND text=? AND triggers=? AND embedding IS NULL`)
  db.transaction(() => {
    for (let i = 0; i < missing.length; i++) {
      const emb = batch[i]!
      const row = missing[i]!
      update.run(serializeEmbedding(emb), emb.modelKey, row.id, row.status, row.contentRevision, row.text, row.triggers)
    }
  }).immediate()
}

export function createBackup(db: Database.Database, home: string, target: string) {
  const existing = existingDatabaseFile(target)
  if (existing) throw Error(`目标目录已有 ${existing}`)
  mkdirSync(target, { recursive: true, mode: 0o700 })
  const database = join(target, 'aide.sqlite')
  db.prepare('VACUUM INTO ?').run(database)
  const files: { path: string; digest: string; size: number }[] = []
  const snapshot = openDatabase(target, { verifyExisting: true })
  try {
    snapshot.transaction(() => {
      snapshot.exec('DELETE FROM media_uploads; DELETE FROM sessions; DELETE FROM sandbox_runs;')
      snapshot.exec("DELETE FROM channel_cursors WHERE channel='pairing:code' OR channel GLOB 'pairing:failures:*';")
      const now = Date.now()
      recoverForegroundInTx(snapshot, now)
      recoverInterruptedDreams(snapshot, now)
      // Let the timer transition close its own attempt and append the terminal event first.
      const exhausted = snapshot.prepare<[number], {
        id: string; topic: number; memory_disabled: number; origin_turn_id: string | null
      }>(`UPDATE timers SET status='failed',finished_at=?,last_error='备份时跟进执行中断'
        WHERE status='running' AND attempts>=3 RETURNING id,topic,memory_disabled,origin_turn_id`).all(now)
      const notifications = openNotifications(snapshot)
      for (const timer of exhausted) notifications.enqueue({
        timerId: timer.id, topic: timer.topic, kind: 'timer', title: timer.memory_disabled ? '无痕跟进' : '跟进执行失败',
        body: '跟进连续三次未完成，请检查模型连接或重新安排。', action: timer.origin_turn_id,
        dedupeKey: 'timer:' + timer.id + ':failed',
      }, now)
      snapshot.prepare(`UPDATE timers SET status='retry',retry_at=?,last_error='备份时跟进执行中断'
        WHERE status='running' AND attempts<3`).run(now)
      snapshot.prepare(`UPDATE event_inbox AS i SET state='cancelled',finished_at=? WHERE state='pending'
        AND source='delegation' AND NOT EXISTS (
          SELECT 1 FROM schedules s JOIN delegations d ON d.id=s.delegation WHERE s.delegation=i.external_id
            AND s.status='active' AND d.state='Active' AND s.nextRun=i.available_at
            AND s.revision=(i.payload_json->>'revision') AND s.schedule_version=(i.payload_json->>'scheduleVersion'))`).run(now)
      interruptRunsInTx(snapshot, now, true)
      requeueClaimedInTx(snapshot, null, true)
      const terminal = snapshot.prepare<[number], { id: string; delegation: string }>(
        `UPDATE task_runs SET state='failed',outcome='failed',finished=?,lastError='备份时执行多次中断，已停止自动重试'
         WHERE state='running' AND attempts>=3 RETURNING id,delegation`).all(now)
      const { recordHealth } = patrolStatements(snapshot)
      for (const { id, delegation } of terminal) {
        recordHealth({ at: now, delegation, runId: id, outcome: 'failed' })
        finalizeOneShotIfSettled(snapshot, delegation)
        const origin = snapshot.prepare<[string], { origin: string; memoryDisabled: number }>(
          `SELECT d.origin,COALESCE(t.memoryDisabled,0) AS memoryDisabled FROM delegations d
           LEFT JOIN turns t ON t.id=d.origin WHERE d.id=?`).get(delegation)!
        notifications.enqueue({
          delegation, topic: 1, memoryDisabled: Boolean(origin.memoryDisabled), kind: 'task',
          title: '委托执行失败', body: '备份时执行多次中断，已停止自动重试', action: origin.origin, dedupeKey: 'task:' + id,
        }, now)
      }
      snapshot.exec("UPDATE outbox SET state='retry',claim_token=NULL WHERE state='sending'")
      snapshot.prepare(`UPDATE task_runs SET state='retry',retryAt=COALESCE(retryAt,created),
        lastError=COALESCE(lastError,'备份快照恢复待重试') WHERE state='running' AND attempts<3`).run()
      snapshot.prepare("UPDATE browser_sites SET status='needs_login', cookieCount=0 WHERE status='logged_in'").run()
      files.push(...verifyJournal(snapshot,home))
    }).immediate()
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
        if (!linked || linked.bytes !== ver.size || linked.digest !== ver.digest)
          throw Error('产物关联附件原件不可用')
        continue
      }
      const path = join('artifacts', ver.id)
      const info = pathInfo(join(home, path))
      if (!info || !info.isFile() || info.isSymbolicLink() || info.size !== ver.size)
        throw Error('产物原件不可用')
      files.push({ path, digest: ver.digest, size: ver.size })
    }
    snapshot.pragma('wal_checkpoint(TRUNCATE)')
    snapshot.pragma('journal_mode = DELETE')
  } finally {
    snapshot.close()
  }
  for (const file of files) {
    const destination = join(target, file.path)
    mkdirSync(join(destination, '..'), { recursive: true, mode: 0o700 })
    copyFileSync(join(home, file.path), destination)
    if(file.path.startsWith('deferred-blobs/')) chmodSync(destination,0o600)
  }
  for (const file of files) {
    const destination = join(target, file.path)
    if (digest(destination) !== file.digest) throw Error('备份文件校验失败：' + file.path)
  }
  const manifest = {
    version: V4_SCHEMA_VERSION,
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

function matchesOriginal(home: string, root: string, id: string, size: number, expected: string) {
  try {
    if (!id || id.includes('/')) return false
    const path = containedPath(home, root + '/' + id, copyRoots)
    rejectNestedSymlinks(home, path)
    const info = pathInfo(path)
    return info?.isFile() && info.size === size && digest(path) === expected
  } catch {
    return false
  }
}

function verifyTimers(db: Database.Database) {
  if (db.prepare(`SELECT 1 FROM event_inbox i LEFT JOIN timers t ON t.id=i.external_id
      LEFT JOIN schedules s ON s.delegation=i.external_id
    WHERE i.source IN ('timer','delegation') AND (
      i.source_class!='timer' OR i.batch_id IS NOT NULL OR i.turn_id IS NOT NULL OR i.claimed_at IS NOT NULL
      OR i.state NOT IN ('pending','done','cancelled') OR (i.state='pending')!=(i.finished_at IS NULL)
      OR (i.source='timer' AND (
        (i.payload_json->>'timerId') IS NOT i.external_id OR (i.payload_json->>'topic') IS NOT i.topic
        OR (i.payload_json->>'fireAt') IS NOT i.available_at
        OR i.dedupe_key!='timer:'||i.external_id||':'||i.available_at
        OR (i.state!='cancelled' AND (t.id IS NULL OR t.topic!=i.topic OR t.fire_at!=i.available_at
          OR (i.state='pending')!=(t.status='pending') OR (i.state='done' AND t.attempts=0)))))
      OR (i.source='delegation' AND (
        i.topic!=1 OR (i.payload_json->>'delegation') IS NOT i.external_id
        OR (i.payload_json->>'nextRun') IS NOT i.available_at
        OR json_type(i.payload_json,'$.revision') IS NOT 'integer'
        OR json_type(i.payload_json,'$.scheduleVersion') IS NOT 'integer'
        OR json_valid(i.payload_json->>'plan') IS NOT 1
        OR i.dedupe_key IS NOT 'sched:'||i.external_id||':'||i.available_at||':'||
          (i.payload_json->>'revision')||':'||(i.payload_json->>'scheduleVersion')
        OR (i.state='pending' AND (s.delegation IS NULL OR s.status!='active' OR s.nextRun IS NOT i.available_at
          OR s.revision IS NOT (i.payload_json->>'revision')
          OR s.schedule_version IS NOT (i.payload_json->>'scheduleVersion')
          OR s.plan IS NOT (i.payload_json->>'plan')))))) LIMIT 1`).get())
    throw Error('跟进或委托与收件箱指针不一致')

  if (db.prepare(`SELECT 1 FROM timers t LEFT JOIN turns u ON t.result_turn_id=u.id
    LEFT JOIN turns o ON t.origin_turn_id=o.id WHERE
      t.status='running' OR t.attempts>3 OR (t.attempts=0)!=(t.fired_at IS NULL)
      OR (t.status IN ('done','cancelled','failed'))!=(t.finished_at IS NOT NULL)
      OR (t.status='pending' AND t.attempts!=0)
      OR (t.status='deferred' AND t.attempts NOT BETWEEN 1 AND 3)
      OR (t.status='retry' AND t.attempts NOT BETWEEN 1 AND 2)
      OR t.chain_depth NOT BETWEEN 0 AND 3
      OR (t.origin_kind='delegation' AND (t.origin_delegation_id IS NULL OR t.chain_depth<1))
      OR (t.origin_kind='timer' AND t.chain_depth<1)
      OR (t.status='failed' AND t.attempts!=3) OR (t.status='done' AND t.attempts=0)
      OR (t.status='done' AND t.mode='remind' AND t.result_turn_id IS NULL)
      OR (t.origin_turn_id IS NOT NULL AND (o.kind!='chat' OR o.topic!=t.topic OR o.memoryDisabled!=t.memory_disabled))
      OR (t.result_turn_id IS NOT NULL AND (t.status!='done' OR u.topic!=t.topic OR u.kind!='task'
          OR u.state!='done' OR u.memoryDisabled!=t.memory_disabled OR u.tainted<t.tainted))
      OR t.attempts!=(SELECT COUNT(*) FROM runs WHERE timer_id=t.id)
      OR (t.attempts>0 AND NOT EXISTS (SELECT 1 FROM event_inbox i
        WHERE i.dedupe_key='timer:'||t.id||':'||t.fire_at AND i.source='timer' AND i.state='done'))
    LIMIT 1`).get() ||
    db.prepare(`SELECT 1 FROM runs r LEFT JOIN timers t ON t.id=r.timer_id WHERE
      (r.trigger_kind='timer')!=(r.timer_id IS NOT NULL) OR (r.timer_id IS NOT NULL AND (
        r.topic!=t.topic OR r.generation IS NOT NULL OR r.delegation_id IS NOT NULL
        OR r.attempt NOT BETWEEN 1 AND t.attempts OR (r.attempt=1 AND r.started_at!=t.fired_at)
        OR r.turn_id IS NOT (CASE WHEN r.attempt=t.attempts THEN t.result_turn_id END)
        OR r.state!=CASE
          WHEN r.attempt<t.attempts OR t.status IN ('failed','retry') THEN 'failed'
          WHEN t.status='deferred' THEN 'deferred'
          -- Cancelling a future retry leaves the already closed attempt intact.
          WHEN t.status='cancelled' AND r.error='retry' AND t.attempts<3 THEN 'failed'
          WHEN t.status='cancelled' THEN 'cancelled'
          WHEN t.result_turn_id IS NULL THEN 'silent' ELSE 'delivered' END)) LIMIT 1`).get())
    throw Error('跟进状态、尝试或交付记录不完整')
}

function verifyJournal(db: Database.Database,home:string) {
  if (db.prepare("SELECT 1 FROM runs WHERE state='running'").get()) throw Error('快照存在未结算运行')
  if (db.prepare("SELECT 1 FROM dream_runs WHERE status='running'").get()) throw Error('快照存在未结算记忆整理')
  verifyTimers(db)
  verifyOutboxInBackup(db)
  if (db.prepare(`SELECT 1 FROM sandbox_completions c WHERE NOT EXISTS (
          SELECT 1 FROM event_inbox i WHERE i.dedupe_key='sandbox:'||c.turnId AND i.topic=c.topic
            AND i.source='sandbox' AND i.state='pending')
        UNION ALL SELECT 1 FROM event_inbox i WHERE i.source='sandbox' AND
          (i.source_class!='system' OR i.batch_id IS NOT NULL OR i.dedupe_key!='sandbox:'||i.external_id
            OR (i.payload_json->>'turnId') IS NOT i.external_id
            OR (i.state='done' AND i.turn_id IS NOT i.external_id)
            OR (i.state='pending' AND (i.turn_id IS NOT NULL OR NOT EXISTS (
              SELECT 1 FROM sandbox_completions c WHERE c.turnId=i.external_id AND c.topic=i.topic))))
        LIMIT 1`).get()) throw Error('沙盒结果与收件箱指针不一致')
  if (db.prepare(`SELECT 1 FROM event_inbox WHERE batch_id IS NOT NULL GROUP BY batch_id
    HAVING SUM(batch_owner)!=1 OR MIN(seq)!=MAX(CASE WHEN batch_owner THEN seq END)
      OR COUNT(DISTINCT state)>1 OR COUNT(DISTINCT topic)>1 OR COUNT(DISTINCT source)>1
      OR COUNT(DISTINCT source_class)>1 OR COUNT(DISTINCT sender_id)>1 OR COUNT(DISTINCT chat_id)>1
      OR COUNT(DISTINCT turn_generation)>1 OR COUNT(DISTINCT turn_id)>1
      OR COUNT(turn_id) NOT IN (0,COUNT(*))`).get() ||
      db.prepare(`SELECT 1 FROM event_inbox i LEFT JOIN turn_output o ON o.turn_id=i.turn_id
        LEFT JOIN turns t ON t.id=i.turn_id
        WHERE i.state='claimed' OR (i.batch_id IS NULL AND (i.batch_owner=1 OR (i.source IN ('feishu','telegram') AND i.turn_id IS NOT NULL)))
          OR (i.source IN ('feishu','telegram') AND i.source_class!='human')
          OR (i.batch_owner=0 AND (i.attempts!=0 OR i.retry_at!=0))
          OR i.topic!=t.topic OR (i.source IN ('feishu','telegram') AND i.turn_id IS NOT NULL AND
            (i.turn_generation>COALESCE(o.generation,0) OR (i.batch_owner=1 AND i.state IN ('pending','claimed')
              AND i.turn_generation!=COALESCE(o.generation,0))))`).get())
    throw Error('收件箱批次所有者、绑定或代次不完整')
  if (db.prepare(`SELECT 1 FROM session_events e LEFT JOIN runs r ON r.id=e.run_id
      LEFT JOIN turns t ON t.id=e.turn_id WHERE e.topic!=r.topic
        OR (e.turn_id IS NOT NULL AND (t.id IS NULL OR t.topic!=e.topic OR
          (e.run_id IS NOT NULL AND e.turn_id IS NOT r.turn_id)))
        OR e.generation!=COALESCE(r.generation,0) AND e.run_id IS NOT NULL`).get() ||
      db.prepare(`SELECT 1 FROM runs r LEFT JOIN turns t ON t.id=r.turn_id
        LEFT JOIN turn_output o ON o.turn_id=r.turn_id LEFT JOIN task_runs a ON a.id=r.task_run_id
        WHERE t.topic!=r.topic OR r.generation>COALESCE(o.generation,0)
          OR (r.task_run_id IS NOT NULL AND (a.delegation IS NOT r.delegation_id OR r.attempt IS NULL
            OR r.attempt NOT BETWEEN 1 AND a.attempts OR (r.state='delivered' AND a.turn IS NOT r.turn_id)))
          OR (r.trigger_kind IN ('web','feishu','telegram','sandbox') AND (r.generation IS NULL OR r.turn_id IS NULL))
          OR (r.state!='deferred' AND r.finished_at IS NULL)
          OR NOT EXISTS (SELECT 1 FROM session_events e WHERE e.run_id=r.id AND
            e.kind=CASE r.state WHEN 'delivered' THEN 'assistant_final' WHEN 'silent' THEN 'system_notice'
              WHEN 'deferred' THEN 'deferred_wait' ELSE 'run_error' END)`).get())
    throw Error('会话运行或日志引用不完整')
  if (
    db.prepare(`SELECT 1 FROM memory_evidence e LEFT JOIN memories m ON m.id=e.memory_id WHERE m.id IS NULL LIMIT 1`).get() ||
    db.prepare(`SELECT 1 FROM compaction_epochs e LEFT JOIN chat_topics c ON c.id=e.topic
      WHERE c.id IS NULL OR NOT json_valid(e.state_json) OR NOT json_valid(e.member_ids_json)
        OR json_type(e.member_ids_json)!='array' OR json_array_length(e.member_ids_json)!=e.member_count
        OR (e.invalidated_at IS NULL AND EXISTS (
          SELECT 1 FROM turns t WHERE t.compaction_epoch_id=e.id AND (t.topic!=e.topic OR t.compacted!=1)
        ))
      LIMIT 1`).get() ||
    db.prepare(`SELECT 1 FROM turns t LEFT JOIN compaction_epochs e ON e.id=t.compaction_epoch_id
      WHERE t.compaction_epoch_id IS NOT NULL AND (e.id IS NULL OR e.topic!=t.topic OR e.invalidated_at IS NOT NULL)
      LIMIT 1`).get() ||
    db.prepare(`SELECT 1 FROM tool_result_refs r LEFT JOIN turns t ON t.id=r.turn_id
      WHERE r.spillover_id='' OR (r.turn_id IS NOT NULL AND (t.id IS NULL OR t.topic!=r.topic))
      LIMIT 1`).get()
  )
    throw Error('记忆证据、检查点代次或工具结果索引引用不完整')
  return verifyDeferred(db,home)
}

export function verifyHome(home: string) {
  if (!pathInfo(join(home, 'aide.sqlite'))?.isFile()) throw Error('数据库快照缺失或不是普通文件')
  const db = openDatabase(home, { verifyExisting: true })
  try {
    if (db.pragma('quick_check', { simple: true }) !== 'ok') throw Error('SQLite 快速检查失败')
    db.prepare("INSERT INTO turns_fts(turns_fts) VALUES('integrity-check')").run()
    db.prepare("INSERT INTO memories_fts(memories_fts) VALUES('integrity-check')").run()
    verifyJournal(db,home)
    const originals = attachments(db)
    const missingAttachments = originals.filter(file =>
      !matchesOriginal(home, 'attachments', file.id, file.bytes, file.digest))
    const verified = new Map(originals.map(file => [file.id, file]))
    for (const file of missingAttachments) verified.delete(file.id)
    const missingArtifacts = db.prepare<[], {
      id: string; attachmentId: string | null; digest: string; size: number
    }>('SELECT id, attachmentId, digest, size FROM artifact_versions ORDER BY artifactId, version').all()
      .filter(row => {
        if (row.attachmentId === null) return !matchesOriginal(home, 'artifacts', row.id, row.size, row.digest)
        const linked = verified.get(row.attachmentId)
        return !linked || linked.bytes !== row.size || linked.digest !== row.digest
      })
    const count = (sql: string) => Number(db.prepare(sql).pluck().get())
    return {
      libraryItems: count('SELECT COUNT(*) FROM attachments WHERE in_library=1'),
      missingAttachments: missingAttachments.map((item) => item.id),
      missingArtifacts: missingArtifacts.map((item) => item.id),
      pendingRuns: count(
        "SELECT COUNT(*) FROM task_runs WHERE state IN ('queued','running','paused','deferred','retry')",
      ),
      memorySuppressions: count('SELECT COUNT(*) FROM memory_suppressions'),
      outbox: count('SELECT COUNT(*) FROM outbox'),
      pendingOutbox: count("SELECT COUNT(*) FROM outbox WHERE state IN ('pending','retry')"),
      inboxNotifications: count('SELECT COUNT(*) FROM inbox_notifications'),
      topics: count('SELECT COUNT(*) FROM chat_topics'),
      turns: count('SELECT COUNT(*) FROM turns'),
      compactedTurns: count('SELECT COUNT(*) FROM turns WHERE compacted = 1'),
      memories: count("SELECT COUNT(*) FROM memories WHERE status = 'active'"),
      embeddedMemories: count('SELECT COUNT(*) FROM memories WHERE embedding IS NOT NULL'),
      artifacts: count('SELECT COUNT(*) FROM artifacts'),
      delegations: count('SELECT COUNT(*) FROM delegations'),
      schedules: count('SELECT COUNT(*) FROM schedules'),
      timers: count('SELECT COUNT(*) FROM timers'),
      pendingTimers: count("SELECT COUNT(*) FROM timers WHERE status IN ('pending','running','deferred','retry')"),
      eventInbox: count('SELECT COUNT(*) FROM event_inbox'),
      runs: count('SELECT COUNT(*) FROM runs'),
      sessionEvents: count('SELECT COUNT(*) FROM session_events'),
      queuedChannelInbox: count(`SELECT COUNT(*) FROM event_inbox WHERE state='pending'
        AND source IN ('feishu','telegram') AND source_class='human'`),
    }
  } finally {
    db.close()
  }
}

function stageBackup(source: string, stage: string) {
  if (pathInfo(source)?.isSymbolicLink()) throw Error('备份目录包含符号链接')
  const manifestPath = join(source, 'manifest.json')
  if (!pathInfo(manifestPath)?.isFile()) throw Error('备份清单缺失或不是普通文件')
  let manifest: { version: number; database: { path: string; digest: string }; files: BackupFile[] }
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    throw Error('无法读取备份清单或清单格式无效')
  }
  const validDigest = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
  if (manifest?.version !== V4_SCHEMA_VERSION || manifest.database?.path !== 'aide.sqlite' ||
      !validDigest(manifest.database.digest) || !Array.isArray(manifest.files))
    throw Error('备份清单无效')

  const database = join(source, 'aide.sqlite')
  if (!pathInfo(database)?.isFile()) throw Error('数据库快照缺失或不是普通文件')
  const stagedDb = join(stage, 'aide.sqlite')
  copyFileSync(database, stagedDb, constants.COPYFILE_EXCL)
  if (!lstatSync(stagedDb).size || digest(stagedDb) !== manifest.database.digest)
    throw Error('数据库快照校验失败')

  const seen = new Set<string>()
  for (const file of manifest.files) {
    if (!file || !validDigest(file.digest) || !Number.isSafeInteger(file.size) || file.size < 0)
      throw Error('备份清单无效')
    const from = containedPath(source, file.path, copyRoots)
    if (seen.has(file.path)) throw Error('备份清单包含重复路径：' + file.path)
    seen.add(file.path)
    rejectNestedSymlinks(source, from)
    if (!pathInfo(from)?.isFile()) throw Error('备份文件缺失：' + file.path)
    const to = join(stage, file.path)
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 })
    copyFileSync(from, to, constants.COPYFILE_EXCL)
    if(file.path.startsWith('deferred-blobs/')) chmodSync(to,0o600)
    if (lstatSync(to).size !== file.size || digest(to) !== file.digest)
      throw Error('备份文件校验失败：' + file.path)
  }
  return manifest.files
}

function ensureNoDatabase(home: string) {
  if (pathInfo(home)?.isSymbolicLink()) throw Error('恢复目标包含符号链接')
  const existing = existingDatabaseFile(home)
  if (existing) throw Error(`目标环境已有数据库，拒绝覆盖（${existing}）`)
}

// A hard link publishes a complete file without replacing a concurrent writer's file.
// Only undo entries we actually created, never a pre-existing directory or its contents.
function publishIntoDirectory(stage: string, home: string, files: BackupFile[]) {
  const identity = (path: string) => lstatSync(path, { bigint: true })
  const added: { path: string; original: ReturnType<typeof identity> }[] = []
  try {
    for (const file of files) {
      const to = join(home, file.path)
      rejectNestedSymlinks(home, to)
      const existing = pathInfo(to)
      if (existing) {
        // A file still linked to another stage could disappear if that restore rolls back.
        if (existing.isFile() && existing.nlink === 1 && existing.size === file.size && digest(to) === file.digest) continue
        throw Error('目标已有文件冲突，拒绝覆盖：' + file.path)
      }
      let parent = home
      for (const part of file.path.split('/').slice(0, -1)) {
        parent = join(parent, part)
        if (!pathInfo(parent)) {
          mkdirSync(parent, { mode: 0o700 })
          added.push({ path: parent, original: identity(parent) })
        }
      }
      const staged = join(stage, file.path)
      const original = identity(staged)
      linkSync(staged, to)
      added.push({ path: to, original })
    }
    ensureNoDatabase(home)
    linkSync(join(stage, 'aide.sqlite'), join(home, 'aide.sqlite'))
  } catch (error) {
    for (const { path, original } of added.reverse()) {
      try {
        rejectNestedSymlinks(home, path)
        const current = identity(path)
        if (current.dev !== original.dev || current.ino !== original.ino) continue
        if (original.isDirectory()) rmdirSync(path)
        else unlinkSync(path)
      } catch (cleanupError) {
        // Another writer can remove an entry or populate a directory during publication.
        const code = (cleanupError as NodeJS.ErrnoException).code
        if (code !== 'ENOENT' && code !== 'ENOTEMPTY') console.warn('无法回滚恢复路径：' + path)
      }
    }
    throw error
  }
}

export function restoreBackup(source: string, targetHome: string) {
  const home = resolve(targetHome)
  let stage: string | undefined
  let phase = '准备恢复目录'
  try {
    ensureNoDatabase(home)
    const stageParent = pathInfo(home) ? home : dirname(home)
    if (stageParent !== home) mkdirSync(stageParent, { recursive: true, mode: 0o700 })
    stage = mkdtempSync(join(stageParent, '.aide-restore-stage-'))
    phase = '复制和校验备份'
    const files = stageBackup(resolve(source), stage)
    phase = '校验数据库与原件'
    const summary = verifyHome(stage)
    if (summary.missingAttachments.length || summary.missingArtifacts.length)
      throw Error(`原件缺失或损坏（附件 ${summary.missingAttachments.length} 件，产物 ${summary.missingArtifacts.length} 件）`)
    if (pathInfo(join(stage, 'aide.sqlite-wal'))?.size) throw Error('数据库更改尚未写回主文件')
    phase = '发布恢复结果'
    ensureNoDatabase(home)
    if (pathInfo(home)) publishIntoDirectory(stage, home, files)
    else {
      renameSync(stage, home)
      stage = undefined
    }
    // Discard any pre-existing rebuildable retrieval cache in the target directory without aborting a committed publish.
    const retrievalCache = join(home, 'cache', 'retrieval')
    if (pathInfo(retrievalCache)) {
      try {
        rmSync(retrievalCache, { recursive: true, force: true })
      } catch {
        console.warn('恢复后未能清理旧检索缓存目录：' + retrievalCache)
      }
    }
    return summary
  } catch (error) {
    throw Error(`${phase}失败：${error instanceof Error ? error.message : '未知错误'}`, { cause: error })
  } finally {
    if (stage) {
      try {
        rmSync(stage, { recursive: true, force: true })
      } catch {
        // Publication is already committed, or its original error is propagating.
        console.warn('恢复暂存目录未能清理：' + stage)
      }
    }
  }
}
