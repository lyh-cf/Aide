function guard(table: string, title: number, summary: number, extra: string, limit: number) {
  const key = table === 'task_progress' ? 'task_key' : 'canonical_key'
  return ['INSERT', 'UPDATE'].map(event => `
CREATE TRIGGER guard_${table}_${event} BEFORE ${event} ON ${table}
WHEN octet_length(NEW.title)>${title} OR octet_length(NEW.summary)>${summary}
 OR octet_length(coalesce(NEW.${extra},''))>${limit}
 OR EXISTS (SELECT 1 FROM (SELECT lower(NEW.${key}||NEW.title||NEW.summary||coalesce(NEW.${extra},'')) AS body)
 WHERE octet_length(body)>128 AND (body LIKE '%data:image/%' OR body LIKE '%data:audio/%'
 OR body LIKE '%data:video/%' OR body LIKE '%base64%' OR body LIKE '%jpeg%'))
BEGIN SELECT RAISE(ABORT,'invalid ledger payload'); END;`).join('\n')
}
export const memoryStateSchema = `
CREATE TABLE task_progress(
 id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN ('delegation','topic','global')), scope_ref TEXT NOT NULL,
 task_key TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('active','blocked','completed','archived')),
 summary TEXT NOT NULL, state_json TEXT NOT NULL CHECK(json_valid(state_json)), tainted INTEGER NOT NULL CHECK(tainted IN (0,1)),
 origin TEXT NOT NULL CHECK(origin IN ('owner','assistant_inferred','external_untrusted')),
 source_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL, revision INTEGER NOT NULL DEFAULT 1,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(scope,scope_ref,task_key)
);
CREATE TABLE reported_items(
 id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN ('delegation','timer','topic','global')), scope_ref TEXT NOT NULL,
 dedupe_fingerprint TEXT NOT NULL, canonical_key TEXT NOT NULL, topic INTEGER REFERENCES chat_topics(id) ON DELETE CASCADE,
 title TEXT NOT NULL, summary TEXT NOT NULL, source_url TEXT, tainted INTEGER NOT NULL CHECK(tainted IN (0,1)),
 source_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL, turn_id TEXT REFERENCES turns(id) ON DELETE SET NULL,
 reported_at INTEGER NOT NULL, expires_at INTEGER, UNIQUE(scope,scope_ref,dedupe_fingerprint)
);
${guard('task_progress', 200, 8192, 'state_json', 65536)}
${guard('reported_items', 300, 4096, 'source_url', 2048)}
CREATE TRIGGER forget_delegation_state AFTER DELETE ON delegations BEGIN
 DELETE FROM task_progress WHERE scope='delegation' AND scope_ref=OLD.id;
 DELETE FROM reported_items WHERE scope='delegation' AND scope_ref=OLD.id;
END;
CREATE TRIGGER forget_topic_state AFTER DELETE ON chat_topics BEGIN
 DELETE FROM task_progress WHERE scope='topic' AND scope_ref=CAST(OLD.id AS TEXT);
 DELETE FROM reported_items WHERE scope='topic' AND scope_ref=CAST(OLD.id AS TEXT);
END;
CREATE TRIGGER forget_timer_state AFTER DELETE ON timers BEGIN
 DELETE FROM reported_items WHERE scope='timer' AND scope_ref=OLD.id;
END;
CREATE TABLE dream_runs(
 id TEXT PRIMARY KEY, status TEXT NOT NULL CHECK(status IN ('running','completed','failed','skipped')),
 trigger TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER, stats_json TEXT NOT NULL DEFAULT '{}',
 error TEXT CHECK(error IN ('interrupted','foreground_busy','model_failed','invalid_output','secret_blocked'))
);
CREATE UNIQUE INDEX one_running_dream ON dream_runs(status) WHERE status='running';
CREATE TABLE dream_processed_turns(
 turn_id TEXT PRIMARY KEY REFERENCES turns(id) ON DELETE CASCADE, generation INTEGER NOT NULL,
 dream_run_id TEXT NOT NULL REFERENCES dream_runs(id) ON DELETE CASCADE, processed_at INTEGER NOT NULL
);
`
