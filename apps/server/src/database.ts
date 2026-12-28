import Database from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { MAIN_TOPIC_ID, ProgressSnapshot, type ProgressDomain } from '@aide/contracts'
import { cjkBigrams } from './keywords.js'
import { reconcileMemorySearchIndex } from './modules/memory/index.js'
import { installTurnSearchIndex } from './modules/history/index.js'

export type { ProgressSnapshot }

const progressTables = {
  chat: ['chat_topics', 'turns', 'turn_clarifications', 'turn_output'],
  delegations: ['delegations', 'delegation_revisions', 'schedules', 'task_runs', 'delegation_attempts'],
  artifacts: ['artifacts', 'artifact_versions', 'artifact_followups', 'attachments'],
  memories: ['memories'],
  notifications: ['inbox_notifications', 'notification_queue', 'notification_preferences'],
  channels: ['channel_outbox', 'channel_inbound_dedup', 'channel_cursors'],
  browser: ['browser_sites'],
} satisfies Record<ProgressDomain, string[]>

export function readProgressSnapshot(db: Database.Database): ProgressSnapshot {
  return ProgressSnapshot.parse(db.prepare('SELECT * FROM progress').get())
}

// Some views join other domains. Check both ends of a changed association so
// unlinking a turn, a pending IM reply or the last artifact also refreshes it.
function projectionProgress(table: string, event: string) {
  const sides = event === 'INSERT' ? ['NEW'] : event === 'DELETE' ? ['OLD'] : ['OLD', 'NEW']
  const either = (test: (row: string) => string) => sides.map(row => `(${test(row)})`).join(' OR ')
  const changed = (...columns: string[]) => event !== 'UPDATE' ? '1'
    : columns.map(column => `OLD.${column} IS NOT NEW.${column}`).join(' OR ')
  const bump = (domain: ProgressDomain, condition: string) =>
    `, ${domain}=${domain}+CASE WHEN ${condition} THEN 1 ELSE 0 END`
  const hasDelivery = (id: string) =>
    `EXISTS (SELECT 1 FROM task_runs WHERE delegation=${id} AND turn IS NOT NULL AND state='succeeded')`

  switch (table) {
    case 'delegations': {
      const pinned = either(row => `EXISTS (SELECT 1 FROM turns WHERE id=${row}.origin)`)
      const eligibility = event === 'UPDATE'
        ? `(OLD.state IN ('Active','Paused')) != (NEW.state IN ('Active','Paused')) AND ${hasDelivery('NEW.id')}`
        : '0'
      return bump('chat', `((${changed('origin')}) AND (${pinned})) OR (${eligibility})`)
    }
    case 'schedules': {
      const eligibility = event === 'UPDATE'
        ? `OLD.delegation != NEW.delegation OR (OLD.status IN ('active','paused')) != (NEW.status IN ('active','paused'))`
        : '1'
      return bump('chat', `(${eligibility}) AND (${either(row => hasDelivery(row + '.delegation'))})`)
    }
    case 'task_runs':
      return bump('chat', `(${changed('turn', 'state', 'delegation', 'rating', 'note')})
        AND (${either(row => `${row}.turn IS NOT NULL AND ${row}.state='succeeded'`)})`)
    case 'channel_inbound_dedup': {
      const pending = either(row => `${row}.state IN ('queued','running') AND ${row}.replyJson IS NULL
        AND EXISTS (SELECT 1 FROM turns u LEFT JOIN turn_output o ON o.turn_id=u.id
          WHERE u.id=${row}.turnId AND u.state='interrupted' AND u.stopped=0
            AND ${row}.turnGeneration=COALESCE(o.generation,0))`)
      return bump('chat', `(${changed('state', 'turnId', 'turnGeneration', 'replyJson')}) AND (${pending})`)
    }
    case 'artifacts':
      return bump('delegations', `(${changed('delegationId', 'kind', 'title', 'currentVersion', 'updatedAt')})
        AND (${either(row => `${row}.delegationId IS NOT NULL`)})`)
    case 'artifact_versions':
      return bump('delegations', `(${changed('artifactId', 'version', 'mimeType', 'size', 'summary', 'attachmentId')})
        AND (${either(row => `EXISTS (SELECT 1 FROM artifacts WHERE id=${row}.artifactId
          AND currentVersion=${row}.version AND delegationId IS NOT NULL)`)})`)
    default:
      return ''
  }
}

function installProgressTriggers(db: Database.Database) {
  for (const [domain, tables] of Object.entries(progressTables)) {
    for (const table of tables) {
      // Draft text and sequence-only writes stay on the per-turn stream.
      const events = table === 'turn_output' ? ['UPDATE'] : ['INSERT', 'UPDATE', 'DELETE']
      for (const event of events) {
        let when = ''
        if (table === 'turn_output')
          when = 'WHEN OLD.progress_json != NEW.progress_json OR OLD.generation != NEW.generation'
        if (table === 'turns' && event === 'UPDATE')
          when = `WHEN OLD.state != 'writing' OR NEW.state != 'writing'
            OR OLD.activity != NEW.activity OR OLD.artifacts != NEW.artifacts
            OR OLD.stopped != NEW.stopped OR OLD.question != NEW.question`
        const trigger = `progress_${table}_${event}`
        db.exec(`DROP TRIGGER IF EXISTS ${trigger};
          CREATE TRIGGER ${trigger} AFTER ${event} ON ${table} ${when}
          BEGIN UPDATE progress SET version=version+1, ${domain}=${domain}+1${projectionProgress(table, event)}; END;`)
      }
    }
  }
}

