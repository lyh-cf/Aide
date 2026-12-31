import { outboxSchema } from './database-outbox.js'
import { memoryStateSchema } from './database-memory-state.js'
import { contextMemorySchema } from './database-context-memory.js'
import { awaitingImReply, isHumanIm } from './modules/inbox/index.js'
import Database from 'better-sqlite3'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { MAIN_TOPIC_ID, ProgressSnapshot, type ProgressDomain } from '@aide/contracts'
import { cjkBigrams } from './keywords.js'
import { reconcileMemorySearchIndex } from './modules/memory/index.js'
import { installTurnSearchIndex } from './modules/history/index.js'

export type { ProgressSnapshot }

const progressTables = {
  chat: ['chat_topics', 'turns', 'turn_clarifications', 'turn_output','deferred_calls'],
  delegations: ['delegations', 'delegation_revisions', 'schedules', 'task_runs', 'delegation_attempts', 'timers'],
  artifacts: ['artifacts', 'artifact_versions', 'artifact_followups', 'attachments'],
  memories: ['memories'],
  notifications: ['inbox_notifications', 'notification_preferences'],
  channels: ['event_inbox', 'channel_cursors'],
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
    case 'event_inbox': {
      const projected = (row: string) => `CASE WHEN ${awaitingImReply(row)}
        AND EXISTS (SELECT 1 FROM turns WHERE id=${row}.turn_id AND state='interrupted' AND stopped=0)
        THEN ${row}.turn_id END`
      const before = event === 'INSERT' ? 'NULL' : projected('OLD')
      const after = event === 'DELETE' ? 'NULL' : projected('NEW')
      return bump('chat', `(${changed('state','turn_id','turn_generation','batch_owner','source','source_class')})
        AND (${before} IS NOT ${after})`)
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

function progressTriggers() {
  const triggers: string[] = []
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
        if (table === 'event_inbox') {
          const relevant = (row: string) => `(${isHumanIm(row)} AND (${row}.batch_id IS NULL OR ${row}.batch_owner=1))`
          when = 'WHEN ' + (event === 'INSERT' ? relevant('NEW') : event === 'DELETE' ? relevant('OLD')
            : relevant('NEW') + ' OR (' + relevant('OLD') + ' AND (OLD.batch_owner=1 OR NEW.batch_id IS NULL))')
        }
        const trigger = `progress_${table}_${event}`
        triggers.push(`CREATE TRIGGER ${trigger} AFTER ${event} ON ${table} ${when}
          BEGIN UPDATE progress SET version=version+1, ${domain}=${domain}+1${projectionProgress(table, event)}; END;`)
      }
    }
  }
  return triggers.join('\n')
}

const turnsTable = `CREATE TABLE turns(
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
  runPhase TEXT NOT NULL DEFAULT 'settled' CHECK(runPhase IN ('queued','running','settled')),
  admissionSeq INTEGER, secretBlocked INTEGER NOT NULL DEFAULT 0, unattended INTEGER NOT NULL DEFAULT 0,
  compaction_epoch_id TEXT, compacted_generation INTEGER,
  embedding BLOB, embeddingModel TEXT, embeddingRev INTEGER NOT NULL DEFAULT 0,
  CHECK(kind!='task' OR state='done')
);
`

const delegationsTable = `CREATE TABLE delegations(
  id TEXT PRIMARY KEY, origin TEXT UNIQUE NOT NULL, state TEXT NOT NULL
  CHECK(state IN ('Active','Paused','Completed','Cancelled')), terms TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1, lastCheckAt INTEGER, lastCheckOutcome TEXT
  CHECK(lastCheckOutcome IN ('delivered','no_change','read_failed','failed','cap_paused')),
  silentChecksCount INTEGER NOT NULL DEFAULT 0, capResetAt INTEGER,
  consecutiveReadFailures INTEGER NOT NULL DEFAULT 0, readFailedAlertEpoch INTEGER NOT NULL DEFAULT 0,
  preCapCheckAt INTEGER, preCapCheckOutcome TEXT
);`

