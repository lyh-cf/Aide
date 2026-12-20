import Database from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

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
    if (db.pragma('user_version', { simple: true }) === 39)
      db.exec(`
      ALTER TABLE memories ADD COLUMN expiresAt INTEGER;
      UPDATE memories SET expiresAt=validUntil WHERE status='active' AND validUntil IS NOT NULL;
      PRAGMA user_version=40;
    `)
    if (db.pragma('user_version', { simple: true }) === 40)
      db.exec(`
      CREATE INDEX observation_live ON observation_objects(source,objectId)
        WHERE lifecycle='active' OR lifecycle='missing';
      PRAGMA user_version=41;
    `)
    if (db.pragma('user_version', { simple: true }) === 41)
      db.exec(`
      CREATE INDEX turns_topic_time ON turns(topic,created);
      CREATE INDEX turns_topic_window ON turns(topic) WHERE kind IN ('chat','task') AND state!='writing';
      PRAGMA user_version=42;
    `)
    if (db.pragma('user_version', { simple: true }) === 42)
      db.exec(`
      ALTER TABLE turns ADD COLUMN image TEXT;
      PRAGMA user_version=43;
    `)
    if (db.pragma('user_version', { simple: true }) !== 43)
      throw Error('不支持的数据版本')
  }).immediate()
  return db
}