const turnsTable = `CREATE TABLE IF NOT EXISTS turns(
  id TEXT PRIMARY KEY, topic INTEGER NOT NULL DEFAULT 1 REFERENCES chat_topics(id),
  kind TEXT NOT NULL DEFAULT 'chat' CHECK(kind IN ('chat','proposal','task')),
  question TEXT NOT NULL, answer TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL CHECK(state IN ('writing','done','interrupted')),
  memoryDisabled INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL DEFAULT 0,
  activity TEXT NOT NULL DEFAULT '[]', stopped INTEGER NOT NULL DEFAULT 0, failure TEXT,
  memories TEXT, image TEXT, files TEXT NOT NULL DEFAULT '[]', artifacts TEXT NOT NULL DEFAULT '[]',
  compacted INTEGER NOT NULL DEFAULT 0, prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0, total_tokens INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_tokens INTEGER NOT NULL DEFAULT 0, tainted INTEGER NOT NULL DEFAULT 0,
  history_tainted INTEGER NOT NULL DEFAULT 0, tool_trace TEXT NOT NULL DEFAULT '[]',
  sourceChannel TEXT NOT NULL DEFAULT 'web' CHECK(sourceChannel IN ('web','feishu','telegram')),
  CHECK(kind!='task' OR state='done')
);
`

const delegationsTable = `CREATE TABLE IF NOT EXISTS delegations(
  id TEXT PRIMARY KEY, origin TEXT UNIQUE NOT NULL, state TEXT NOT NULL
  CHECK(state IN ('Active','Paused','Completed','Cancelled')), terms TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1, lastCheckAt INTEGER, lastCheckOutcome TEXT
  CHECK(lastCheckOutcome IN ('delivered','no_change','read_failed','failed','cap_paused')),
  silentChecksCount INTEGER NOT NULL DEFAULT 0, capResetAt INTEGER,
  consecutiveReadFailures INTEGER NOT NULL DEFAULT 0, readFailedAlertEpoch INTEGER NOT NULL DEFAULT 0,
  preCapCheckAt INTEGER, preCapCheckOutcome TEXT
);`

const taskRunsTable = `CREATE TABLE IF NOT EXISTS task_runs(
  id TEXT PRIMARY KEY, delegation TEXT NOT NULL REFERENCES delegations(id) ON DELETE CASCADE,
  scheduledAt INTEGER NOT NULL, state TEXT NOT NULL
  CHECK(state IN ('queued','running','paused','retry','cancelled','failed','succeeded')),
  attempts INTEGER NOT NULL DEFAULT 0, turn TEXT REFERENCES turns(id) ON DELETE SET NULL,
  retryAt INTEGER, lastError TEXT, created INTEGER NOT NULL, finished INTEGER,
  calls INTEGER NOT NULL DEFAULT 0, inputTokens INTEGER NOT NULL DEFAULT 0,
  outputTokens INTEGER NOT NULL DEFAULT 0, cacheTokens INTEGER NOT NULL DEFAULT 0,
  cacheReadTokens INTEGER NOT NULL DEFAULT 0, cacheWriteTokens INTEGER NOT NULL DEFAULT 0,
  rating TEXT CHECK(rating IN ('useful','not_useful')), note TEXT NOT NULL DEFAULT '',
  outcome TEXT CHECK(outcome IN ('delivered','no_change','read_failed','failed','cap_paused')),
  manual INTEGER NOT NULL DEFAULT 0,
  claimed_revision INTEGER, claimed_schedule_version INTEGER, claimed_schedule_plan TEXT,
  snapshot TEXT, snapshotTainted INTEGER NOT NULL DEFAULT 0,
  CHECK(turn IS NULL OR state='succeeded'),
  UNIQUE(delegation,scheduledAt)
);`

const V2_SCHEMA_VERSION = 2