const taskRunsTable = `CREATE TABLE task_runs(
  id TEXT PRIMARY KEY, delegation TEXT NOT NULL REFERENCES delegations(id) ON DELETE CASCADE,
  scheduledAt INTEGER NOT NULL, state TEXT NOT NULL
  CHECK(state IN ('queued','running','paused','deferred','retry','cancelled','failed','succeeded')),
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

export const V4_SCHEMA_VERSION = 4

function businessTriggers() {
  const triggers: string[] = []
  // Preserve the sole provenance of card-only versions before an edit or deletion
  // removes it. Otherwise they would become globally readable workbench documents.
  for (const [name, event] of [['edit', 'UPDATE OF artifacts'], ['delete', 'DELETE']]) {
    triggers.push(`CREATE TRIGGER preserve_artifact_source_${name} BEFORE ${event} ON turns
      WHEN OLD.artifacts!='[]' BEGIN
        UPDATE artifact_versions SET turnId=OLD.id
          WHERE turnId IS NULL AND (artifactId,version) IN (
            SELECT value->>'id',value->>'version' FROM json_each(OLD.artifacts)
          ) AND (version>1 OR (SELECT turnId FROM artifacts WHERE id=artifactId) IS NULL);
      END;`)
  }
  // A scheduled run can survive a restart and a plan edit before its first attempt.
  // Manual rows without a claim still bind on first execution.
  triggers.push(`CREATE TRIGGER attempt_started AFTER UPDATE OF state ON task_runs
    WHEN NEW.state='running' AND OLD.state NOT IN ('running','deferred') BEGIN
      INSERT INTO delegation_attempts(run,attempt,revision,state,started,schedule_version,schedule_plan)
      SELECT NEW.id,NEW.attempts,COALESCE(a.revision,NEW.claimed_revision,d.revision),
        'running',CAST(unixepoch('subsec')*1000 AS INTEGER),
        COALESCE(a.schedule_version,NEW.claimed_schedule_version,s.schedule_version,1),
        COALESCE(a.schedule_plan,NEW.claimed_schedule_plan,s.plan)
      FROM delegations d LEFT JOIN schedules s ON s.delegation=d.id
        LEFT JOIN delegation_attempts a ON a.run=NEW.id AND a.attempt=1
      WHERE d.id=NEW.delegation;
    END;`)
  triggers.push(`CREATE TRIGGER attempt_resumed AFTER UPDATE OF state ON task_runs
    WHEN OLD.state='deferred' AND NEW.state='running' BEGIN
      UPDATE delegation_attempts SET state='running',finished=NULL WHERE run=NEW.id AND attempt=NEW.attempts;
    END;`)
  triggers.push(`CREATE TRIGGER attempt_usage AFTER UPDATE OF calls ON task_runs WHEN NEW.state='running' BEGIN
      UPDATE delegation_attempts SET calls=calls+NEW.calls-OLD.calls,
        inputTokens=inputTokens+NEW.inputTokens-OLD.inputTokens, outputTokens=outputTokens+NEW.outputTokens-OLD.outputTokens,
        cacheTokens=cacheTokens+NEW.cacheTokens-OLD.cacheTokens,
        cacheReadTokens=cacheReadTokens+NEW.cacheReadTokens-OLD.cacheReadTokens,
        cacheWriteTokens=cacheWriteTokens+NEW.cacheWriteTokens-OLD.cacheWriteTokens
      WHERE run=NEW.id AND attempt=NEW.attempts;
    END;`)
  for (const [name, event] of [['insert', 'INSERT'], ['update', 'UPDATE OF files']]) {
    const trigger = `guard_turns_no_inline_base64_${name}`
    triggers.push(`CREATE TRIGGER ${trigger} BEFORE ${event} ON turns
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
    triggers.push(`CREATE TRIGGER task_delivery_${name} BEFORE ${event} ON task_runs
      WHEN NEW.turn IS NOT NULL AND NOT EXISTS(
        SELECT 1 FROM turns WHERE id=NEW.turn AND kind='task' AND topic=1 AND state='done'
      ) BEGIN
        SELECT RAISE(ABORT,'invalid delegation delivery');
      END;`)
  }
  return triggers.join('\n')
}

