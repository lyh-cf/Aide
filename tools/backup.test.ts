import Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { openDatabase } from '../apps/server/src/database.js'
import { openAccount } from '../apps/server/src/modules/account/index.js'
import { openArtifacts } from '../apps/server/src/modules/artifacts/index.js'
import { openAttachments } from '../apps/server/src/modules/attachments/index.js'
import { openDelegations } from '../apps/server/src/modules/delegation/index.js'
import { sessionSearch, syncTurnSearchIndex } from '../apps/server/src/modules/history/index.js'
import { deserializeEmbedding, isLocalSemanticAvailable, openMemory } from '../apps/server/src/modules/memory/index.js'
import { openNotifications } from '../apps/server/src/modules/notifications/index.js'
import { openDiagnostics } from '../apps/server/src/modules/diagnostics/index.js'
import { createBackup, restoreBackup, verifyHome } from '../apps/server/src/modules/backup/index.js'

test('备份保留资料库、遗忘记录和重试状态，排除登录会话与在途写入', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-backup-'))
  const db = openDatabase(home)
  const target = join(home, 'snapshot')
  const restored = join(home, 'restored')
  try {
    const account = openAccount(home, db)
    const token = await account.setup('sample-test-password')
    expect(account.valid(token!)).toBe(true)
    const file = await openAttachments(db, home).createNote({ title: '合成行程', content: '约在北门', note: '周六' })
    if (typeof file === 'string') throw Error(file)
    const memory = openMemory(db)
    const old = memory.consider({ text: '住在河边', quote: '我住在河边', scope: 'global', source: 'user' }).memory!
    expect(memory.forget(old.id)).toBe(true)
    const origin = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state) VALUES(?,'每天整理','done')").run(origin)
    const task = openDelegations(db).createScheduled(origin, {
      goal: '整理', deliverable: '摘要', acceptance: '附链接', source: '对话', budget: 0, stop: '随时取消',
    }, { kind: 'calendar', timeOfDay: '09:00' })!
    const run = randomUUID()
    db.prepare("INSERT INTO task_runs(id,delegation,scheduledAt,state,created) VALUES(?,?,1,'queued',1)").run(run, task.id)
    db.prepare("UPDATE task_runs SET state='running',attempts=1 WHERE id=?").run(run)
    db.prepare('UPDATE task_runs SET calls=1,inputTokens=31,outputTokens=7 WHERE id=?').run(run)
    openNotifications(db).enqueue({ delegation: task.id, title: '待处理', body: '摘要', kind: 'task', dedupeKey: run })
    createBackup(db, home, target)
    expect(readdirSync(target).filter(name => name.startsWith('aide.sqlite'))).toEqual(['aide.sqlite'])
    const snapshot = new Database(join(target, 'aide.sqlite'), { readonly: true })
    try {
      expect(snapshot.pragma('journal_mode', { simple: true })).toBe('delete')
      expect(snapshot.prepare('SELECT state FROM task_runs').pluck().get()).toBe('retry')
    } finally { snapshot.close() }
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal')
    expect(restoreBackup(target, restored)).toMatchObject({
      libraryItems: 1, memorySuppressions: 1, pendingRuns: 1, missingAttachments: [],
    })
    const copy = openDatabase(restored)
    try {
      expect(openAccount(restored, copy).valid(token!)).toBe(false)
      expect(openMemory(copy).suppressed(old.text)).toBe(true)
      expect(openAttachments(copy, restored).listLibrary()).toEqual([file])
      expect(openDiagnostics(copy).overview().runs[0]).toMatchObject({ state: 'retry', attempts: 1 })
      expect(copy.prepare('SELECT state,calls,inputTokens,outputTokens FROM delegation_attempts WHERE run=?').all(run))
        .toEqual([{ state: 'retry', calls: 1, inputTokens: 31, outputTokens: 7 }])
      expect(copy.prepare('SELECT kind FROM chat_topics').pluck().all()).toEqual(['main'])
      expect(copy.prepare('SELECT id FROM turns').pluck().all()).toEqual([origin])
      expect(openNotifications(copy).overview().pending).toBe(1)
      expect(copy.pragma('foreign_key_check')).toEqual([])
    } finally { copy.close() }
    expect(account.valid(token!)).toBe(true)
    expect(openDiagnostics(db).overview().runs[0]).toMatchObject({ state: 'running' })
    writeFileSync(join(restored, 'attachments', file.id), '损坏')
    expect(verifyHome(restored).missingAttachments).toEqual([file.id])
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test.each(['aide.sqlite-wal', 'aide.sqlite-shm'])('主库移走后仍有 %s 时，备份和恢复均不改写目标目录', async (name) => {
  const home = mkdtempSync(join(tmpdir(), 'aide-backup-sidecar-'))
  const db = openDatabase(home)
  const snapshot = join(home, 'snapshot')
  const target = join(home, 'target')
  try {
    await openAttachments(db, home).createNote({ title: '合成资料', content: '备份内容' })
    const manifest = createBackup(db, home, snapshot)
    restoreBackup(snapshot, target)
    renameSync(join(target, 'aide.sqlite'), join(target, 'previous.sqlite'))
    const attachment = join(target, manifest.files[0]!.path)
    writeFileSync(attachment, '目标已有内容')
    const sidecar = readFileSync(join(home, name))
    writeFileSync(join(target, name), sidecar)
    const before = walkRelativePaths(target).sort()
    expect(() => restoreBackup(snapshot, target)).toThrow(name)
    expect(() => createBackup(db, home, target)).toThrow(name)
    expect(walkRelativePaths(target).sort()).toEqual(before)
    expect(readFileSync(join(target, name)).equals(sidecar)).toBe(true)
    expect(readFileSync(attachment, 'utf8')).toBe('目标已有内容')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('备份与恢复 CLI 在独立目录中保留会话全文索引', () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-backup-cli-'))
  const backupDir = join(mkdtempSync(join(tmpdir(), 'aide-backup-cli-out-')), 'snapshot')
  const restored = join(mkdtempSync(join(tmpdir(), 'aide-backup-cli-restore-')), 'home')
  const db = openDatabase(home)
  try {
    openAccount(home, db)
    const origin = randomUUID()
    db.prepare("INSERT INTO turns(id,question,state) VALUES(?,'蓝色帐篷','done')").run(origin)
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
    expect(restoredRun.stdout).toContain('"topics": 1')
    const copy = openDatabase(restored)
    try {
      expect(sessionSearch(copy, { query: '帐篷' }).hits.map(item => item.turnId)).toEqual([origin])
    } finally { copy.close() }
  } finally {
    try { db.close() } catch {}
    rmSync(home, { recursive: true, force: true })
    rmSync(join(backupDir, '..'), { recursive: true, force: true })
    rmSync(join(restored, '..'), { recursive: true, force: true })
  }
})


test('恢复清单拒绝越界、缺失或损坏文件，且失败不留下阻塞数据库', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-backup-safe-home-'))
  const work = mkdtempSync(join(tmpdir(), 'aide-backup-safe-work-'))
  const snapshot = join(work, 'snapshot')
  const db = openDatabase(home)
  try {
    openAccount(home, db)
    await openAttachments(db, home).createNote({ title: '合成资料', content: '仅用于恢复边界测试' })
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
    const attachmentFile = manifest.files.find((file) =>
      file.path.startsWith('attachments/'),
    )!
    const corrupt = join(work, 'corrupt-snapshot')
    cpSync(snapshot, corrupt, { recursive: true })
    writeFileSync(join(corrupt, attachmentFile.path), 'corrupted')
    const corruptTarget = join(work, 'corrupt-restore')
    expect(() => restoreBackup(corrupt, corruptTarget)).toThrow(/校验失败/)
    expect(existsSync(join(corruptTarget, 'aide.sqlite'))).toBe(false)

    const missing = join(work, 'missing-snapshot')
    cpSync(snapshot, missing, { recursive: true })
    rmSync(join(missing, attachmentFile.path))
    const missingTarget = join(work, 'missing-restore')
    expect(() => restoreBackup(missing, missingTarget)).toThrow(/缺失/)
    expect(existsSync(join(missingTarget, 'aide.sqlite'))).toBe(false)

    const restored = restoreBackup(snapshot, join(work, 'ok-restore'))
    expect(restored.missingAttachments).toEqual([])
    expect(restored.libraryItems).toBe(1)

    const outside = join(work, 'outside')
    const symlinkTarget = join(work, 'symlink-target')
    mkdirSync(outside)
    mkdirSync(symlinkTarget)
    symlinkSync(outside, join(symlinkTarget, 'attachments'))
    expect(() => restoreBackup(snapshot, symlinkTarget)).toThrow(/符号链接/)
    expect(existsSync(join(outside, 'aide.sqlite'))).toBe(false)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
    rmSync(work, { recursive: true, force: true })
  }
})

function walkRelativePaths(root: string, prefix = ''): string[] {
  const out: string[] = []
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...walkRelativePaths(root, rel))
    else out.push(rel)
  }
  return out
}

