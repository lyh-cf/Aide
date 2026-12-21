import Database from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { cjkBigrams } from './keywords.js'

export function openDatabase(home: string): Database.Database {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const db = new Database(join(home, 'aide.sqlite'))
  db.transaction(() => {
    if (db.pragma('user_version', { simple: true }) === 0)
      db.exec(`
      CREATE TABLE account(id INTEGER PRIMARY KEY CHECK(id=1),salt TEXT NOT NULL,hash BLOB NOT NULL,profile TEXT NOT NULL);
      PRAGMA user_version=1;
    `)
    if (db.pragma('user_version', { simple: true }) === 1)
      db.exec(`
      CREATE TABLE turns(id TEXT PRIMARY KEY,question TEXT NOT NULL,answer TEXT NOT NULL DEFAULT '',state TEXT NOT NULL);
      PRAGMA user_version=2;
    `)
    if (db.pragma('user_version', { simple: true }) === 2)
      db.exec(`
      ALTER TABLE turns ADD COLUMN topic INTEGER NOT NULL DEFAULT 1;
      CREATE TABLE current_topic(id INTEGER PRIMARY KEY CHECK(id=1),topic INTEGER NOT NULL);
      INSERT INTO current_topic VALUES(1,1);
      PRAGMA user_version=3;
    `)
    if (db.pragma('user_version', { simple: true }) === 3)
      db.exec(`
      ALTER TABLE turns ADD COLUMN kind TEXT NOT NULL DEFAULT 'chat';
      CREATE TABLE delegations(id TEXT PRIMARY KEY,origin TEXT UNIQUE NOT NULL REFERENCES turns(id),state TEXT NOT NULL,terms TEXT NOT NULL);
      PRAGMA user_version=4;
    `)
    if (db.pragma('user_version', { simple: true }) === 4)
      db.exec(`
      ALTER TABLE delegations ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE agreements(delegation TEXT REFERENCES delegations(id), revision INTEGER, terms TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(delegation,revision));
      CREATE TABLE schedules(delegation TEXT PRIMARY KEY REFERENCES delegations(id), revision INTEGER NOT NULL, status TEXT NOT NULL, FOREIGN KEY(delegation,revision) REFERENCES agreements(delegation,revision));
      PRAGMA user_version=5;
    `)
    if (db.pragma('user_version', { simple: true }) === 5)
      db.exec(`
      CREATE TABLE grants(id TEXT PRIMARY KEY,delegation TEXT NOT NULL REFERENCES delegations(id),scope TEXT NOT NULL,label TEXT NOT NULL,recipient TEXT,revoked INTEGER,run TEXT);
      CREATE TABLE sources(grantId TEXT REFERENCES grants(id),name TEXT NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(grantId,name));
      PRAGMA user_version=6;
    `)
    if (db.pragma('user_version', { simple: true }) === 6)
      db.exec(`
      CREATE TABLE runs(id TEXT PRIMARY KEY,delegation TEXT NOT NULL,revision INTEGER NOT NULL,state TEXT NOT NULL DEFAULT 'queued',
        attempt TEXT,gap TEXT, reserved INTEGER NOT NULL DEFAULT 0, draft TEXT, created INTEGER NOT NULL,
        FOREIGN KEY(delegation,revision) REFERENCES agreements(delegation,revision));
      CREATE UNIQUE INDEX one_live_run ON runs(delegation) WHERE state NOT IN ('succeeded','cancelled','failed');
      INSERT INTO runs(id,delegation,revision,created) SELECT lower(hex(randomblob(16))),delegation,revision,unixepoch()*1000 FROM schedules;
      PRAGMA user_version=7;
    `)
    if (db.pragma('user_version', { simple: true }) === 7)
      db.exec(`
      CREATE TABLE run_events(seq INTEGER PRIMARY KEY,run TEXT NOT NULL REFERENCES runs(id),attempt TEXT NOT NULL,kind TEXT NOT NULL,payload TEXT NOT NULL,at INTEGER NOT NULL);
      CREATE INDEX events_run ON run_events(run,seq);
      PRAGMA user_version=8;
    `)
    if (db.pragma('user_version', { simple: true }) === 8)
      db.exec(`
      ALTER TABLE runs ADD COLUMN selected TEXT;
      PRAGMA user_version=9;
    `)
    if (db.pragma('user_version', { simple: true }) === 9) {
      db.exec(
        'CREATE TABLE progress(version INTEGER NOT NULL); INSERT INTO progress VALUES(0)',
      )
      for (const table of ['delegations', 'grants', 'runs', 'run_events']) {
        for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
          db.exec(`CREATE TRIGGER progress_${table}_${event} AFTER ${event} ON ${table}
            BEGIN UPDATE progress SET version=version+1; END`)
        }
      }
      db.pragma('user_version=10')
    }
    if (db.pragma('user_version', { simple: true }) === 10)
      db.exec(`ALTER TABLE runs ADD COLUMN report TEXT;
               ALTER TABLE runs ADD COLUMN digest TEXT;
               PRAGMA user_version=11;`)
    if (db.pragma('user_version', { simple: true }) === 11)
      db.exec(`
      ALTER TABLE runs ADD COLUMN acceptance TEXT;
      CREATE TABLE notifications(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        delegation TEXT NOT NULL REFERENCES delegations(id),
        run TEXT NOT NULL REFERENCES runs(id),
        kind TEXT NOT NULL CHECK(kind IN ('complete','partial','needs_decision')),
        text TEXT NOT NULL,
        created INTEGER NOT NULL,
        UNIQUE(run,kind)
      );
      CREATE TRIGGER progress_notifications_INSERT AFTER INSERT ON notifications
        BEGIN UPDATE progress SET version=version+1; END;
      PRAGMA user_version=12;
    `)
    if (db.pragma('user_version', { simple: true }) === 12)
      db.exec(`
      ALTER TABLE runs ADD COLUMN control TEXT CHECK(control IN ('pause','resume','cancel','stop_future') OR control IS NULL);
      CREATE INDEX controls_run ON runs(control) WHERE control IS NOT NULL;
      PRAGMA user_version=13;
    `)
    if (db.pragma('user_version', { simple: true }) === 13)
      db.exec(`
      CREATE TABLE revisions(
        id TEXT PRIMARY KEY,
        delegation TEXT NOT NULL REFERENCES delegations(id),
        baseRevision INTEGER NOT NULL,
        terms TEXT NOT NULL,
        created INTEGER NOT NULL,
        requiresConfirmation INTEGER NOT NULL,
        confirmedAt INTEGER,
        appliedAt INTEGER,
        abandonedAt INTEGER
      );
      CREATE UNIQUE INDEX one_pending_revision ON revisions(delegation)
        WHERE appliedAt IS NULL AND abandonedAt IS NULL;
      CREATE INDEX revisions_delegation ON revisions(delegation,created);
      CREATE TRIGGER progress_revisions_INSERT AFTER INSERT ON revisions
        BEGIN UPDATE progress SET version=version+1; END;
      CREATE TRIGGER progress_revisions_UPDATE AFTER UPDATE ON revisions
        BEGIN UPDATE progress SET version=version+1; END;
      CREATE TRIGGER progress_revisions_DELETE AFTER DELETE ON revisions
        BEGIN UPDATE progress SET version=version+1; END;
      PRAGMA user_version=14;
    `)
    if (db.pragma('user_version', { simple: true }) === 14)
      db.exec(`
      CREATE TABLE decisions(
        id TEXT PRIMARY KEY,
        delegation TEXT NOT NULL REFERENCES delegations(id),
        run TEXT NOT NULL REFERENCES runs(id),
        reason TEXT NOT NULL,
        needed TEXT NOT NULL,
        options TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','resolved','superseded')),
        resolution TEXT,
        created INTEGER NOT NULL,
        resolvedAt INTEGER
      );
      CREATE UNIQUE INDEX one_pending_decision ON decisions(run) WHERE status='pending';
      CREATE INDEX decisions_run ON decisions(run,created);
      CREATE TRIGGER progress_decisions_INSERT AFTER INSERT ON decisions
        BEGIN UPDATE progress SET version=version+1; END;
      CREATE TRIGGER progress_decisions_UPDATE AFTER UPDATE ON decisions
        BEGIN UPDATE progress SET version=version+1; END;
      CREATE TRIGGER progress_decisions_DELETE AFTER DELETE ON decisions
        BEGIN UPDATE progress SET version=version+1; END;
      PRAGMA user_version=15;
    `)
    if (db.pragma('user_version', { simple: true }) === 15)
      db.exec(`
      ALTER TABLE runs ADD COLUMN actual INTEGER;
      ALTER TABLE runs ADD COLUMN retries INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE runs ADD COLUMN retryAt INTEGER;
      ALTER TABLE runs ADD COLUMN lastError TEXT;
      PRAGMA user_version=16;
    `)
    if (db.pragma('user_version', { simple: true }) === 16)
      db.exec(`
      CREATE TABLE report_followups(
        id TEXT PRIMARY KEY,
        delegation TEXT NOT NULL REFERENCES delegations(id),
        report TEXT NOT NULL,
        selection TEXT NOT NULL,
        question TEXT NOT NULL,
        answer TEXT NOT NULL,
        created INTEGER NOT NULL
      );
      CREATE TABLE rework_requests(
        id TEXT PRIMARY KEY,
        delegation TEXT NOT NULL REFERENCES delegations(id),
        previous TEXT NOT NULL,
        selection TEXT NOT NULL,
        instruction TEXT NOT NULL,
        run TEXT NOT NULL REFERENCES runs(id),
        created INTEGER NOT NULL
      );
      CREATE TRIGGER progress_rework_INSERT AFTER INSERT ON rework_requests
        BEGIN UPDATE progress SET version=version+1; END;
      PRAGMA user_version=17;
    `)
    if (db.pragma('user_version', { simple: true }) === 17)
      db.exec(`
      CREATE TABLE materials(id TEXT PRIMARY KEY,name TEXT NOT NULL,created INTEGER NOT NULL);
      CREATE TABLE material_versions(
        id TEXT PRIMARY KEY,
        material TEXT NOT NULL REFERENCES materials(id),
        version INTEGER NOT NULL,
        digest TEXT NOT NULL,
        source TEXT NOT NULL,
        purpose TEXT NOT NULL,
        allowModel INTEGER NOT NULL,
        revoked INTEGER,
        created INTEGER NOT NULL,
        UNIQUE(material,version)
      );
      CREATE TABLE material_references(
        id TEXT PRIMARY KEY,
        delegation TEXT NOT NULL REFERENCES delegations(id),
        material TEXT NOT NULL REFERENCES materials(id),
        mode TEXT NOT NULL CHECK(mode IN ('dynamic','fixed')),
        fixedVersion TEXT,
        created INTEGER NOT NULL
      );
      CREATE TABLE material_run_snapshots(
        reference TEXT NOT NULL REFERENCES material_references(id),
        run TEXT NOT NULL,
        version TEXT NOT NULL REFERENCES material_versions(id),
        resolvedAt INTEGER NOT NULL,
        PRIMARY KEY(reference,run)
      );
      CREATE TRIGGER progress_materials_INSERT AFTER INSERT ON materials
        BEGIN UPDATE progress SET version=version+1; END;
      CREATE TRIGGER progress_material_versions_INSERT AFTER INSERT ON material_versions
        BEGIN UPDATE progress SET version=version+1; END;
      CREATE TRIGGER progress_material_versions_UPDATE AFTER UPDATE ON material_versions
        BEGIN UPDATE progress SET version=version+1; END;
      CREATE TRIGGER progress_material_references_INSERT AFTER INSERT ON material_references
        BEGIN UPDATE progress SET version=version+1; END;
      PRAGMA user_version=18;
    `)
    if (db.pragma('user_version', { simple: true }) === 18)
      db.exec(`
      CREATE TABLE memories(
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL CHECK(scope IN ('exchange','delegation','global')),
        scopeRef TEXT,
        text TEXT NOT NULL,
        quote TEXT NOT NULL,
        source TEXT NOT NULL,
        sourceTurn TEXT,
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','superseded','forgotten')),
        supersedes TEXT,
        validFrom INTEGER NOT NULL,
        validUntil INTEGER,
        created INTEGER NOT NULL
      );
      CREATE INDEX memories_scope ON memories(scope,scopeRef,status);
      CREATE TRIGGER progress_memories_INSERT AFTER INSERT ON memories
        BEGIN UPDATE progress SET version=version+1; END;
      CREATE TRIGGER progress_memories_UPDATE AFTER UPDATE ON memories
        BEGIN UPDATE progress SET version=version+1; END;
      PRAGMA user_version=19;
    `)
    if (db.pragma('user_version', { simple: true }) === 19)
      db.exec(`
      ALTER TABLE turns ADD COLUMN memoryDisabled INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE memories ADD COLUMN materialVersion TEXT;
      CREATE TABLE memory_suppressions(
        id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        reason TEXT NOT NULL,
        createdAt INTEGER NOT NULL
      );
      PRAGMA user_version=20;
    `)
    if (db.pragma('user_version', { simple: true }) === 20)
      db.exec(`
      CREATE INDEX memory_suppressions_fingerprint ON memory_suppressions(fingerprint);
      CREATE TRIGGER progress_memories_DELETE AFTER DELETE ON memories
        BEGIN UPDATE progress SET version=version+1; END;
      PRAGMA user_version=21;
    `)
    if (db.pragma('user_version', { simple: true }) === 21)
      db.exec(`
      ALTER TABLE turns ADD COLUMN created INTEGER NOT NULL DEFAULT 0;
      UPDATE turns SET created=CAST(strftime('%s','now') AS INTEGER)*1000 WHERE created=0;
      ALTER TABLE turns ADD COLUMN history TEXT;
      CREATE TABLE history_decisions(
        id TEXT PRIMARY KEY,
        subjectKind TEXT NOT NULL CHECK(subjectKind IN ('message','delegation','material','report')),
        subjectId TEXT NOT NULL,
        decision TEXT NOT NULL CHECK(decision IN ('accepted','rejected')),
        note TEXT NOT NULL DEFAULT '',
        created INTEGER NOT NULL
      );
      CREATE INDEX history_decisions_subject ON history_decisions(subjectKind,subjectId,created);
      PRAGMA user_version=22;
    `)
    if (db.pragma('user_version', { simple: true }) === 22)
      db.exec(`
      ALTER TABLE schedules ADD COLUMN plan TEXT;
      ALTER TABLE schedules ADD COLUMN nextRun INTEGER;
      ALTER TABLE schedules ADD COLUMN lastRun INTEGER;
      ALTER TABLE schedules ADD COLUMN missed INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE runs ADD COLUMN finished INTEGER;
      CREATE INDEX schedules_due ON schedules(status,nextRun);
      CREATE TRIGGER progress_schedules_INSERT AFTER INSERT ON schedules
        BEGIN UPDATE progress SET version=version+1; END;
      CREATE TRIGGER progress_schedules_UPDATE AFTER UPDATE ON schedules
        BEGIN UPDATE progress SET version=version+1; END;
      CREATE TRIGGER progress_schedules_DELETE AFTER DELETE ON schedules
        BEGIN UPDATE progress SET version=version+1; END;
      PRAGMA user_version=23;
    `)
    if (db.pragma('user_version', { simple: true }) === 23)
      db.exec(`
      CREATE TABLE observation_sources(
        id TEXT PRIMARY KEY,
        delegation TEXT NOT NULL REFERENCES delegations(id),
        kind TEXT NOT NULL CHECK(kind IN ('jobs','releases')),
        url TEXT NOT NULL,
        label TEXT NOT NULL,
        config TEXT NOT NULL,
        coverage TEXT NOT NULL DEFAULT 'unknown',
        lastChecked INTEGER,
        lastSuccess INTEGER,
        lastError TEXT,
        consecutiveFailures INTEGER NOT NULL DEFAULT 0,
        nextAttempt INTEGER,
        enabled INTEGER NOT NULL DEFAULT 1,
        created INTEGER NOT NULL
      );
      CREATE INDEX observation_sources_delegation ON observation_sources(delegation);
      CREATE TABLE observation_checks(
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL REFERENCES observation_sources(id),
        token TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('running','complete','partial','failed','unknown','superseded')),
        started INTEGER NOT NULL,
        finished INTEGER,
        coverage TEXT,
        error TEXT,
        inserted INTEGER NOT NULL DEFAULT 0,
        changed INTEGER NOT NULL DEFAULT 0,
        removed INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX observation_checks_source ON observation_checks(source,started);
      CREATE TABLE observation_objects(
        source TEXT NOT NULL REFERENCES observation_sources(id),
        objectId TEXT NOT NULL,
        payload TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        lifecycle TEXT NOT NULL CHECK(lifecycle IN ('active','missing','removed')),
        missingCount INTEGER NOT NULL DEFAULT 0,
        firstSeen INTEGER NOT NULL,
        lastSeen INTEGER NOT NULL,
        lastChanged INTEGER NOT NULL,
        PRIMARY KEY(source,objectId)
      );
      CREATE TABLE observation_changes(
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL REFERENCES observation_sources(id),
        objectId TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('new','updated','missing','removed','reappeared')),
        fields TEXT NOT NULL,
        value TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        created INTEGER NOT NULL,
        analysisState TEXT NOT NULL DEFAULT 'pending' CHECK(analysisState IN ('pending','analyzed','notified','discarded')),
        analysis TEXT,
        dedupeKey TEXT NOT NULL UNIQUE
      );
      CREATE INDEX observation_changes_source ON observation_changes(source,created);
      CREATE TRIGGER progress_observation_changes_INSERT AFTER INSERT ON observation_changes
        BEGIN UPDATE progress SET version=version+1; END;
      CREATE TRIGGER progress_observation_changes_UPDATE AFTER UPDATE ON observation_changes
        BEGIN UPDATE progress SET version=version+1; END;
      CREATE TABLE notification_preferences(
        id INTEGER PRIMARY KEY CHECK(id=1),
        timezone TEXT NOT NULL,
        dndStart TEXT NOT NULL,
        dndEnd TEXT NOT NULL,
        digestMinutes INTEGER NOT NULL
      );
      INSERT INTO notification_preferences VALUES(1,'Asia/Shanghai','22:00','07:00',0);
      CREATE TABLE notification_queue(
        id TEXT PRIMARY KEY,
        delegation TEXT NOT NULL REFERENCES delegations(id),
        changeId TEXT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        dedupeKey TEXT NOT NULL UNIQUE,
        digestGroup TEXT,
        created INTEGER NOT NULL,
        visibleAt INTEGER NOT NULL,
        deliveredAt INTEGER
      );
      CREATE TABLE inbox_notifications(
        id TEXT PRIMARY KEY,
        delegation TEXT NOT NULL REFERENCES delegations(id),
        changeId TEXT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        dedupeKey TEXT NOT NULL UNIQUE,
        created INTEGER NOT NULL
      );
      CREATE INDEX inbox_notifications_created ON inbox_notifications(created DESC);
      CREATE TRIGGER progress_inbox_insert AFTER INSERT ON inbox_notifications
        BEGIN UPDATE progress SET version=version+1; END;
      PRAGMA user_version=24;
    `)
    if (db.pragma('user_version', { simple: true }) === 24)
      db.exec(`
      ALTER TABLE notification_queue ADD COLUMN action TEXT;
      ALTER TABLE inbox_notifications ADD COLUMN action TEXT;
      CREATE TABLE job_profiles(
        delegation TEXT PRIMARY KEY REFERENCES delegations(id),
        source TEXT NOT NULL REFERENCES observation_sources(id),
        material TEXT NOT NULL REFERENCES materials(id),
        materialVersion TEXT,
        cities TEXT NOT NULL,
        directions TEXT NOT NULL,
        created INTEGER NOT NULL
      );
      CREATE TABLE job_matches(
        id TEXT PRIMARY KEY,
        delegation TEXT NOT NULL REFERENCES delegations(id),
        source TEXT NOT NULL REFERENCES observation_sources(id),
        jobId TEXT NOT NULL,
        jobFingerprint TEXT NOT NULL,
        materialVersion TEXT NOT NULL,
        matched INTEGER NOT NULL,
        reasons TEXT NOT NULL,
        gaps TEXT NOT NULL,
        job TEXT NOT NULL,
        coverage TEXT NOT NULL,
        created INTEGER NOT NULL
      );
      CREATE INDEX job_matches_current ON job_matches(delegation,jobId,created);
      CREATE TABLE job_feedback(
        delegation TEXT NOT NULL REFERENCES delegations(id),
        jobId TEXT NOT NULL,
        feedback TEXT NOT NULL CHECK(feedback='rejected'),
        note TEXT NOT NULL DEFAULT '',
        created INTEGER NOT NULL,
        PRIMARY KEY(delegation,jobId)
      );
      CREATE TRIGGER progress_job_matches_INSERT AFTER INSERT ON job_matches
        BEGIN UPDATE progress SET version=version+1; END;
      CREATE TABLE report_tracks(
        delegation TEXT PRIMARY KEY REFERENCES delegations(id),
        id TEXT NOT NULL UNIQUE,
        reportDelegation TEXT NOT NULL REFERENCES delegations(id),
        reportVersion TEXT NOT NULL,
        conclusion TEXT NOT NULL,
        keywords TEXT NOT NULL,
        created INTEGER NOT NULL
      );
      CREATE TRIGGER progress_job_feedback_INSERT AFTER INSERT ON job_feedback
        BEGIN UPDATE progress SET version=version+1; END;
      PRAGMA user_version=25;
    `)
    if (db.pragma('user_version', { simple: true }) === 25)
      db.exec(`
      CREATE TABLE tracking_continues(
        notification TEXT PRIMARY KEY,
        delegation TEXT NOT NULL REFERENCES delegations(id),
        origin TEXT NOT NULL
      );
      PRAGMA user_version=26;
    `)
    if (db.pragma('user_version', { simple: true }) === 26)
      db.exec(`
      ALTER TABLE turns ADD COLUMN activity TEXT;
      PRAGMA user_version=27;
    `)
    if (db.pragma('user_version', { simple: true }) === 27)
      db.exec(`
      CREATE TABLE task_runs(
        id TEXT PRIMARY KEY,
        delegation TEXT NOT NULL REFERENCES delegations(id),
        scheduledAt INTEGER NOT NULL,
        state TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        turn TEXT,
        retryAt INTEGER,
        lastError TEXT,
        created INTEGER NOT NULL,
        finished INTEGER,
        UNIQUE(delegation, scheduledAt)
      );
      CREATE TRIGGER progress_task_runs_INSERT AFTER INSERT ON task_runs
        BEGIN UPDATE progress SET version=version+1; END;
      CREATE TRIGGER progress_task_runs_UPDATE AFTER UPDATE ON task_runs
        BEGIN UPDATE progress SET version=version+1; END;
      PRAGMA user_version=28;
    `)
    if (db.pragma('user_version', { simple: true }) === 28)
      db.exec(`
      ALTER TABLE turns ADD COLUMN stopped INTEGER NOT NULL DEFAULT 0;
      PRAGMA user_version=29;
    `)
    if (db.pragma('user_version', { simple: true }) === 29)
      db.exec(`
      ALTER TABLE inbox_notifications ADD COLUMN readAt INTEGER;
      CREATE TRIGGER progress_inbox_read AFTER UPDATE OF readAt ON inbox_notifications
        BEGIN UPDATE progress SET version=version+1; END;
      PRAGMA user_version=30;
    `)
    if (db.pragma('user_version', { simple: true }) === 30)
      db.exec(`
      ALTER TABLE task_runs ADD COLUMN calls INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE task_runs ADD COLUMN inputTokens INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE task_runs ADD COLUMN outputTokens INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE task_runs ADD COLUMN cacheTokens INTEGER NOT NULL DEFAULT 0;
      PRAGMA user_version=31;
    `)
    if (db.pragma('user_version', { simple: true }) === 31)
      db.exec(`
      ALTER TABLE turns ADD COLUMN suggestions TEXT NOT NULL DEFAULT '[]';
      PRAGMA user_version=32;
    `)
    if (db.pragma('user_version', { simple: true }) === 32)
      db.exec(`
      ALTER TABLE turns ADD COLUMN failure TEXT;
      PRAGMA user_version=33;
    `)
    if (db.pragma('user_version', { simple: true }) === 33)
      db.exec(`
      ALTER TABLE turns ADD COLUMN memories TEXT;
      PRAGMA user_version=34;
    `)
    if (db.pragma('user_version', { simple: true }) === 34)
      db.exec(`
      ALTER TABLE task_runs ADD COLUMN rating TEXT CHECK(rating IN ('useful','not_useful'));
      ALTER TABLE task_runs ADD COLUMN note TEXT NOT NULL DEFAULT '';
      CREATE INDEX task_runs_turn ON task_runs(turn);
      PRAGMA user_version=35;
    `)
    if (db.pragma('user_version', { simple: true }) === 35)
      db.exec(`
      ALTER TABLE memories ADD COLUMN reviewAt INTEGER;
      PRAGMA user_version=36;
    `)
    if (db.pragma('user_version', { simple: true }) === 36)
      db.exec(`
      ALTER TABLE memories ADD COLUMN forgottenTurn TEXT;
      PRAGMA user_version=37;
    `)
    if (db.pragma('user_version', { simple: true }) === 37)
      db.exec(`
      CREATE TABLE attachments(
        id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL,
        bytes INTEGER NOT NULL, digest TEXT NOT NULL, created INTEGER NOT NULL
      );
      PRAGMA user_version=38;
    `)
    if (db.pragma('user_version', { simple: true }) === 38)
      db.exec(`
      CREATE TABLE attachment_upload(
        slot INTEGER PRIMARY KEY CHECK(slot=1), id TEXT NOT NULL, pid INTEGER NOT NULL CHECK(pid>0)
      );
      PRAGMA user_version=39;
    `)
    if (db.pragma('user_version', { simple: true }) === 39) {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('memories') WHERE name='expiresAt'").get())
        db.exec('ALTER TABLE memories ADD COLUMN expiresAt INTEGER;')
      db.exec(`
      UPDATE memories SET expiresAt=validUntil WHERE status='active' AND validUntil IS NOT NULL;
      PRAGMA user_version=40;
    `)
    }
    if (db.pragma('user_version', { simple: true }) === 40)
      db.exec(`
      CREATE INDEX IF NOT EXISTS observation_live ON observation_objects(source,objectId)
        WHERE lifecycle='active' OR lifecycle='missing';
      PRAGMA user_version=41;
    `)
    if (db.pragma('user_version', { simple: true }) === 41)
      db.exec(`
      CREATE INDEX IF NOT EXISTS turns_topic_time ON turns(topic,created);
      CREATE INDEX IF NOT EXISTS turns_topic_window ON turns(topic) WHERE kind IN ('chat','task') AND state!='writing';
      PRAGMA user_version=42;
    `)
    if (db.pragma('user_version', { simple: true }) === 42) {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('turns') WHERE name='image'").get())
        db.exec('ALTER TABLE turns ADD COLUMN image TEXT;')
      db.exec('PRAGMA user_version=43;')
    }
    if (db.pragma('user_version', { simple: true }) === 43)
      db.exec(`
      CREATE TABLE IF NOT EXISTS chat_topics(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL CHECK(kind IN ('main','thread')),
        title TEXT NOT NULL DEFAULT '',
        customTitle INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL,
        updated INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS chat_topics_kind_updated ON chat_topics(kind, updated DESC);
      INSERT OR IGNORE INTO chat_topics(id,kind,title,customTitle,created,updated)
      VALUES(
        1,
        'main',
        '主对话',
        1,
        COALESCE((SELECT MIN(created) FROM turns WHERE topic=1 AND created>0), CAST(strftime('%s','now') AS INTEGER)*1000),
        COALESCE((SELECT MAX(created) FROM turns WHERE topic=1 AND created>0), CAST(strftime('%s','now') AS INTEGER)*1000)
      );
      INSERT OR IGNORE INTO chat_topics(id,kind,title,customTitle,created,updated)
      SELECT topic,'thread',
        COALESCE(
          NULLIF(trim(substr((SELECT t2.question FROM turns t2 WHERE t2.topic=turns.topic ORDER BY t2.rowid ASC LIMIT 1),1,40)),''),
          '独立话题 ' || topic
        ),
        0,
        COALESCE(MIN(CASE WHEN created>0 THEN created END), CAST(strftime('%s','now') AS INTEGER)*1000),
        COALESCE(MAX(CASE WHEN created>0 THEN created END), CAST(strftime('%s','now') AS INTEGER)*1000)
      FROM turns WHERE topic>1 GROUP BY topic ORDER BY topic;
      UPDATE schedules SET plan=json_set(plan,'$.purpose','observe')
        WHERE plan IS NOT NULL AND json_valid(plan) AND json_extract(plan,'$.purpose') IN ('jobs','track');
      PRAGMA user_version=44;
    `)
    if (db.pragma('user_version', { simple: true }) === 44) {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('turns') WHERE name='files'").get())
        db.exec("ALTER TABLE turns ADD COLUMN files TEXT NOT NULL DEFAULT '[]';")
      db.exec(`
      CREATE TABLE IF NOT EXISTS sandbox_runs(
        id TEXT PRIMARY KEY,
        topic INTEGER NOT NULL,
        containerId TEXT,
        stagingDir TEXT NOT NULL,
        pid INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('starting','active','stopped')),
        created INTEGER NOT NULL,
        lastUsed INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sandbox_runs_state ON sandbox_runs(state, lastUsed);
      PRAGMA user_version=45;
    `)
    }
    if (db.pragma('user_version', { simple: true }) === 45) {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('turns') WHERE name='artifacts'").get())
        db.exec("ALTER TABLE turns ADD COLUMN artifacts TEXT NOT NULL DEFAULT '[]';")
      db.exec(`
      CREATE TABLE IF NOT EXISTS artifacts(
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK(kind IN ('markdown','image','data','file')),
        title TEXT NOT NULL,
        currentVersion INTEGER NOT NULL,
        turnId TEXT,
        delegationId TEXT,
        createdAt INTEGER NOT NULL,
        updatedAt INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS artifact_versions(
        id TEXT PRIMARY KEY,
        artifactId TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        mimeType TEXT NOT NULL,
        content TEXT,
        attachmentId TEXT,
        size INTEGER NOT NULL,
        digest TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        turnId TEXT,
        delegationId TEXT,
        createdAt INTEGER NOT NULL,
        UNIQUE(artifactId, version)
      );
      CREATE TABLE IF NOT EXISTS artifact_followups(
        id TEXT PRIMARY KEY,
        artifactId TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
        version INTEGER NOT NULL,
        selection TEXT NOT NULL DEFAULT '',
        question TEXT NOT NULL,
        answer TEXT NOT NULL,
        createdAt INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS artifacts_updated ON artifacts(updatedAt DESC);
      CREATE INDEX IF NOT EXISTS artifacts_turn ON artifacts(turnId);
      CREATE INDEX IF NOT EXISTS artifacts_delegation ON artifacts(delegationId);
      CREATE INDEX IF NOT EXISTS artifact_versions_artifact ON artifact_versions(artifactId, version);
      CREATE INDEX IF NOT EXISTS artifact_followups_artifact ON artifact_followups(artifactId, createdAt);
      CREATE TRIGGER IF NOT EXISTS progress_artifacts_INSERT AFTER INSERT ON artifacts
        BEGIN UPDATE progress SET version=version+1; END;
      CREATE TRIGGER IF NOT EXISTS progress_artifacts_UPDATE AFTER UPDATE ON artifacts
        BEGIN UPDATE progress SET version=version+1; END;
      CREATE TRIGGER IF NOT EXISTS progress_artifacts_DELETE AFTER DELETE ON artifacts
        BEGIN UPDATE progress SET version=version+1; END;
      CREATE TRIGGER IF NOT EXISTS progress_artifact_versions_INSERT AFTER INSERT ON artifact_versions
        BEGIN UPDATE progress SET version=version+1; END;
      PRAGMA user_version=46;
    `)
    }
    if (db.pragma('user_version', { simple: true }) === 46) {
      const hasTopicCol = (name: string) =>
        Boolean(db.prepare("SELECT 1 FROM pragma_table_info('chat_topics') WHERE name=?").get(name))
      const hasTurnCol = (name: string) =>
        Boolean(db.prepare("SELECT 1 FROM pragma_table_info('turns') WHERE name=?").get(name))
      if (!hasTopicCol('anchor_turn_id'))
        db.exec('ALTER TABLE chat_topics ADD COLUMN anchor_turn_id TEXT;')
      if (!hasTopicCol('anchor_prompt_tokens'))
        db.exec('ALTER TABLE chat_topics ADD COLUMN anchor_prompt_tokens INTEGER NOT NULL DEFAULT 0;')
      if (!hasTopicCol('estimated_tokens'))
        db.exec('ALTER TABLE chat_topics ADD COLUMN estimated_tokens INTEGER NOT NULL DEFAULT 0;')
      if (!hasTopicCol('checkpoint_summary'))
        db.exec("ALTER TABLE chat_topics ADD COLUMN checkpoint_summary TEXT NOT NULL DEFAULT '';")
      if (!hasTopicCol('compacted_through_rowid'))
        db.exec('ALTER TABLE chat_topics ADD COLUMN compacted_through_rowid INTEGER NOT NULL DEFAULT 0;')
      if (!hasTopicCol('compaction_count'))
        db.exec('ALTER TABLE chat_topics ADD COLUMN compaction_count INTEGER NOT NULL DEFAULT 0;')
      if (!hasTurnCol('compacted'))
        db.exec('ALTER TABLE turns ADD COLUMN compacted INTEGER NOT NULL DEFAULT 0;')
      if (!hasTurnCol('prompt_tokens'))
        db.exec('ALTER TABLE turns ADD COLUMN prompt_tokens INTEGER NOT NULL DEFAULT 0;')
      if (!hasTurnCol('completion_tokens'))
        db.exec('ALTER TABLE turns ADD COLUMN completion_tokens INTEGER NOT NULL DEFAULT 0;')
      if (!hasTurnCol('total_tokens'))
        db.exec('ALTER TABLE turns ADD COLUMN total_tokens INTEGER NOT NULL DEFAULT 0;')
      if (!hasTurnCol('estimated_tokens'))
        db.exec('ALTER TABLE turns ADD COLUMN estimated_tokens INTEGER NOT NULL DEFAULT 0;')
      db.exec(`
      CREATE INDEX IF NOT EXISTS turns_compacted_active ON turns(topic, compacted)
        WHERE kind IN ('chat','task') AND state!='writing';
      CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
        turn_id UNINDEXED,
        question,
        answer,
        bigrams,
        tokenize = 'unicode61'
      );
      CREATE TRIGGER IF NOT EXISTS turns_fts_insert AFTER INSERT ON turns
      WHEN NEW.memoryDisabled = 0
        AND NEW.kind IN ('chat', 'task')
        AND NEW.state != 'writing'
        AND (NEW.state = 'done' OR NEW.answer != '')
      BEGIN
        DELETE FROM turns_fts WHERE rowid = NEW.rowid;
        INSERT INTO turns_fts(rowid, turn_id, question, answer, bigrams)
        VALUES (NEW.rowid, NEW.id, NEW.question, NEW.answer, 'ftspendingbigrams');
      END;
      CREATE TRIGGER IF NOT EXISTS turns_fts_update
      AFTER UPDATE OF question, answer, state, memoryDisabled, kind ON turns
      WHEN OLD.state != 'writing' OR NEW.state != 'writing'
      BEGIN
        DELETE FROM turns_fts WHERE rowid = OLD.rowid;
        INSERT INTO turns_fts(rowid, turn_id, question, answer, bigrams)
        SELECT NEW.rowid, NEW.id, NEW.question, NEW.answer, 'ftspendingbigrams'
        WHERE NEW.memoryDisabled = 0
          AND NEW.kind IN ('chat', 'task')
          AND NEW.state != 'writing'
          AND (NEW.state = 'done' OR NEW.answer != '');
      END;
      CREATE TRIGGER IF NOT EXISTS turns_fts_delete AFTER DELETE ON turns
      BEGIN
        DELETE FROM turns_fts WHERE rowid = OLD.rowid;
      END;
      DELETE FROM turns_fts;
      `)
      const insertFts = db.prepare(
        'INSERT INTO turns_fts(rowid, turn_id, question, answer, bigrams) VALUES (?, ?, ?, ?, ?)',
      )
      const existingTurns = db
        .prepare(
          `SELECT rowid, id, question, answer FROM turns
           WHERE memoryDisabled = 0
             AND kind IN ('chat', 'task')
             AND state != 'writing'
             AND (state = 'done' OR answer != '')
           ORDER BY rowid ASC`,
        )
        .all() as { rowid: number; id: string; question: string; answer: string }[]
      for (const row of existingTurns) {
        insertFts.run(row.rowid, row.id, row.question, row.answer, cjkBigrams(`${row.question}\n${row.answer}`))
      }
      db.exec('PRAGMA user_version=47;')
    }
    if (db.pragma('user_version', { simple: true }) === 47) {
      const hasMemCol = (name: string) =>
        Boolean(db.prepare("SELECT 1 FROM pragma_table_info('memories') WHERE name=?").get(name))
      const addingTier = !hasMemCol('tier')
      if (addingTier) {
        db.exec("ALTER TABLE memories ADD COLUMN tier TEXT NOT NULL DEFAULT 'core' CHECK(tier IN ('core','episodic'));")
      }
      if (!hasMemCol('origin')) {
        db.exec("ALTER TABLE memories ADD COLUMN origin TEXT NOT NULL DEFAULT 'owner' CHECK(origin IN ('owner','assistant_inferred','external_untrusted'));")
      }
      if (!hasMemCol('topicKey')) {
        db.exec('ALTER TABLE memories ADD COLUMN topicKey TEXT;')
      }
      if (!hasMemCol('supersededBy')) {
        db.exec('ALTER TABLE memories ADD COLUMN supersededBy TEXT;')
      }
      if (!hasMemCol('importance')) {
        db.exec('ALTER TABLE memories ADD COLUMN importance INTEGER NOT NULL DEFAULT 5;')
      }
      if (!hasMemCol('triggers')) {
        db.exec("ALTER TABLE memories ADD COLUMN triggers TEXT NOT NULL DEFAULT '[]';")
      }
      if (!hasMemCol('embedding')) {
        db.exec('ALTER TABLE memories ADD COLUMN embedding BLOB;')
      }
      if (!hasMemCol('embeddingModel')) {
        db.exec('ALTER TABLE memories ADD COLUMN embeddingModel TEXT;')
      }
      if (addingTier) {
        db.exec(`
          UPDATE memories
          SET tier = CASE
            WHEN scope = 'global' AND expiresAt IS NULL THEN 'core'
            ELSE 'episodic'
          END;
        `)
      }
      db.exec(`
        UPDATE memories
        SET supersededBy = (
          SELECT m2.id FROM memories m2
          WHERE m2.supersedes = memories.id
          ORDER BY m2.rowid DESC LIMIT 1
        )
        WHERE status = 'superseded' AND supersededBy IS NULL;
        CREATE INDEX IF NOT EXISTS memories_tier_status ON memories(tier, status, validFrom DESC);
        CREATE INDEX IF NOT EXISTS memories_topic_key ON memories(topicKey, status) WHERE topicKey IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS memories_one_active_topic_key
          ON memories(topicKey)
          WHERE status = 'active' AND tier = 'core' AND origin = 'owner' AND topicKey IS NOT NULL;
        CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
          memory_id UNINDEXED,
          text,
          triggers_text,
          bigrams,
          tokenize = 'unicode61'
        );
        DELETE FROM memories_fts;
      `)
      const insertMemFts = db.prepare(
        'INSERT INTO memories_fts(rowid, memory_id, text, triggers_text, bigrams) VALUES (?, ?, ?, ?, ?)',
      )
      const existingMemories = db
        .prepare('SELECT rowid, id, text, triggers FROM memories ORDER BY rowid ASC')
        .all() as { rowid: number; id: string; text: string; triggers: string }[]
      for (const row of existingMemories) {
        let trigList: string[] = []
        try {
          const parsed = JSON.parse(row.triggers)
          if (Array.isArray(parsed)) trigList = parsed.filter((x): x is string => typeof x === 'string')
        } catch {}
        const trigText = trigList.join(' ')
        insertMemFts.run(
          row.rowid,
          row.id,
          row.text,
          trigText,
          cjkBigrams(trigText ? `${row.text}\n${trigText}` : row.text),
        )
      }
      db.exec('PRAGMA user_version=48;')
    }
    if (db.pragma('user_version', { simple: true }) === 48) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS browser_sites(
          siteKey TEXT PRIMARY KEY,
          label TEXT NOT NULL,
          domain TEXT NOT NULL,
          url TEXT NOT NULL,
          preset INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'needs_login' CHECK(status IN ('logged_in','needs_login','verification_required')),
          pendingReminder INTEGER NOT NULL DEFAULT 0,
          pendingReason TEXT,
          cookieCount INTEGER NOT NULL DEFAULT 0,
          lastCheckedAt INTEGER,
          updatedAt INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS browser_sites_domain ON browser_sites(domain);
        CREATE INDEX IF NOT EXISTS browser_sites_pending ON browser_sites(pendingReminder, updatedAt DESC);
        CREATE TRIGGER IF NOT EXISTS progress_browser_sites_INSERT AFTER INSERT ON browser_sites
          BEGIN UPDATE progress SET version=version+1; END;
        CREATE TRIGGER IF NOT EXISTS progress_browser_sites_UPDATE AFTER UPDATE ON browser_sites
          BEGIN UPDATE progress SET version=version+1; END;
        CREATE TRIGGER IF NOT EXISTS progress_browser_sites_DELETE AFTER DELETE ON browser_sites
          BEGIN UPDATE progress SET version=version+1; END;
      `)
      const now = Date.now()
      const seed = db.prepare(
        `INSERT OR IGNORE INTO browser_sites(siteKey,label,domain,url,preset,status,pendingReminder,pendingReason,cookieCount,lastCheckedAt,updatedAt)
         VALUES(?,?,?,?,1,'needs_login',0,NULL,0,NULL,?)`,
      )
      for (const [siteKey, label, domain, url] of [
        ['xiaohongshu', '小红书', 'xiaohongshu.com', 'https://www.xiaohongshu.com'],
        ['bilibili', 'Bilibili', 'bilibili.com', 'https://www.bilibili.com'],
        ['zhihu', '知乎', 'zhihu.com', 'https://www.zhihu.com'],
        ['github', 'GitHub', 'github.com', 'https://github.com'],
      ] as const) {
        seed.run(siteKey, label, domain, url, now)
      }
      db.exec('PRAGMA user_version=49;')
    }
    if (db.pragma('user_version', { simple: true }) === 49) {
      const hasDelegationCol = (name: string) =>
        Boolean(db.prepare("SELECT 1 FROM pragma_table_info('delegations') WHERE name=?").get(name))
      const hasTaskRunCol = (name: string) =>
        Boolean(db.prepare("SELECT 1 FROM pragma_table_info('task_runs') WHERE name=?").get(name))
      if (!hasDelegationCol('lastCheckAt')) {
        db.exec('ALTER TABLE delegations ADD COLUMN lastCheckAt INTEGER;')
      }
      if (!hasDelegationCol('lastCheckOutcome')) {
        db.exec(
          "ALTER TABLE delegations ADD COLUMN lastCheckOutcome TEXT CHECK(lastCheckOutcome IN ('delivered','no_change','failed','cap_paused') OR lastCheckOutcome IS NULL);",
        )
      }
      if (!hasDelegationCol('silentChecksCount')) {
        db.exec('ALTER TABLE delegations ADD COLUMN silentChecksCount INTEGER NOT NULL DEFAULT 0;')
      }
      if (!hasDelegationCol('capResetAt')) {
        db.exec('ALTER TABLE delegations ADD COLUMN capResetAt INTEGER;')
      }
      if (!hasTaskRunCol('outcome')) {
        db.exec(
          "ALTER TABLE task_runs ADD COLUMN outcome TEXT CHECK(outcome IN ('delivered','no_change','failed','cap_paused') OR outcome IS NULL);",
        )
      }
      db.exec(`
        UPDATE task_runs
        SET outcome = CASE
          WHEN state = 'succeeded' AND turn IS NOT NULL THEN 'delivered'
          WHEN state = 'succeeded' AND turn IS NULL THEN 'no_change'
          WHEN state = 'failed' THEN 'failed'
          ELSE outcome
        END
        WHERE outcome IS NULL;
        CREATE INDEX IF NOT EXISTS task_runs_delegation_sched ON task_runs(delegation, scheduledAt DESC);
        PRAGMA user_version=50;
      `)
    }
    if (db.pragma('user_version', { simple: true }) === 50) {
      const hasTurnCol = (name: string) =>
        Boolean(db.prepare("SELECT 1 FROM pragma_table_info('turns') WHERE name=?").get(name))
      if (!hasTurnCol('sourceChannel')) {
        db.exec(
          "ALTER TABLE turns ADD COLUMN sourceChannel TEXT NOT NULL DEFAULT 'web' CHECK(sourceChannel IN ('web','feishu','telegram'));",
        )
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS channel_inbox(
          id TEXT PRIMARY KEY,
          channel TEXT NOT NULL CHECK(channel IN ('feishu','telegram')),
          externalMessageId TEXT NOT NULL,
          senderId TEXT NOT NULL,
          chatId TEXT NOT NULL,
          payload TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','running','done','failed')),
          turnId TEXT,
          createdAt INTEGER NOT NULL,
          UNIQUE(channel, externalMessageId)
        );
        CREATE INDEX IF NOT EXISTS channel_inbox_state_created ON channel_inbox(state, createdAt ASC);
        CREATE TABLE IF NOT EXISTS channel_cursors(
          channel TEXT PRIMARY KEY,
          cursor TEXT NOT NULL,
          updatedAt INTEGER NOT NULL
        );
        CREATE TRIGGER IF NOT EXISTS progress_channel_inbox_INSERT AFTER INSERT ON channel_inbox
          BEGIN UPDATE progress SET version=version+1; END;
        CREATE TRIGGER IF NOT EXISTS progress_channel_inbox_UPDATE AFTER UPDATE ON channel_inbox
          BEGIN UPDATE progress SET version=version+1; END;
        CREATE TRIGGER IF NOT EXISTS progress_channel_inbox_DELETE AFTER DELETE ON channel_inbox
          BEGIN UPDATE progress SET version=version+1; END;
        CREATE TRIGGER IF NOT EXISTS progress_channel_cursors_INSERT AFTER INSERT ON channel_cursors
          BEGIN UPDATE progress SET version=version+1; END;
        CREATE TRIGGER IF NOT EXISTS progress_channel_cursors_UPDATE AFTER UPDATE ON channel_cursors
          BEGIN UPDATE progress SET version=version+1; END;
        CREATE TRIGGER IF NOT EXISTS progress_channel_cursors_DELETE AFTER DELETE ON channel_cursors
          BEGIN UPDATE progress SET version=version+1; END;
        CREATE TRIGGER IF NOT EXISTS progress_turns_im_INSERT AFTER INSERT ON turns
          WHEN NEW.sourceChannel != 'web'
          BEGIN UPDATE progress SET version=version+1; END;
        CREATE TRIGGER IF NOT EXISTS progress_turns_im_UPDATE AFTER UPDATE OF state, artifacts ON turns
          WHEN NEW.sourceChannel != 'web'
          BEGIN UPDATE progress SET version=version+1; END;
        PRAGMA user_version=51;
      `)
    }
    if (db.pragma('user_version', { simple: true }) !== 51)
      throw Error('不支持的数据版本')
  }).immediate()
  return db
}