import { deferredSchema } from './database-deferred.js'
const schema = `
CREATE TABLE schema_meta(
  id INTEGER PRIMARY KEY CHECK(id=1), schema_version INTEGER NOT NULL
);
CREATE TABLE account(
  id INTEGER PRIMARY KEY CHECK(id=1), salt TEXT NOT NULL, hash BLOB NOT NULL, profile TEXT NOT NULL
);
CREATE TABLE sessions(digest TEXT PRIMARY KEY, expires INTEGER NOT NULL);
CREATE TABLE progress(
  version INTEGER NOT NULL,
  ${Object.keys(progressTables).map(domain => domain + ' INTEGER NOT NULL DEFAULT 0').join(', ')}
);
INSERT INTO progress(version) VALUES(0);

CREATE TABLE chat_topics(
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL CHECK(kind IN ('main','thread')),
  title TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL,
  compacted_through_rowid INTEGER NOT NULL DEFAULT 0, compaction_count INTEGER NOT NULL DEFAULT 0,
  checkpoint_summary TEXT NOT NULL DEFAULT '', checkpoint_anchors TEXT NOT NULL DEFAULT '[]',
  anchor_turn_id TEXT, anchor_prompt_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_tokens INTEGER NOT NULL DEFAULT 0, retired_media_ids TEXT NOT NULL DEFAULT '[]'
);
CREATE UNIQUE INDEX one_main_topic ON chat_topics(kind) WHERE kind='main';
CREATE INDEX topics_updated ON chat_topics(kind,updated DESC);
${turnsTable}
CREATE UNIQUE INDEX turn_admission_order ON turns(admissionSeq) WHERE admissionSeq IS NOT NULL;
CREATE TABLE turn_output(
  turn_id TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL DEFAULT 0,
  seq INTEGER NOT NULL DEFAULT 0,
  progress_json TEXT NOT NULL DEFAULT '[]',
  draft_json TEXT,
  partial TEXT
);
CREATE TABLE turn_clarifications(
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
CREATE UNIQUE INDEX pending_clarification_topic ON turn_clarifications(topic) WHERE status='pending';
CREATE INDEX turn_clarifications_parent ON turn_clarifications(parent_turn_id, parent_generation DESC);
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
CREATE TRIGGER settle_card_output AFTER UPDATE OF status ON turn_clarifications
  WHEN OLD.status!=NEW.status
  BEGIN
    UPDATE turn_output SET seq=seq+1 WHERE turn_id=NEW.parent_turn_id AND generation=NEW.parent_generation;
  END;
CREATE INDEX turns_topic_time ON turns(topic,created);
CREATE INDEX turns_compacted_active ON turns(topic,compacted);
CREATE VIRTUAL TABLE turns_fts USING fts5(turn_id UNINDEXED,question,answer,bigrams);
CREATE TABLE turn_search_bigrams(
  turn_id TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE, bigrams TEXT NOT NULL
) WITHOUT ROWID;
CREATE TRIGGER turns_fts_delete AFTER DELETE ON turns BEGIN
  DELETE FROM turns_fts WHERE rowid=OLD.rowid;
END;

CREATE TABLE attachments(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, bytes INTEGER NOT NULL,
  digest TEXT NOT NULL, created INTEGER NOT NULL, in_library INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', extracted_text TEXT
);
CREATE TABLE library_slots(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, name TEXT NOT NULL
);
CREATE INDEX library_items ON attachments(in_library,created DESC);
CREATE INDEX attachment_content ON attachments(digest,name,type);
CREATE TABLE artifact_blobs(
  id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE
);
CREATE TABLE media_uploads(
  id TEXT PRIMARY KEY, pid INTEGER NOT NULL CHECK(pid>0), bytes INTEGER NOT NULL CHECK(bytes>0)
);
CREATE TABLE memories(
  id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN ('exchange','delegation','global')),
  scopeRef TEXT, text TEXT NOT NULL, quote TEXT NOT NULL, source TEXT NOT NULL, sourceTurn TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','superseded','forgotten','expired')),
  supersedes TEXT, validFrom INTEGER NOT NULL, validUntil INTEGER, created INTEGER NOT NULL,
  forgottenTurn TEXT, expiresAt INTEGER, tier TEXT NOT NULL CHECK(tier IN ('core','episodic')),
  origin TEXT NOT NULL CHECK(origin IN ('owner','assistant_inferred','external_untrusted')),
  topicKey TEXT, supersededBy TEXT, importance INTEGER NOT NULL DEFAULT 5,
  triggers TEXT NOT NULL DEFAULT '[]', embedding BLOB, embeddingModel TEXT,
  contentRevision INTEGER NOT NULL DEFAULT 1,
  category TEXT NOT NULL DEFAULT 'other' CHECK(category IN ('travel','comms','schedule','diet','work','learning','lifestyle','device_home','other')),
  memoryKind TEXT NOT NULL DEFAULT 'durable' CHECK(memoryKind IN ('durable','ephemeral')),
  CHECK(tier != 'core' OR origin='owner')
);
CREATE INDEX memories_scope ON memories(scope,scopeRef,status);
CREATE INDEX memories_tier_status ON memories(tier,status,validFrom DESC);
CREATE UNIQUE INDEX memories_one_active_topic_key ON memories(topicKey)
  WHERE status='active' AND tier='core' AND origin='owner' AND topicKey IS NOT NULL;
CREATE VIRTUAL TABLE memories_fts USING fts5(memory_id UNINDEXED,text,triggers_text,bigrams);
CREATE TABLE memory_suppressions(
  id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, reason TEXT NOT NULL, createdAt INTEGER NOT NULL
);
CREATE INDEX suppression_fingerprint ON memory_suppressions(fingerprint);

${delegationsTable}
CREATE TABLE delegation_revisions(
  delegation TEXT NOT NULL REFERENCES delegations(id) ON DELETE CASCADE, revision INTEGER NOT NULL,
  terms TEXT NOT NULL, created INTEGER NOT NULL, tainted INTEGER NOT NULL DEFAULT 0,
  initialObservation TEXT, initialObservationTainted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(delegation,revision)
);
CREATE TABLE schedules(
  delegation TEXT PRIMARY KEY REFERENCES delegations(id) ON DELETE CASCADE, revision INTEGER NOT NULL,
  status TEXT NOT NULL, plan TEXT NOT NULL, nextRun INTEGER, lastRun INTEGER, missed INTEGER NOT NULL DEFAULT 0,
  schedule_version INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY(delegation,revision) REFERENCES delegation_revisions(delegation,revision)
);
CREATE INDEX schedules_due ON schedules(status,nextRun);
${taskRunsTable}
CREATE TRIGGER keep_delegation_on_main BEFORE UPDATE OF topic,kind ON turns
WHEN (NEW.topic!=1 OR NEW.kind!='task') AND EXISTS(SELECT 1 FROM task_runs WHERE turn=OLD.id)
BEGIN SELECT RAISE(ABORT,'invalid delegation topic'); END;
CREATE UNIQUE INDEX task_runs_turn ON task_runs(turn);
CREATE TABLE delegation_attempts(
  run TEXT NOT NULL REFERENCES task_runs(id) ON DELETE CASCADE, attempt INTEGER NOT NULL,
  revision INTEGER NOT NULL, state TEXT NOT NULL, started INTEGER NOT NULL, finished INTEGER,
  error TEXT, calls INTEGER NOT NULL DEFAULT 0, inputTokens INTEGER NOT NULL DEFAULT 0,
  outputTokens INTEGER NOT NULL DEFAULT 0, cacheTokens INTEGER NOT NULL DEFAULT 0,
  cacheReadTokens INTEGER NOT NULL DEFAULT 0, cacheWriteTokens INTEGER NOT NULL DEFAULT 0,
  tool_trace TEXT NOT NULL DEFAULT '[]', schedule_version INTEGER NOT NULL DEFAULT 1,
  schedule_plan TEXT, PRIMARY KEY(run,attempt)
);
CREATE TRIGGER attempt_finished AFTER UPDATE OF state ON task_runs
WHEN OLD.state='running' AND NEW.state!='running' BEGIN
  UPDATE delegation_attempts SET state=NEW.state,error=NEW.lastError,
    finished=COALESCE(NEW.finished,CAST(unixepoch('subsec')*1000 AS INTEGER))
  WHERE run=NEW.id AND attempt=NEW.attempts;
END;

CREATE TABLE timers(
  id TEXT PRIMARY KEY,
  topic INTEGER NOT NULL REFERENCES chat_topics(id) ON DELETE CASCADE,
  origin_kind TEXT NOT NULL DEFAULT 'chat' CHECK(origin_kind IN ('chat','delegation','timer')),
  origin_turn_id TEXT REFERENCES turns(id) ON DELETE SET NULL,
  origin_delegation_id TEXT REFERENCES delegations(id) ON DELETE CASCADE,
  parent_timer_id TEXT REFERENCES timers(id) ON DELETE SET NULL,
  root_origin_id TEXT,
  origin_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  chain_depth INTEGER NOT NULL DEFAULT 0 CHECK(chain_depth BETWEEN 0 AND 3),
  origin_generation INTEGER NOT NULL DEFAULT 0,
  effect_index INTEGER NOT NULL DEFAULT 0 CHECK(effect_index>=0),
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'check' CHECK(mode IN ('remind','check')),
  fire_at INTEGER NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','deferred','retry','done','cancelled','failed')),
  tainted INTEGER NOT NULL CHECK(tainted IN (0,1)),
  memory_disabled INTEGER NOT NULL CHECK(memory_disabled IN (0,1)),
  on_time INTEGER NOT NULL DEFAULT 0 CHECK(on_time IN (0,1)),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),
  retry_at INTEGER NOT NULL DEFAULT 0 CHECK(retry_at>=0),
  result_turn_id TEXT REFERENCES turns(id) ON DELETE SET NULL,
  last_error TEXT,
  calls INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  fired_at INTEGER,
  finished_at INTEGER,
  CHECK(origin_kind != 'delegation' OR (origin_delegation_id IS NOT NULL AND chain_depth >= 1)),
  CHECK(origin_kind != 'timer' OR chain_depth >= 1)
);
CREATE INDEX timers_due ON timers(status,fire_at) WHERE status='pending';
CREATE INDEX timers_retry ON timers(status,retry_at) WHERE status='retry';
CREATE INDEX timers_topic ON timers(topic,status,fire_at);
CREATE UNIQUE INDEX timers_turn_effect ON timers(origin_turn_id,origin_generation,effect_index) WHERE origin_turn_id IS NOT NULL AND status!='cancelled';
CREATE UNIQUE INDEX timers_run_effect ON timers(origin_run_id,effect_index) WHERE origin_run_id IS NOT NULL AND status!='cancelled';
CREATE INDEX timers_origin_delegation ON timers(origin_delegation_id,status) WHERE origin_delegation_id IS NOT NULL;
CREATE INDEX timers_root_origin ON timers(root_origin_id,status) WHERE root_origin_id IS NOT NULL;
CREATE UNIQUE INDEX timers_result_turn ON timers(result_turn_id) WHERE result_turn_id IS NOT NULL;

CREATE TRIGGER timer_delivery_insert BEFORE INSERT ON timers
WHEN NEW.result_turn_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM turns WHERE id=NEW.result_turn_id AND kind='task' AND topic=NEW.topic AND state='done')
BEGIN SELECT RAISE(ABORT,'invalid timer delivery'); END;
CREATE TRIGGER timer_delivery_update BEFORE UPDATE OF result_turn_id,topic ON timers
WHEN NEW.result_turn_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM turns WHERE id=NEW.result_turn_id AND kind='task' AND topic=NEW.topic AND state='done')
BEGIN SELECT RAISE(ABORT,'invalid timer delivery'); END;
CREATE TRIGGER keep_timer_on_topic BEFORE UPDATE OF topic,kind ON turns
WHEN EXISTS(SELECT 1 FROM timers WHERE result_turn_id=OLD.id AND (topic!=NEW.topic OR NEW.kind!='task'))
BEGIN SELECT RAISE(ABORT,'invalid timer topic'); END;

${outboxSchema}
CREATE TABLE artifacts(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('markdown','image','data','file')),
  title TEXT NOT NULL, currentVersion INTEGER NOT NULL, turnId TEXT, delegationId TEXT,
  createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL
);
CREATE TABLE artifact_versions(
  id TEXT PRIMARY KEY, artifactId TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  version INTEGER NOT NULL, mimeType TEXT NOT NULL, content TEXT, attachmentId TEXT REFERENCES attachments(id),
  size INTEGER NOT NULL, digest TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '',
  turnId TEXT, delegationId TEXT, createdAt INTEGER NOT NULL, title TEXT,
  turnGeneration INTEGER NOT NULL DEFAULT 0, priorTurnRowid INTEGER NOT NULL DEFAULT 0, UNIQUE(artifactId,version)
);
CREATE TABLE turn_effect_receipts(
  turnId TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
  effectKey TEXT NOT NULL, occurrence INTEGER NOT NULL CHECK(occurrence>=0),
  kind TEXT NOT NULL CHECK(kind IN ('create_artifact','update_artifact')),
  generation INTEGER NOT NULL, artifactId TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  versionId TEXT NOT NULL REFERENCES artifact_versions(id) ON DELETE CASCADE,
  digest TEXT NOT NULL, tainted INTEGER NOT NULL,
  PRIMARY KEY(turnId,effectKey,occurrence)
);
CREATE INDEX turn_effect_artifact ON turn_effect_receipts(artifactId);
CREATE INDEX turn_effect_version ON turn_effect_receipts(versionId);
CREATE TABLE artifact_followups(
  id TEXT PRIMARY KEY, artifactId TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
  version INTEGER NOT NULL, selection TEXT NOT NULL DEFAULT '', question TEXT NOT NULL,
  answer TEXT NOT NULL, createdAt INTEGER NOT NULL
);
CREATE INDEX artifact_blob ON artifact_versions(attachmentId);
CREATE INDEX artifact_versions_turn ON artifact_versions(turnId);
CREATE INDEX artifacts_updated ON artifacts(updatedAt DESC);
CREATE INDEX artifacts_turn ON artifacts(turnId);
CREATE INDEX artifacts_delegation ON artifacts(delegationId);
CREATE INDEX artifact_followups_artifact ON artifact_followups(artifactId,createdAt);
CREATE TABLE sandbox_runs(
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, containerId TEXT, stagingDir TEXT NOT NULL,
  pid INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('starting','active','stopped')),
  created INTEGER NOT NULL, lastUsed INTEGER NOT NULL
);
CREATE TABLE sandbox_completions(
  turnId TEXT PRIMARY KEY, topic INTEGER NOT NULL REFERENCES chat_topics(id) ON DELETE CASCADE,
  payload TEXT NOT NULL CHECK(json_valid(payload))
);
CREATE TABLE browser_sites(
  siteKey TEXT PRIMARY KEY, label TEXT NOT NULL, domain TEXT NOT NULL, url TEXT NOT NULL,
  preset INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'needs_login'
  CHECK(status IN ('logged_in','needs_login','verification_required')), pendingReminder INTEGER NOT NULL DEFAULT 0,
  pendingReason TEXT, cookieCount INTEGER NOT NULL DEFAULT 0, lastCheckedAt INTEGER, updatedAt INTEGER NOT NULL
);
CREATE INDEX browser_sites_domain ON browser_sites(domain);
CREATE TABLE event_inbox(
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
  topic INTEGER NOT NULL DEFAULT 1 REFERENCES chat_topics(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK(source IN ('web','feishu','telegram','timer','delegation','sandbox','deferred_resume')),
  source_class TEXT NOT NULL CHECK(source_class IN ('human','timer','system')),
  external_id TEXT NOT NULL, dedupe_key TEXT UNIQUE NOT NULL,
  sender_id TEXT NOT NULL DEFAULT '', chat_id TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','claimed','done','failed','cancelled')),
  available_at INTEGER NOT NULL, created_at INTEGER NOT NULL, claimed_at INTEGER, finished_at INTEGER,
  batch_id TEXT, batch_owner INTEGER NOT NULL DEFAULT 0 CHECK(batch_owner IN (0,1)),
  turn_id TEXT REFERENCES turns(id) ON DELETE SET NULL, turn_generation INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0, last_error TEXT
);
CREATE UNIQUE INDEX event_inbox_batch_owner ON event_inbox(batch_id) WHERE batch_owner=1 AND batch_id IS NOT NULL;
CREATE UNIQUE INDEX event_inbox_turn_owner ON event_inbox(turn_id) WHERE batch_owner=1 AND turn_id IS NOT NULL;
CREATE INDEX event_inbox_ready ON event_inbox(state,topic,seq);
CREATE INDEX event_inbox_batch ON event_inbox(batch_id) WHERE batch_id IS NOT NULL;
CREATE INDEX event_inbox_turn ON event_inbox(turn_id) WHERE turn_id IS NOT NULL;
CREATE TRIGGER freeze_inbox_batch BEFORE UPDATE OF seq,id,batch_id,source,source_class,topic,sender_id,chat_id,external_id,dedupe_key
ON event_inbox WHEN OLD.batch_id IS NOT NULL AND
  (NEW.seq,NEW.id,NEW.batch_id,NEW.source,NEW.source_class,NEW.topic,NEW.sender_id,NEW.chat_id,NEW.external_id,NEW.dedupe_key)
  IS NOT (OLD.seq,OLD.id,OLD.batch_id,OLD.source,OLD.source_class,OLD.topic,OLD.sender_id,OLD.chat_id,OLD.external_id,OLD.dedupe_key)
BEGIN SELECT RAISE(ABORT,'sealed inbox batch'); END;
CREATE TRIGGER cancel_delegation_inbox_on_delete AFTER DELETE ON delegations BEGIN
  UPDATE event_inbox SET state='cancelled', finished_at=CAST(unixepoch('subsec')*1000 AS INTEGER)
    WHERE source='delegation' AND external_id=OLD.id AND state='pending';
END;
CREATE TRIGGER cancel_timer_inbox_on_delete AFTER DELETE ON timers BEGIN
  UPDATE event_inbox SET state='cancelled', finished_at=CAST(unixepoch('subsec')*1000 AS INTEGER)
    WHERE source='timer' AND external_id=OLD.id AND state='pending';
END;
CREATE TABLE runs(
  id TEXT PRIMARY KEY, topic INTEGER NOT NULL REFERENCES chat_topics(id) ON DELETE CASCADE,
  turn_id TEXT REFERENCES turns(id) ON DELETE SET NULL, generation INTEGER,
  delegation_id TEXT REFERENCES delegations(id) ON DELETE CASCADE,
  task_run_id TEXT REFERENCES task_runs(id) ON DELETE CASCADE, attempt INTEGER,
  timer_id TEXT REFERENCES timers(id) ON DELETE CASCADE,
  trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('web','feishu','telegram','timer','delegation','sandbox','deferred_resume')),
  state TEXT NOT NULL CHECK(state IN ('running','delivered','silent','deferred','failed','cancelled')),
  started_at INTEGER NOT NULL, finished_at INTEGER, frozen_prefix_hash TEXT, error TEXT,
  CHECK(NOT (task_run_id IS NOT NULL AND timer_id IS NOT NULL)),
  CHECK(timer_id IS NULL OR (attempt IS NOT NULL AND attempt>=1))
);
CREATE UNIQUE INDEX runs_timer ON runs(timer_id,attempt) WHERE timer_id IS NOT NULL;
CREATE UNIQUE INDEX runs_foreground ON runs(turn_id,generation) WHERE turn_id IS NOT NULL AND task_run_id IS NULL AND timer_id IS NULL;
CREATE UNIQUE INDEX runs_background ON runs(task_run_id,attempt) WHERE task_run_id IS NOT NULL;
CREATE INDEX runs_topic ON runs(topic);
CREATE INDEX runs_delegation ON runs(delegation_id);
CREATE TABLE session_events(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  topic INTEGER NOT NULL REFERENCES chat_topics(id) ON DELETE CASCADE,
  run_id TEXT REFERENCES runs(id) ON DELETE CASCADE, turn_id TEXT, generation INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL CHECK(kind IN ('user_message','assistant_thinking','assistant_tool_call','tool_result',
    'assistant_final','deferred_wait','deferred_resolved','run_checkpoint','run_error','system_notice')),
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  tainted INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE INDEX session_events_topic ON session_events(topic,seq);
CREATE INDEX session_events_turn ON session_events(turn_id,generation);
CREATE INDEX session_events_run ON session_events(run_id,seq);
CREATE TRIGGER immutable_session_events BEFORE UPDATE ON session_events BEGIN
  SELECT RAISE(ABORT, 'session_events is append-only');
END;
-- Parent records have already disappeared when a foreign-key cascade deletes its children.
CREATE TRIGGER protect_session_history BEFORE DELETE ON session_events
WHEN EXISTS(SELECT 1 FROM chat_topics WHERE id=OLD.topic)
  AND (OLD.run_id IS NULL OR EXISTS(SELECT 1 FROM runs WHERE id=OLD.run_id))
  AND (OLD.turn_id IS NULL OR EXISTS(SELECT 1 FROM turns WHERE id=OLD.turn_id))
BEGIN SELECT RAISE(ABORT, 'session_events is append-only'); END;
CREATE TRIGGER guard_session_events BEFORE INSERT ON session_events BEGIN
  SELECT RAISE(ABORT, 'session_events is append-only') WHERE EXISTS (SELECT 1 FROM session_events WHERE seq=NEW.seq);
  SELECT RAISE(ABORT, 'inline binary or oversized session event') WHERE
    octet_length(NEW.payload_json)>524288 OR EXISTS (
      SELECT 1 FROM json_tree(NEW.payload_json)
        WHERE (type='text' AND (instr(lower(atom),'data:image/') OR instr(lower(atom),'data:audio/')
          OR instr(lower(atom),'data:video/')))
          OR instr(lower(key),'data:image/') OR instr(lower(key),'data:audio/') OR instr(lower(key),'data:video/')
          OR (lower(key) IN ('base64','jpeg') AND octet_length(value)>128)
    );
END;
CREATE TRIGGER purge_turn_history BEFORE DELETE ON turns BEGIN
  DELETE FROM runs WHERE turn_id=OLD.id;
  DELETE FROM event_inbox WHERE turn_id=OLD.id;
END;
CREATE TRIGGER purge_turn_events AFTER DELETE ON turns BEGIN
  DELETE FROM session_events WHERE turn_id=OLD.id;
END;
-- Task control, cap pauses and recovery can all interrupt an attempt outside its runner.
CREATE TRIGGER interrupt_task_run AFTER UPDATE OF state ON task_runs
WHEN OLD.state='running' AND NEW.state IN ('paused','cancelled','retry','failed')
  AND EXISTS (SELECT 1 FROM runs WHERE task_run_id=OLD.id AND attempt=OLD.attempts AND state='running') BEGIN
  INSERT INTO session_events(topic,run_id,kind,payload_json,created_at)
    SELECT topic,id,'run_error',json_object('reason',NEW.state),COALESCE(NEW.finished,CAST(unixepoch('subsec')*1000 AS INTEGER))
    FROM runs WHERE task_run_id=OLD.id AND attempt=OLD.attempts AND state='running';
  SELECT RAISE(ABORT,'missing task event') WHERE changes()!=1;
  UPDATE runs SET state=CASE WHEN NEW.state IN ('paused','cancelled') THEN 'cancelled' ELSE 'failed' END,
    error=NEW.state,finished_at=COALESCE(NEW.finished,CAST(unixepoch('subsec')*1000 AS INTEGER))
    WHERE task_run_id=OLD.id AND attempt=OLD.attempts AND state='running';
  SELECT RAISE(ABORT,'missing task settlement') WHERE changes()!=1;
END;
CREATE TRIGGER interrupt_timer_run AFTER UPDATE OF status ON timers
WHEN OLD.status='running' AND NEW.status IN ('cancelled','retry','failed')
  AND EXISTS (SELECT 1 FROM runs WHERE timer_id=OLD.id AND attempt=OLD.attempts AND state='running') BEGIN
  INSERT INTO session_events(topic,run_id,kind,payload_json,created_at)
    SELECT topic,id,'run_error',json_object('reason',NEW.status),COALESCE(NEW.finished_at,CAST(unixepoch('subsec')*1000 AS INTEGER))
    FROM runs WHERE timer_id=OLD.id AND attempt=OLD.attempts AND state='running';
  SELECT RAISE(ABORT,'missing timer event') WHERE changes()!=1;
  UPDATE runs SET state=CASE WHEN NEW.status='cancelled' THEN 'cancelled' ELSE 'failed' END,
    error=NEW.status,finished_at=COALESCE(NEW.finished_at,CAST(unixepoch('subsec')*1000 AS INTEGER))
    WHERE timer_id=OLD.id AND attempt=OLD.attempts AND state='running';
  SELECT RAISE(ABORT,'missing timer settlement') WHERE changes()!=1;
END;
${memoryStateSchema}
${contextMemorySchema}
CREATE TABLE channel_cursors(channel TEXT PRIMARY KEY, cursor TEXT NOT NULL, updatedAt INTEGER NOT NULL);
${deferredSchema}
${businessTriggers()}
`
const progressSchema = progressTriggers()