const schema = `
CREATE TABLE IF NOT EXISTS schema_meta(
  id INTEGER PRIMARY KEY CHECK(id=1), schema_version INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS account(
  id INTEGER PRIMARY KEY CHECK(id=1), salt TEXT NOT NULL, hash BLOB NOT NULL, profile TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions(digest TEXT PRIMARY KEY, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS progress(version INTEGER NOT NULL);
INSERT INTO progress(version) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM progress);

CREATE TABLE IF NOT EXISTS chat_topics(
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL CHECK(kind IN ('main','thread')),
  title TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL,
  compacted_through_rowid INTEGER NOT NULL DEFAULT 0, compaction_count INTEGER NOT NULL DEFAULT 0,
  checkpoint_summary TEXT NOT NULL DEFAULT '', checkpoint_anchors TEXT NOT NULL DEFAULT '[]',
  anchor_turn_id TEXT, anchor_prompt_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_tokens INTEGER NOT NULL DEFAULT 0, retired_media_ids TEXT NOT NULL DEFAULT '[]'
);
CREATE UNIQUE INDEX IF NOT EXISTS one_main_topic ON chat_topics(kind) WHERE kind='main';
CREATE INDEX IF NOT EXISTS topics_updated ON chat_topics(kind,updated DESC);
${turnsTable}
CREATE TABLE IF NOT EXISTS turn_output(
  turn_id TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL DEFAULT 0,
  seq INTEGER NOT NULL DEFAULT 0,
  progress_json TEXT NOT NULL DEFAULT '[]',
  draft_json TEXT,
  partial TEXT
);
CREATE TABLE IF NOT EXISTS turn_clarifications(
  id TEXT PRIMARY KEY,
  topic INTEGER NOT NULL REFERENCES chat_topics(id) ON DELETE CASCADE,
  parent_turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  parent_generation INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK(status IN ('pending','answered','skipped','superseded')),
  intro TEXT NOT NULL DEFAULT '',
  questions_json TEXT NOT NULL,
  selection_json TEXT,
  reply_turn_id TEXT UNIQUE REFERENCES turns(id) ON DELETE SET NULL,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL,
  UNIQUE(parent_turn_id, parent_generation)
);
CREATE UNIQUE INDEX IF NOT EXISTS pending_clarification_topic ON turn_clarifications(topic) WHERE status='pending';
CREATE INDEX IF NOT EXISTS turn_clarifications_parent ON turn_clarifications(parent_turn_id, parent_generation DESC);
DROP TRIGGER IF EXISTS settle_turn_output;
CREATE TRIGGER settle_turn_output AFTER UPDATE OF state ON turns
  WHEN (OLD.state='writing' AND NEW.state!='writing') OR (OLD.state='interrupted' AND NEW.state='done')
  BEGIN
    UPDATE turn_output SET seq=seq+1, draft_json=NULL,
      partial=CASE WHEN NEW.state='interrupted' AND NEW.answer='' THEN
        CASE WHEN json_extract(draft_json,'$.phase') IN ('undecided','final') THEN NULLIF(json_extract(draft_json,'$.text'),'')
             WHEN draft_json IS NULL AND NEW.image IS NOT NULL THEN partial END
      END
    WHERE turn_id=NEW.id;
  END;
CREATE TRIGGER IF NOT EXISTS settle_card_output AFTER UPDATE OF status ON turn_clarifications
  WHEN OLD.status!=NEW.status
  BEGIN
    UPDATE turn_output SET seq=seq+1 WHERE turn_id=NEW.parent_turn_id AND generation=NEW.parent_generation;
  END;
CREATE INDEX IF NOT EXISTS turns_topic_time ON turns(topic,created);
CREATE INDEX IF NOT EXISTS turns_compacted_active ON turns(topic,compacted);
CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(turn_id UNINDEXED,question,answer,bigrams);
CREATE TABLE IF NOT EXISTS turn_search_bigrams(
  turn_id TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE, bigrams TEXT NOT NULL
) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS turns_fts_delete AFTER DELETE ON turns BEGIN
  DELETE FROM turns_fts WHERE rowid=OLD.rowid;
END;

CREATE TABLE IF NOT EXISTS attachments(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, bytes INTEGER NOT NULL,
  digest TEXT NOT NULL, created INTEGER NOT NULL, in_library INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', extracted_text TEXT
);
CREATE TABLE IF NOT EXISTS library_slots(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, name TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS library_items ON attachments(in_library,created DESC);
CREATE INDEX IF NOT EXISTS attachment_content ON attachments(digest,name,type);
CREATE TABLE IF NOT EXISTS artifact_blobs(
  id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS media_uploads(
  id TEXT PRIMARY KEY, pid INTEGER NOT NULL CHECK(pid>0), bytes INTEGER NOT NULL CHECK(bytes>0)
);
CREATE TABLE IF NOT EXISTS memories(
  id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN ('exchange','delegation','global')),
  scopeRef TEXT, text TEXT NOT NULL, quote TEXT NOT NULL, source TEXT NOT NULL, sourceTurn TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','superseded','forgotten','expired')),
  supersedes TEXT, validFrom INTEGER NOT NULL, validUntil INTEGER, created INTEGER NOT NULL,
  forgottenTurn TEXT, expiresAt INTEGER, tier TEXT NOT NULL CHECK(tier IN ('core','episodic')),
  origin TEXT NOT NULL CHECK(origin IN ('owner','assistant_inferred','external_untrusted')),
  topicKey TEXT, supersededBy TEXT, importance INTEGER NOT NULL DEFAULT 5,
  triggers TEXT NOT NULL DEFAULT '[]', embedding BLOB, embeddingModel TEXT,
  contentRevision INTEGER NOT NULL DEFAULT 1,
  CHECK(tier != 'core' OR origin='owner')
);
CREATE INDEX IF NOT EXISTS memories_scope ON memories(scope,scopeRef,status);
CREATE INDEX IF NOT EXISTS memories_tier_status ON memories(tier,status,validFrom DESC);
CREATE UNIQUE INDEX IF NOT EXISTS memories_one_active_topic_key ON memories(topicKey)
  WHERE status='active' AND tier='core' AND origin='owner' AND topicKey IS NOT NULL;
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(memory_id UNINDEXED,text,triggers_text,bigrams);
CREATE TABLE IF NOT EXISTS memory_suppressions(
  id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, reason TEXT NOT NULL, createdAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS suppression_fingerprint ON memory_suppressions(fingerprint);

${delegationsTable}
CREATE TABLE IF NOT EXISTS delegation_revisions(
  delegation TEXT NOT NULL REFERENCES delegations(id) ON DELETE CASCADE, revision INTEGER NOT NULL,
  terms TEXT NOT NULL, created INTEGER NOT NULL, tainted INTEGER NOT NULL DEFAULT 0,
  initialObservation TEXT, initialObservationTainted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(delegation,revision)
);
CREATE TABLE IF NOT EXISTS schedules(
  delegation TEXT PRIMARY KEY REFERENCES delegations(id) ON DELETE CASCADE, revision INTEGER NOT NULL,
  status TEXT NOT NULL, plan TEXT NOT NULL, nextRun INTEGER, lastRun INTEGER, missed INTEGER NOT NULL DEFAULT 0,
  schedule_version INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY(delegation,revision) REFERENCES delegation_revisions(delegation,revision)
);
CREATE INDEX IF NOT EXISTS schedules_due ON schedules(status,nextRun);
${taskRunsTable}
CREATE TRIGGER IF NOT EXISTS keep_delegation_on_main BEFORE UPDATE OF topic,kind ON turns
WHEN (NEW.topic!=1 OR NEW.kind!='task') AND EXISTS(SELECT 1 FROM task_runs WHERE turn=OLD.id)
BEGIN SELECT RAISE(ABORT,'invalid delegation topic'); END;
CREATE UNIQUE INDEX IF NOT EXISTS task_runs_turn ON task_runs(turn);
CREATE TABLE IF NOT EXISTS delegation_attempts(
  run TEXT NOT NULL REFERENCES task_runs(id) ON DELETE CASCADE, attempt INTEGER NOT NULL,
  revision INTEGER NOT NULL, state TEXT NOT NULL, started INTEGER NOT NULL, finished INTEGER,
  error TEXT, calls INTEGER NOT NULL DEFAULT 0, inputTokens INTEGER NOT NULL DEFAULT 0,
  outputTokens INTEGER NOT NULL DEFAULT 0, cacheTokens INTEGER NOT NULL DEFAULT 0,
  cacheReadTokens INTEGER NOT NULL DEFAULT 0, cacheWriteTokens INTEGER NOT NULL DEFAULT 0,
  tool_trace TEXT NOT NULL DEFAULT '[]', schedule_version INTEGER NOT NULL DEFAULT 1,
  schedule_plan TEXT, PRIMARY KEY(run,attempt)
);
CREATE TRIGGER IF NOT EXISTS attempt_finished AFTER UPDATE OF state ON task_runs
WHEN OLD.state='running' AND NEW.state!='running' BEGIN
  UPDATE delegation_attempts SET state=NEW.state,error=NEW.lastError,
    finished=COALESCE(NEW.finished,CAST(unixepoch('subsec')*1000 AS INTEGER))
  WHERE run=NEW.id AND attempt=NEW.attempts;
END;

CREATE TABLE IF NOT EXISTS notification_preferences(
  id INTEGER PRIMARY KEY CHECK(id=1), timezone TEXT NOT NULL, dndStart TEXT NOT NULL,
  dndEnd TEXT NOT NULL, digestMinutes INTEGER NOT NULL
);
INSERT OR IGNORE INTO notification_preferences VALUES(1,'Asia/Shanghai','22:00','07:00',0);
CREATE TABLE IF NOT EXISTS notification_queue(
  id TEXT PRIMARY KEY, delegation TEXT NOT NULL REFERENCES delegations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, dedupeKey TEXT NOT NULL UNIQUE,
  digestGroup TEXT, created INTEGER NOT NULL, visibleAt INTEGER NOT NULL, deliveredAt INTEGER, action TEXT
);
CREATE INDEX IF NOT EXISTS queue_due ON notification_queue(visibleAt) WHERE deliveredAt IS NULL;
CREATE TABLE IF NOT EXISTS inbox_notifications(
  id TEXT PRIMARY KEY, delegation TEXT NOT NULL REFERENCES delegations(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, dedupeKey TEXT NOT NULL UNIQUE,
  created INTEGER NOT NULL, action TEXT, readAt INTEGER
);
CREATE INDEX IF NOT EXISTS inbox_created ON inbox_notifications(created DESC);
CREATE TABLE IF NOT EXISTS artifacts(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('markdown','image','data','file')),
  title TEXT NOT NULL, currentVersion INTEGER NOT NULL, turnId TEXT, delegationId TEXT,
  createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS artifact_versions(
  id TEXT PRIMARY KEY, artifactId TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  version INTEGER NOT NULL, mimeType TEXT NOT NULL, content TEXT, attachmentId TEXT REFERENCES attachments(id),
  size INTEGER NOT NULL, digest TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '',
  turnId TEXT, delegationId TEXT, createdAt INTEGER NOT NULL, title TEXT,
  turnGeneration INTEGER NOT NULL DEFAULT 0, priorTurnRowid INTEGER NOT NULL DEFAULT 0, UNIQUE(artifactId,version)
);
CREATE TABLE IF NOT EXISTS turn_effect_receipts(
  turnId TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  effectKey TEXT NOT NULL, occurrence INTEGER NOT NULL CHECK(occurrence>=0),
  kind TEXT NOT NULL CHECK(kind IN ('create_artifact','update_artifact')),
  generation INTEGER NOT NULL, artifactId TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  versionId TEXT NOT NULL REFERENCES artifact_versions(id) ON DELETE CASCADE,
  digest TEXT NOT NULL, tainted INTEGER NOT NULL,
  PRIMARY KEY(turnId,effectKey,occurrence)
);
CREATE INDEX IF NOT EXISTS turn_effect_artifact ON turn_effect_receipts(artifactId);
CREATE INDEX IF NOT EXISTS turn_effect_version ON turn_effect_receipts(versionId);
CREATE TABLE IF NOT EXISTS artifact_followups(
  id TEXT PRIMARY KEY, artifactId TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  version INTEGER NOT NULL, selection TEXT NOT NULL DEFAULT '', question TEXT NOT NULL,
  answer TEXT NOT NULL, createdAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS artifact_blob ON artifact_versions(attachmentId);
CREATE INDEX IF NOT EXISTS artifact_versions_turn ON artifact_versions(turnId);
CREATE INDEX IF NOT EXISTS artifacts_updated ON artifacts(updatedAt DESC);
CREATE INDEX IF NOT EXISTS artifacts_turn ON artifacts(turnId);
CREATE INDEX IF NOT EXISTS artifacts_delegation ON artifacts(delegationId);
CREATE INDEX IF NOT EXISTS artifact_followups_artifact ON artifact_followups(artifactId,createdAt);
CREATE TABLE IF NOT EXISTS sandbox_runs(
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, containerId TEXT, stagingDir TEXT NOT NULL,
  pid INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('starting','active','stopped')),
  created INTEGER NOT NULL, lastUsed INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sandbox_completions(
  turnId TEXT PRIMARY KEY, topic INTEGER NOT NULL REFERENCES chat_topics(id) ON DELETE CASCADE,
  payload TEXT NOT NULL CHECK(json_valid(payload))
);
CREATE TABLE IF NOT EXISTS browser_sites(
  siteKey TEXT PRIMARY KEY, label TEXT NOT NULL, domain TEXT NOT NULL, url TEXT NOT NULL,
  preset INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'needs_login'
  CHECK(status IN ('logged_in','needs_login','verification_required')), pendingReminder INTEGER NOT NULL DEFAULT 0,
  pendingReason TEXT, cookieCount INTEGER NOT NULL DEFAULT 0, lastCheckedAt INTEGER, updatedAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS browser_sites_domain ON browser_sites(domain);
CREATE TABLE IF NOT EXISTS channel_inbound_dedup(
  id TEXT PRIMARY KEY, channel TEXT NOT NULL CHECK(channel IN ('feishu','telegram')),
  externalMessageId TEXT NOT NULL, senderId TEXT NOT NULL, chatId TEXT NOT NULL, payload TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','running','done','failed')),
  turnId TEXT, createdAt INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  retryAt INTEGER NOT NULL DEFAULT 0, lastError TEXT, replyJson TEXT,
  receiptsJson TEXT NOT NULL DEFAULT '[]', UNIQUE(channel,externalMessageId)
);
CREATE INDEX IF NOT EXISTS channel_queue ON channel_inbound_dedup(state,createdAt);
CREATE TABLE IF NOT EXISTS channel_cursors(channel TEXT PRIMARY KEY, cursor TEXT NOT NULL, updatedAt INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS channel_outbox(
  id TEXT PRIMARY KEY, channel TEXT NOT NULL CHECK(channel IN ('telegram','feishu')),
  recipientId TEXT NOT NULL, text TEXT NOT NULL, artifactsJson TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL CHECK(state IN ('pending','sending','retry','sent','failed')),
  deliverAt INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, lastError TEXT,
  createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
  deliveryId TEXT, onTime INTEGER NOT NULL DEFAULT 0, receiptsJson TEXT NOT NULL DEFAULT '[]',
  UNIQUE(deliveryId,channel,recipientId)
);
CREATE INDEX IF NOT EXISTS channel_outbox_due ON channel_outbox(state,deliverAt);
CREATE INDEX IF NOT EXISTS channel_outbox_lane ON channel_outbox(channel,recipientId)
  WHERE state IN ('pending','retry','sending');
`