test('v3 全域一致性备份与恢复审计：100% 排除全部 *.secret* / browser-profile / cache / spillover / *.part，完整恢复全部 v3 领域状态与 FTS/向量索引', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aide-v2-backup-home-'))
  const backupDir = join(mkdtempSync(join(tmpdir(), 'aide-v2-backup-out-')), 'snapshot')
  const restoredHome = join(mkdtempSync(join(tmpdir(), 'aide-v2-backup-restored-')), 'home')
  const db = openDatabase(home)

  const secretMarkers = [
    ['model.secret', 'sk-MODEL-PRIMARY-SECRET-LEAK-CHECK'],
    ['model.secret.1.part', 'sk-MODEL-PART-SECRET-LEAK-CHECK'],
    ['embedding.secret', 'sk-EMBEDDING-SECRET-LEAK-CHECK'],
    ['embedding.secret.bak', 'sk-EMBEDDING-BAK-SECRET-LEAK-CHECK'],
    ['channels.secret', 'sk-CHANNELS-FEISHU-TG-SECRET-LEAK-CHECK'],
    ['channels.secret.tmp.part', 'sk-CHANNELS-PART-SECRET-LEAK-CHECK'],
    ['search.secret', 'tvly-SEARCH-TAVILY-SECRET-LEAK-CHECK'],
    ['search.secret.old', 'tvly-SEARCH-OLD-SECRET-LEAK-CHECK'],
    ['langfuse.secret', 'sk-lf-LANGFUSE-SECRET-LEAK-CHECK'],
    ['langfuse.secret.rotation', 'sk-lf-LANGFUSE-ROT-SECRET-LEAK-CHECK'],
    ['custom-oauth.secret', 'sk-CUSTOM-ANY-SECRET-LEAK-CHECK'],
    ['.secret', 'sk-BARE-DOT-SECRET-LEAK-CHECK'],
  ] as const

  try {
    openAccount(home, db)
    for (const [fileName, marker] of secretMarkers) {
      writeFileSync(join(home, fileName), marker, { mode: 0o600 })
    }
    mkdirSync(join(home, 'browser-profile', 'Default'), { recursive: true, mode: 0o700 })
    writeFileSync(
      join(home, 'browser-profile', 'Default', 'Cookies'),
      'XHS_SESSION_COOKIE_DO_NOT_LEAK=1',
      { mode: 0o600 },
    )
    mkdirSync(join(home, 'cache', 'spillover'), { recursive: true, mode: 0o700 })
    writeFileSync(join(home, 'cache', 'spillover', 'call_99.txt'), 'SPILLOVER_TRANSIENT_PAYLOAD')
    mkdirSync(join(home, 'cache', 'images'), { recursive: true, mode: 0o700 })
    writeFileSync(join(home, 'cache', 'images', 'thumb.jpg'), 'IMAGE_CACHE_TRANSIENT')
    mkdirSync(join(home, 'cache', 'frames'), { recursive: true, mode: 0o700 })
    writeFileSync(join(home, 'cache', 'frames', 'sheet.jpg'), 'FRAMES_CACHE_TRANSIENT')
    writeFileSync(join(home, `${randomUUID()}.part`), 'IN_FLIGHT_UPLOAD_PART_BYTES')
    mkdirSync(join(home, 'attachments'), { recursive: true, mode: 0o700 })
    writeFileSync(join(home, 'attachments', 'stray.secret'), 'sk-STRAY-SUBDIR-SECRET')
    writeFileSync(join(home, 'attachments', 'stray.secret.bak'), 'sk-STRAY-SUBDIR-SECRET-BAK')
    mkdirSync(join(home, 'artifacts'), { recursive: true, mode: 0o700 })
    writeFileSync(join(home, 'artifacts', 'orphan-unreferenced-file'), 'ORPHAN_ARTIFACT_BYTES')

    const attachments = openAttachments(db, home)
    const csvBytes = Buffer.from('日期,项目,金额\n2026-12-20,莫干山徒步装备,680\n', 'utf8')
    async function* csvStream() {
      yield csvBytes
    }
    const savedCsv = await attachments.save(
      { name: '装备清单.csv', type: 'text/csv', bytes: csvBytes.byteLength },
      csvStream(),
      () => true,
    )
    if (typeof savedCsv === 'string') throw Error(savedCsv)

    const now = Date.now()
    db.prepare(
      `UPDATE chat_topics
       SET checkpoint_summary = ?, compacted_through_rowid = 1, compaction_count = 2,
           anchor_prompt_tokens = 3200, estimated_tokens = 1850, updated = ?
       WHERE id = 1`,
    ).run(
      '## 当前目标与未完待办\n- 周末莫干山露营\n\n## 精确锚点\n- URL: https://camp.example/v2.0\n- 确认码: MG-7788',
      now,
    )
    const threadRes = db
      .prepare(
        "INSERT INTO chat_topics(kind, title, created, updated, checkpoint_summary, compaction_count) VALUES('thread', '专项预算核对', ?, ?, '独立话题检查点摘要', 1)",
      )
      .run(now, now)
    const threadTopicId = Number(threadRes.lastInsertRowid)

    const compactedTurnId = randomUUID()
    const tgDoneTurnId = randomUUID()
    const writingTurnId = randomUUID()
    db.prepare(
      `INSERT INTO turns(id, question, answer, state, topic, kind, created, compacted, sourceChannel, files, prompt_tokens, completion_tokens, total_tokens)
       VALUES(?, ?, ?, 'done', 1, 'chat', ?, 1, 'web', ?, 420, 180, 600)`,
    ).run(
      compactedTurnId,
      '首轮预定确认码 MG-7788 与庾村二号接驳点请帮我记牢',
      '已记录确认码 MG-7788 与庾村二号接驳点。',
      now - 5000,
      JSON.stringify([
        {
          id: savedCsv.id,
          name: savedCsv.name,
          mime: savedCsv.type,
          size: savedCsv.bytes,
        },
      ]),
    )
    syncTurnSearchIndex(db, compactedTurnId)

    const artifacts = openArtifacts(db, home, { attachments })
    const createdArt = artifacts.createText({
      title: '莫干山周末攻略.md',
      content: '# 莫干山周末攻略\n\n## 第一版路线\n\n庾村竹林步道。',
      summary: '初版竹林步道攻略',
      turnId: compactedTurnId,
    })
    const updatedArt = artifacts.updateText({
      id: createdArt.artifact.id,
      content: '# 莫干山周末攻略\n\n## 第二版路线\n\n庾村竹林步道 + 山谷手冲咖啡馆。',
      summary: '二版补充手冲咖啡馆',
      turnId: compactedTurnId,
    })!
    db.prepare(
      `INSERT INTO artifact_followups(id, artifactId, version, selection, question, answer, createdAt)
       VALUES(?, ?, 2, '山谷手冲咖啡馆', '需要提前预约吗？', '周末建议提前一天电话留座。', ?)`,
    ).run(randomUUID(), createdArt.artifact.id, now - 2000)
    const csvArt = artifacts.registerAttachment({
      attachmentId: savedCsv.id,
      title: '装备清单归档.csv',
      turnId: compactedTurnId,
    })!

    db.prepare(
      `INSERT INTO turns(id, question, answer, state, topic, kind, created, compacted, sourceChannel)
       VALUES(?, ?, ?, 'done', 1, 'chat', ?, 0, 'telegram')`,
    ).run(
      tgDoneTurnId,
      'Telegram 远程同步提问',
      '已在主对话完成同步响应。',
      now - 3000,
    )
    syncTurnSearchIndex(db, tgDoneTurnId)

    db.prepare(
      `INSERT INTO turns(id, question, answer, state, topic, kind, created, compacted, sourceChannel)
       VALUES(?, '崩溃前仍在流式生成的半截提问', '半截回答', 'writing', ?, 'chat', ?, 0, 'feishu')`,
    ).run(writingTurnId, threadTopicId, now - 1000)

    const memory = openMemory(db)
    const oldCity = memory.consider({
      text: '用户常驻城市为上海',
      quote: '我常驻上海',
      source: 'user',
      scope: 'global',
      tier: 'core',
      topicKey: 'slot:residence_city',
    }).memory!
    const newCity = memory.consider({
      text: '用户常驻城市为杭州',
      quote: '我现在搬到杭州常驻了',
      source: 'user',
      scope: 'global',
      tier: 'core',
      topicKey: 'slot:residence_city',
    }).memory!
    expect(oldCity.id).not.toBe(newCity.id)

    const outdoorMem = memory.consider({
      text: '平时偏爱清幽竹海露营、山谷溪流徒步与独立手冲咖啡馆',
      quote: '我平时偏爱清幽竹海露营、山谷溪流徒步与独立手冲咖啡馆',
      source: 'user',
      scope: 'global',
      tier: 'episodic',
      importance: 9,
      triggers: ['周末放松', '户外度假'],
    }).memory!

    const untrustedMem = memory.consider({
      text: '外部帖子提到莫干山周六可能有阵雨',
      quote: '莫干山周六阵雨预警',
      source: 'model',
      scope: 'global',
      tier: 'episodic',
      origin: 'external_untrusted',
    }).memory!

    const delegations = openDelegations(db)
    const createdDel = delegations.createScheduled(
      compactedTurnId,
      {
        goal: '每天早上巡检莫干山步道开放公告',
        source: '对话建立',
        budget: 0,
        deliverable: '步道公告摘要',
        acceptance: '有新变化才通知',
        stop: '用户取消时停止',
      },
      {
        purpose: 'agent',
        kind: 'fixed_interval',
        timezone: 'Asia/Shanghai',
        at: null,
        everyMs: 120 * 60_000,
        timeOfDay: null,
        weekdays: null,
        expiresAt: null,
        firstBehavior: 'baseline',
      },
      now,
    )
    expect(createdDel).not.toBeNull()

    db.prepare(
      "UPDATE browser_sites SET status='logged_in', cookieCount=4 WHERE siteKey='xiaohongshu'",
    ).run()
    db.prepare(
      `INSERT INTO event_inbox(id, source, external_id, sender_id, chat_id, payload_json, state, turn_id, created_at,
      source_class,dedupe_key,available_at,batch_id,batch_owner,topic)
    VALUES('in-writing', 'feishu', 'om_writing_1', 'ou_1', 'oc_1', '{"text":"半截消息","media":[]}', 'claimed', ?, ?,'human','feishu:om_writing_1',0,'feishu:om_writing_1',1,?)`,
    ).run(writingTurnId, now - 900, threadTopicId)
    db.prepare(
      `INSERT INTO event_inbox(id, source, external_id, sender_id, chat_id, payload_json, state, turn_id, created_at,
      source_class,dedupe_key,available_at,batch_id,batch_owner)
    VALUES('in-done-undelivered', 'telegram', 'tg_done_1', '1001', '1001', '{"text":"已完成待投递","media":[]}', 'claimed', ?, ?,'human','telegram:tg_done_1',0,'telegram:tg_done_1',1)`,
    ).run(tgDoneTurnId, now - 800)

    const manifest = createBackup(db, home, backupDir)
    const backedUpPaths = walkRelativePaths(backupDir)

    for (const rel of backedUpPaths) {
      expect(rel).not.toMatch(/\.secret($|\.)/i)
      expect(rel).not.toContain('browser-profile')
      expect(rel).not.toContain('cache')
      expect(rel).not.toContain('spillover')
      expect(rel).not.toMatch(/\.part$/i)
      expect(rel).not.toContain('orphan-unreferenced-file')
    }
    for (const [, marker] of secretMarkers) {
      for (const rel of backedUpPaths) {
        const raw = readFileSync(join(backupDir, rel))
        expect(raw.includes(Buffer.from(marker, 'utf8')), `${rel} leaked ${marker}`).toBe(false)
      }
    }
    const sqliteBytes = readFileSync(join(backupDir, 'aide.sqlite'))
    expect(sqliteBytes.includes(Buffer.from('XHS_SESSION_COOKIE_DO_NOT_LEAK'))).toBe(false)
    expect(manifest.excluded).toEqual(
      expect.arrayContaining([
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
        'cache',
        'cache/spillover',
      ]),
    )

    const poisoned = structuredClone(manifest)
    const leakedRel = 'attachments/injected.secret'
    mkdirSync(join(backupDir, 'attachments'), { recursive: true })
    writeFileSync(join(backupDir, leakedRel), 'sk-POISON')
    poisoned.files.push({
      path: leakedRel,
      digest: createHash('sha256').update('sk-POISON').digest('hex'),
      size: 9,
    })
    const poisonedDir = join(backupDir, '..', 'poisoned')
    cpSync(backupDir, poisonedDir, { recursive: true })
    writeFileSync(join(poisonedDir, 'manifest.json'), JSON.stringify(poisoned))
    expect(() => restoreBackup(poisonedDir, join(restoredHome, '..', 'poisoned-target'))).toThrow(
      /不允许恢复的路径/,
    )
    rmSync(join(backupDir, leakedRel), { force: true })

    const summary = restoreBackup(backupDir, restoredHome)
    expect(summary).toMatchObject({
      libraryItems: 0,
      missingAttachments: [],
      missingArtifacts: [],
      topics: 2,
      compactedTurns: 1,
      artifacts: 2,
      delegations: 1,
      schedules: 1,
      queuedChannelInbox: 2,
    })
    if (isLocalSemanticAvailable()) {
      expect(summary.embeddedMemories).toBeGreaterThanOrEqual(4)
    } else {
      // Linux without native Apple NL must NOT persist fake ngram_fallback vectors into canonical SQLite.
      expect(summary.embeddedMemories).toBe(0)
    }

    const restoredDb = openDatabase(restoredHome)
    try {
      const restoredTopics = restoredDb
        .prepare(
          'SELECT id, kind, title, checkpoint_summary, compaction_count FROM chat_topics ORDER BY id ASC',
        )
        .all() as {
        id: number
        kind: string
        title: string
        checkpoint_summary: string
        compaction_count: number
      }[]
      expect(restoredTopics).toHaveLength(2)
      expect(restoredTopics[0]!.checkpoint_summary).toContain('MG-7788')
      expect(restoredTopics[0]!.compaction_count).toBe(2)
      expect(restoredTopics[1]!.title).toBe('专项预算核对')

      const ftsHits = sessionSearch(restoredDb, {
        query: 'MG-7788 庾村二号接驳点',
        scope: 'topic',
        currentTopic: 1,
      })
      expect(ftsHits.hits.length).toBeGreaterThanOrEqual(1)
      expect(ftsHits.hits[0]!.turnId).toBe(compactedTurnId)
      expect(ftsHits.hits[0]!.compacted).toBe(true)

      const windowRes = sessionSearch(restoredDb, {
        aroundTurnId: compactedTurnId,
        window: 1,
      })
      expect(windowRes.windowTurns.some((t) => t.turnId === compactedTurnId && t.isTarget)).toBe(
        true,
      )

      const restoredMem = openMemory(restoredDb)
      const allMem = restoredMem.list()
      const supersededOld = allMem.find((m) => m.id === oldCity.id)!
      const activeNew = allMem.find((m) => m.id === newCity.id)!
      const restoredUntrusted = allMem.find((m) => m.id === untrustedMem.id)!
      expect(supersededOld.status).toBe('superseded')
      expect(supersededOld.supersededBy).toBe(newCity.id)
      expect(activeNew.status).toBe('active')
      expect(activeNew.tier).toBe('core')
      expect(activeNew.origin).toBe('owner')
      expect(restoredUntrusted.origin).toBe('external_untrusted')
      expect(restoredUntrusted.tier).toBe('episodic')

      const blobRow = restoredDb
        .prepare('SELECT embedding, embeddingModel FROM memories WHERE id = ?')
        .get(outdoorMem.id) as { embedding: Buffer | null; embeddingModel: string | null }
      if (isLocalSemanticAvailable()) {
        expect(blobRow.embedding).toBeTruthy()
        const parsedEmb = deserializeEmbedding(blobRow.embedding!, blobRow.embeddingModel)
        expect(parsedEmb).not.toBeNull()
      } else {
        expect(blobRow.embedding).toBeNull()
      }

      const ftsRecalled = restoredMem.recall({
        query: '户外度假',
        tier: 'episodic',
        minRelevance: 0.08,
        budgetChars: 2000,
      })
      expect(ftsRecalled.items.some((entry) => entry.id === outdoorMem.id)).toBe(true)

      if (isLocalSemanticAvailable()) {
        const semanticRecalled = restoredMem.recall({
          query: '周末去哪放松？',
          tier: 'episodic',
          minRelevance: 0.08,
          budgetChars: 2000,
        })
        expect(
          semanticRecalled.items.some(
            (entry) => entry.id === outdoorMem.id && entry.vectorScore > 0,
          ),
        ).toBe(true)
      }

      const restoredAttachments = openAttachments(restoredDb, restoredHome)
      expect(await restoredAttachments.readDocument(savedCsv.id)).toContain('莫干山徒步装备,680')

      const restoredArtifacts = openArtifacts(restoredDb, restoredHome, {
        attachments: restoredAttachments,
      })
      const loadedGuide = restoredArtifacts.get(createdArt.artifact.id)!
      expect(loadedGuide.currentVersion).toBe(2)
      expect(loadedGuide.versions).toHaveLength(2)
      expect(loadedGuide.versions[1]!.id).toBe(updatedArt.version.id)
      expect(loadedGuide.followups).toHaveLength(1)
      expect(loadedGuide.followups[0]!.answer).toContain('提前一天电话留座')
      expect(restoredArtifacts.get(csvArt.artifact.id)?.kind).toBe('data')

      const inboxRows = restoredDb
        .prepare(`SELECT id, state, turn_id AS turnId FROM event_inbox WHERE source IN ('telegram','feishu') ORDER BY id ASC`)
        .all() as { id: string; state: string; turnId: string | null }[]
      expect(inboxRows).toEqual([
        { id: 'in-done-undelivered', state: 'pending', turnId: tgDoneTurnId },
        { id: 'in-writing', state: 'pending', turnId: writingTurnId },
      ])

      const xhsSite = restoredDb
        .prepare("SELECT status, cookieCount FROM browser_sites WHERE siteKey='xiaohongshu'")
        .get() as { status: string; cookieCount: number }
      expect(xhsSite).toEqual({ status: 'needs_login', cookieCount: 0 })
    } finally {
      restoredDb.close()
    }
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
    rmSync(join(backupDir, '..'), { recursive: true, force: true })
    rmSync(join(restoredHome, '..'), { recursive: true, force: true })
  }
})