const RETIRED_V1_TABLES = new Set([
  'notification_queue',
  'channel_outbox',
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

class IncompatibleDatabaseError extends Error {
  readonly resettable: boolean
  constructor(message: string, resettable: boolean) {
    super(message)
    this.resettable = resettable
  }
}

function removeIncompatibleDatabaseFiles(home: string) {
  for (const rel of [
    'aide.sqlite',
    'aide.sqlite-wal',
    'aide.sqlite-shm',
    'aide.sqlite-journal',
    join('cache', 'retrieval'),
    'deferred-blobs',
  ]) {
    rmSync(join(home, rel), { recursive: true, force: true })
  }
}

// Compare the canonical DDL before any CREATE. This includes column defaults, CHECKs,
// foreign-key actions and partial-index predicates, not just the names of the tables.
function assertCompatibleDatabase(db: Database.Database, home: string, verifyExisting: boolean) {
  const objects = db.prepare<[], { name: string; type: string; sql: string }>(
    "SELECT name,type,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").all()
  const tables = new Set(objects.filter(o => o.type === 'table').map(o => o.name))
  const reject = (reason: string, resettable = true): never => {
    throw new IncompatibleDatabaseError(
      `${reason}（${join(home, 'aide.sqlite')}）。`,
      resettable,
    )
  }
  if (db.pragma('user_version', { simple: true }) !== 0) reject('不兼容的旧版或未知数据库头版本', true)
  if (!tables.size && !verifyExisting && !objects.length) return true
  for (const name of tables) {
    if (RETIRED_V1_TABLES.has(name.toLowerCase()) || name.toLowerCase() === 'channel_inbound_dedup')
      reject(`检测到遗留数据表「${name}」`, true)
  }
  if (!tables.has('schema_meta')) reject('数据库缺少核心表 schema_meta', true)
  const version = db.prepare('SELECT schema_version FROM schema_meta WHERE id=1').pluck().get()
  if (typeof version === 'number' && version > V4_SCHEMA_VERSION)
    reject('数据库版本高于当前 Aide v4 支持的版本', false)
  if (version !== V4_SCHEMA_VERSION)
    reject('不兼容的旧版数据库或元数据损坏，需要 v4', true)
  const definitions = new Map(objects.map(o => [o.name, o.sql]))
  const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim()
  // Each top-level statement starts at column zero. Trigger bodies stay in their CREATE block.
  for (const statement of (schema + progressSchema).split(/^(?=CREATE |INSERT |--)/m)) {
    const name = /^CREATE (?:UNIQUE |VIRTUAL )?(?:TABLE|INDEX|TRIGGER) (\w+)/.exec(statement)?.[1]
    if (!name) continue
    const actual = definitions.get(name)
    if (!actual || normalize(actual) !== normalize(statement.trim().slice(0, -1)))
      reject(`数据库缺少核心表、字段或约束，或结构损坏「${name}」`, true)
  }
  if (verifyExisting && db.pragma('foreign_key_check', { simple: true }) !== undefined) reject('数据库外键检查失败', false)
  return false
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

function initializeDatabase(db: Database.Database, fresh: boolean) {
  db.pragma('journal_mode = WAL')
  db.pragma('synchronous = NORMAL')
  db.pragma('busy_timeout = 5000')
  db.transaction(() => {
    if (fresh) {
      db.exec(schema)
      db.prepare('INSERT INTO schema_meta(id,schema_version) VALUES(1,?)').run(V4_SCHEMA_VERSION)
      const now = Date.now()
      db.prepare("INSERT INTO chat_topics(id,kind,title,created,updated) VALUES(?,'main','主对话',?,?)")
        .run(MAIN_TOPIC_ID, now, now)
      const seed = db.prepare(
        'INSERT INTO browser_sites(siteKey,label,domain,url,preset,updatedAt) VALUES(?,?,?,?,1,?)',
      )
      for (const [key, label, domain, url] of [
        ['xiaohongshu', '小红书', 'xiaohongshu.com', 'https://www.xiaohongshu.com'],
        ['bilibili', 'Bilibili', 'bilibili.com', 'https://www.bilibili.com'],
        ['zhihu', '知乎', 'zhihu.com', 'https://www.zhihu.com'],
        ['github', 'GitHub', 'github.com', 'https://github.com'],
      ]) seed.run(key, label, domain, url, now)
      db.exec(progressSchema)
    }
    installTurnSearchIndex(db)
    reconcileMemorySearchIndex(db)
  }).immediate()
}

export function openDatabase(home: string, { verifyExisting = false } = {}): Database.Database {
  if (!verifyExisting) mkdirSync(home, { recursive: true, mode: 0o700 })
  const path = join(home, 'aide.sqlite')
  let db = new AideDatabase(path, { fileMustExist: verifyExisting })
  try {
    db.function('cjk_bigrams', { deterministic: true }, cjkBigrams)
    let fresh: boolean
    try {
      fresh = assertCompatibleDatabase(db, home, verifyExisting)
    } catch (error) {
      if (verifyExisting || !(error instanceof IncompatibleDatabaseError) || !error.resettable) throw error
      db.close()
      console.warn(`[aide] ${error.message}已保留 *.secret，自动删除不兼容旧库并按 Schema v4 重建。`)
      removeIncompatibleDatabaseFiles(home)
      db = new AideDatabase(path)
      db.function('cjk_bigrams', { deterministic: true }, cjkBigrams)
      fresh = assertCompatibleDatabase(db, home, false)
    }
    initializeDatabase(db, fresh)
    return db
  } catch (error) {
    if (db.open) db.close()
    throw error
  }
}