const RETIRED_V1_TABLES = new Set([
  'sources',
  'grants',
  'run_events',
  'decisions',
  'history_decisions',
  'rework_requests',
  'report_followups',
  'material_versions',
  'material_references',
  'material_run_snapshots',
  'observation_sources',
  'observation_snapshots',
  'observation_changes',
  'job_profiles',
  'job_matches',
  'job_feedback',
  'report_tracks',
  'tracking_continues',
])

const REQUIRED_V2_COLUMNS: readonly [string, string][] = [
  ['attachments', 'in_library'],
  ['turns', 'compacted'],
  ['memories', 'tier'],
  ['chat_topics', 'compacted_through_rowid'],
]

function assertCompatibleDatabase(db: Database.Database, home: string, verifyExisting: boolean) {
  const tables = new Set(
    db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").pluck().all() as string[],
  )
  if (verifyExisting) {
    for (const name of ['turns', 'memories', 'attachments', 'artifact_versions']) {
      if (!tables.has(name)) throw Error(`Aide 数据库缺少核心表「${name}」`)
    }
    if (db.pragma('foreign_key_check', { simple: true }) !== undefined) throw Error('数据库外键检查失败')
  }
  const headerVer = Number(db.pragma('user_version', { simple: true }) ?? 0)
  if (tables.has('schema_meta')) {
    const metaVer = db.prepare('SELECT schema_version FROM schema_meta WHERE id=1').pluck().get()
    if (typeof metaVer !== 'number' || !Number.isInteger(metaVer)) {
      throw Error(`数据库元数据损坏（${join(home, 'aide.sqlite')}），请检查数据目录或从有效备份恢复。`)
    }
    if (metaVer > V2_SCHEMA_VERSION) {
      throw Error(
        `数据库结构版本（v${metaVer}）高于当前 Aide v2.0 支持的版本（v${V2_SCHEMA_VERSION}），已拒绝启动以防损坏数据；请升级服务或切换 AIDE_HOME。`,
      )
    }
    if (metaVer !== V2_SCHEMA_VERSION) {
      throw Error(
        `检测到不兼容的旧版数据库结构（v${metaVer}，位于 ${join(home, 'aide.sqlite')}）。Aide v2.0 不做原位旧库迁移（ADR 168），请指定新的 AIDE_HOME 数据目录，或保留 *.secret 后重新初始化。`,
      )
    }
  }
  if (headerVer > 0) {
    if (headerVer > 100) {
      throw Error(
        `数据库头版本（${headerVer}）高于当前 Aide v2.0 支持的版本，已拒绝启动以防损坏数据；请升级服务或切换 AIDE_HOME。`,
      )
    }
    throw Error(
      `检测到旧版 Aide v1 数据库（header=${headerVer}，位于 ${join(home, 'aide.sqlite')}）。Aide v2.0 不支持原位升级 v1 旧库（ADR 168），请设置独立的 AIDE_HOME 数据目录，或在保留 *.secret 密钥文件后清理旧 aide.sqlite 重新初始化。`,
    )
  }
  if (tables.size === 0) return
  for (const name of tables) {
    if (RETIRED_V1_TABLES.has(name)) {
      throw Error(
        `检测到遗留 v1 数据表「${name}」（位于 ${join(home, 'aide.sqlite')}）。Aide v2.0 不支持原位升级旧库（ADR 168），请使用独立的 AIDE_HOME 数据目录，或保留 *.secret 后重新初始化。`,
      )
    }
  }
  for (const [table, col] of REQUIRED_V2_COLUMNS) {
    if (!tables.has(table)) continue
    const cols = new Set(db.prepare(`SELECT name FROM pragma_table_info('${table}')`).pluck().all() as string[])
    if (!cols.has(col)) {
      throw Error(
        `检测到不兼容的旧版数据表「${table}」（缺少 v2 字段「${col}」，位于 ${join(home, 'aide.sqlite')}）。请使用独立的 AIDE_HOME 数据目录，或保留 *.secret 后重新初始化。`,
      )
    }
  }
}

// better-sqlite3 has no close event. Signal only after a successful close, including in CLI and test homes.
class AideDatabase extends Database {
  readonly #lifetime = new AbortController()

  get closeSignal() { return this.#lifetime.signal }

  override close() {
    super.close()
    this.#lifetime.abort()
    return this
  }
}

export function openDatabase(home: string, { verifyExisting = false } = {}): Database.Database {
  if (!verifyExisting) mkdirSync(home, { recursive: true, mode: 0o700 })
  const db = new AideDatabase(join(home, 'aide.sqlite'), { fileMustExist: verifyExisting })
  try {
    db.function('cjk_bigrams', { deterministic: true }, cjkBigrams)
    assertCompatibleDatabase(db, home, verifyExisting)
    db.pragma('journal_mode = WAL')
    db.pragma('synchronous = NORMAL')
    db.pragma('busy_timeout = 5000')
    // SQLite cannot change CHECK constraints in place. FTS and patrol ordering both depend on rowids.
    const definition = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").pluck()
    const rebuild = [
      ['turns', turnsTable],
      ['delegations', delegationsTable],
      ['task_runs', taskRunsTable],
    ] as const
    const outdated = rebuild.filter(([table]) => {
      const sql = definition.get(table) as string | undefined
      return sql && (table === 'turns' ? sql.includes("topic=1 AND state='done'") : !sql.includes("'read_failed'"))
    })
    if (outdated.length) db.exec('PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON')
    db.transaction(() => {
      for (const [table, ddl] of outdated) {
        db.exec(`ALTER TABLE ${table} RENAME TO prior_${table}; ${ddl}`)
        const columns = db.prepare(`SELECT name FROM pragma_table_info(?)
          INTERSECT SELECT name FROM pragma_table_info(?)`).pluck().all(table, 'prior_' + table).join(',')
        db.exec(`INSERT INTO ${table}(rowid,${columns}) SELECT rowid,${columns} FROM prior_${table};
          DROP TABLE prior_${table};`)
        if (table === 'turns')
          db.exec('DROP TRIGGER IF EXISTS task_delivery_insert; DROP TRIGGER IF EXISTS task_delivery_update')
      }
      db.exec(schema)
      db.prepare('INSERT OR IGNORE INTO schema_meta(id,schema_version) VALUES(1,?)').run(V2_SCHEMA_VERSION)
      const cacheColumns = { cacheReadTokens: 'INTEGER NOT NULL DEFAULT 0', cacheWriteTokens: 'INTEGER NOT NULL DEFAULT 0' }
      for (const [table, columns] of Object.entries({
        progress: Object.fromEntries(Object.keys(progressTables).map(domain => [domain, 'INTEGER NOT NULL DEFAULT 0'])),
        turns: {
          runPhase: "TEXT NOT NULL DEFAULT 'settled' CHECK(runPhase IN ('queued','running','settled'))",
          admissionSeq: 'INTEGER', secretBlocked: 'INTEGER NOT NULL DEFAULT 0', unattended: 'INTEGER NOT NULL DEFAULT 0',
          input_tokens: 'INTEGER NOT NULL DEFAULT 0', output_tokens: 'INTEGER NOT NULL DEFAULT 0',
          cache_read_tokens: 'INTEGER NOT NULL DEFAULT 0', cache_write_tokens: 'INTEGER NOT NULL DEFAULT 0',
        },
        memories: { contentRevision: 'INTEGER NOT NULL DEFAULT 1' },
        task_runs: {
          ...cacheColumns, claimed_revision: 'INTEGER', claimed_schedule_version: 'INTEGER', claimed_schedule_plan: 'TEXT',
        },
        delegations: {
          consecutiveReadFailures: 'INTEGER NOT NULL DEFAULT 0', readFailedAlertEpoch: 'INTEGER NOT NULL DEFAULT 0',
          preCapCheckAt: 'INTEGER', preCapCheckOutcome: 'TEXT',
        },
        delegation_attempts: cacheColumns,
        artifact_versions: {
          title: 'TEXT', turnGeneration: 'INTEGER NOT NULL DEFAULT 0', priorTurnRowid: 'INTEGER NOT NULL DEFAULT 0',
        },
        channel_inbound_dedup: {
          turnGeneration: 'INTEGER NOT NULL DEFAULT 0',
          attempts: 'INTEGER NOT NULL DEFAULT 0', retryAt: 'INTEGER NOT NULL DEFAULT 0',
          lastError: 'TEXT', replyJson: 'TEXT', receiptsJson: "TEXT NOT NULL DEFAULT '[]'",
        },
        channel_outbox: { onTime: 'INTEGER NOT NULL DEFAULT 0', receiptsJson: "TEXT NOT NULL DEFAULT '[]'" },
      })) {
        const existing = new Set(db.prepare('SELECT name FROM pragma_table_info(?)').pluck().all(table))
        for (const [name, type] of Object.entries(columns)) {
          if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`)
        }
        if (table === 'turns' && !existing.has('runPhase')) {
          // Legacy writers may already have executed tools. Only explicit queued admissions are replayable.
          db.exec("UPDATE turns SET runPhase='running' WHERE state='writing'")
        }
        if (table === 'channel_inbound_dedup' && !existing.has('turnGeneration')) {
          db.exec(`UPDATE channel_inbound_dedup AS i SET turnGeneration=COALESCE(
            (SELECT generation FROM turn_output WHERE turn_id=i.turnId),0)
            WHERE turnId IS NOT NULL AND state IN ('queued','running') AND replyJson IS NULL`)
        }
        if (table === 'artifact_versions' && !existing.has('priorTurnRowid')) {
          // Only legacy workbench revisions lack an exact turn boundary. Keep timestamp ties out of replay.
          db.exec(`UPDATE artifact_versions AS v SET priorTurnRowid=COALESCE((
            SELECT MAX(t.rowid) FROM turns t WHERE t.created<=v.createdAt
          ),0) WHERE v.turnId IS NULL`)
        }
        if (table === 'artifact_versions' && !existing.has('title')) {
          // Historic titles are recoverable only from the card for that exact version.
          db.exec(`UPDATE artifact_versions AS v SET (title,turnGeneration)=(
            SELECT ref.value->>'title',COALESCE(o.generation,0)
              FROM turns t LEFT JOIN turn_output o ON o.turn_id=t.id, json_each(t.artifacts) ref
             WHERE t.id=v.turnId AND ref.value->>'id'=v.artifactId AND ref.value->>'version'=v.version
          ) WHERE EXISTS (SELECT 1 FROM turns t,json_each(t.artifacts) ref
             WHERE t.id=v.turnId AND ref.value->>'id'=v.artifactId AND ref.value->>'version'=v.version);
          UPDATE artifact_versions AS v SET title=(SELECT a.title FROM artifacts a WHERE a.id=v.artifactId)
            WHERE version=(SELECT a.currentVersion FROM artifacts a WHERE a.id=v.artifactId);`)
        }
      }
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS turn_admission_order ON turns(admissionSeq)
        WHERE admissionSeq IS NOT NULL`)
      db.exec(`CREATE INDEX IF NOT EXISTS channel_bound_turn ON channel_inbound_dedup(turnId)
        WHERE turnId IS NOT NULL`)
      // Preserve the sole provenance of legacy card-only versions before an edit or deletion
      // removes it. Otherwise they would become globally readable workbench documents.
      for (const [name, event] of [['edit', 'UPDATE OF artifacts'], ['delete', 'DELETE']]) {
        db.exec(`CREATE TRIGGER IF NOT EXISTS preserve_artifact_source_${name} BEFORE ${event} ON turns
          WHEN OLD.artifacts!='[]' BEGIN
            UPDATE artifact_versions SET turnId=OLD.id
              WHERE turnId IS NULL AND (artifactId,version) IN (
                SELECT value->>'id',value->>'version' FROM json_each(OLD.artifacts)
              ) AND (version>1 OR (SELECT turnId FROM artifacts WHERE id=artifactId) IS NULL);
          END;`)
      }
      // A scheduled run can survive a restart and a plan edit before its first attempt.
      // Manual and pre-upgrade rows without a claim still bind on first execution.
      db.exec(`DROP TRIGGER IF EXISTS attempt_started;
        CREATE TRIGGER attempt_started AFTER UPDATE OF state ON task_runs
        WHEN NEW.state='running' AND OLD.state!='running' BEGIN
          INSERT INTO delegation_attempts(run,attempt,revision,state,started,schedule_version,schedule_plan)
          SELECT NEW.id,NEW.attempts,COALESCE(a.revision,NEW.claimed_revision,d.revision),
            'running',CAST(unixepoch('subsec')*1000 AS INTEGER),
            COALESCE(a.schedule_version,NEW.claimed_schedule_version,s.schedule_version,1),
            COALESCE(a.schedule_plan,NEW.claimed_schedule_plan,s.plan)
          FROM delegations d LEFT JOIN schedules s ON s.delegation=d.id
            LEFT JOIN delegation_attempts a ON a.run=NEW.id AND a.attempt=1
          WHERE d.id=NEW.delegation;
        END;`)
      db.exec(`DROP TRIGGER IF EXISTS attempt_usage;
        CREATE TRIGGER attempt_usage AFTER UPDATE OF calls ON task_runs WHEN NEW.state='running' BEGIN
          UPDATE delegation_attempts SET calls=calls+NEW.calls-OLD.calls,
            inputTokens=inputTokens+NEW.inputTokens-OLD.inputTokens, outputTokens=outputTokens+NEW.outputTokens-OLD.outputTokens,
            cacheTokens=cacheTokens+NEW.cacheTokens-OLD.cacheTokens,
            cacheReadTokens=cacheReadTokens+NEW.cacheReadTokens-OLD.cacheReadTokens,
            cacheWriteTokens=cacheWriteTokens+NEW.cacheWriteTokens-OLD.cacheWriteTokens
          WHERE run=NEW.id AND attempt=NEW.attempts;
        END;`)
      const taskRunCols = new Set(
        db.prepare("SELECT name FROM pragma_table_info('task_runs')").pluck().all() as string[],
      )
      if (!taskRunCols.has('snapshot')) {
        db.exec('ALTER TABLE task_runs ADD COLUMN snapshot TEXT')
      }
      if (!taskRunCols.has('snapshotTainted')) {
        db.exec('ALTER TABLE task_runs ADD COLUMN snapshotTainted INTEGER NOT NULL DEFAULT 0')
      }
      const revisionCols = new Set(
        db.prepare("SELECT name FROM pragma_table_info('delegation_revisions')").pluck().all() as string[],
      )
      if (!revisionCols.has('initialObservation')) {
        db.exec('ALTER TABLE delegation_revisions ADD COLUMN initialObservation TEXT')
      }
      if (!revisionCols.has('initialObservationTainted')) {
        db.exec('ALTER TABLE delegation_revisions ADD COLUMN initialObservationTainted INTEGER NOT NULL DEFAULT 0')
      }
      const now = Date.now()
      db.prepare("INSERT OR IGNORE INTO chat_topics(id,kind,title,created,updated) VALUES(?,'main','主对话',?,?)")
        .run(MAIN_TOPIC_ID, now, now)
      const seed = db.prepare(
        'INSERT OR IGNORE INTO browser_sites(siteKey,label,domain,url,preset,updatedAt) VALUES(?,?,?,?,1,?)',
      )
      for (const [key, label, domain, url] of [
        ['xiaohongshu', '小红书', 'xiaohongshu.com', 'https://www.xiaohongshu.com'],
        ['bilibili', 'Bilibili', 'bilibili.com', 'https://www.bilibili.com'],
        ['zhihu', '知乎', 'zhihu.com', 'https://www.zhihu.com'],
        ['github', 'GitHub', 'github.com', 'https://github.com'],
      ]) seed.run(key, label, domain, url, now)

      for (const [name, event] of [['insert', 'INSERT'], ['update', 'UPDATE OF files']]) {
        const trigger = `guard_turns_no_inline_base64_${name}`
        db.exec(`DROP TRIGGER IF EXISTS ${trigger};
          CREATE TRIGGER ${trigger} BEFORE ${event} ON turns
          WHEN octet_length(NEW.files) > 65536 OR json_valid(NEW.files) = 0 OR json_type(NEW.files) != 'array'
            OR EXISTS (
              SELECT 1 FROM json_each(NEW.files)
              WHERE type != 'object'
                OR json_extract(value, '$.data') IS NOT NULL
                OR json_extract(value, '$.base64') IS NOT NULL
                OR COALESCE(json_extract(value, '$.url'), '') LIKE 'data:%'
                OR COALESCE(json_extract(value, '$.id'), '') LIKE 'data:%'
                OR COALESCE(json_extract(value, '$.localPath'), '') LIKE 'data:%'
            )
          BEGIN SELECT RAISE(ABORT, 'inline base64 or oversized files metadata forbidden in turns'); END;`)
      }
      for (const [name, event] of [['insert', 'INSERT'], ['update', 'UPDATE OF turn']]) {
        db.exec(`CREATE TRIGGER IF NOT EXISTS task_delivery_${name} BEFORE ${event} ON task_runs
          WHEN NEW.turn IS NOT NULL AND NOT EXISTS(
            SELECT 1 FROM turns WHERE id=NEW.turn AND kind='task' AND topic=1 AND state='done'
          ) BEGIN
            SELECT RAISE(ABORT,'invalid delegation delivery');
          END;`)
      }
      installTurnSearchIndex(db)
      reconcileMemorySearchIndex(db)
      installProgressTriggers(db)
      if ((verifyExisting || outdated.length) && db.pragma('foreign_key_check', { simple: true }) !== undefined)
        throw Error('数据库外键检查失败，原有记录关联不完整')
    }).immediate()
    if (outdated.length) db.exec('PRAGMA legacy_alter_table=OFF; PRAGMA foreign_keys=ON')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
