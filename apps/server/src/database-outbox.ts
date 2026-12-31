function ownership(owner: string) {
  return `CHECK(NOT (${owner} IS NOT NULL AND timer_id IS NOT NULL)),
  CHECK(kind != 'timer' OR timer_id IS NOT NULL),
  CHECK(kind NOT IN ('task','tracking-impact') OR ${owner} IS NOT NULL),
  CHECK(kind NOT IN ('im_reply','sandbox','deferred','system') OR (${owner} IS NULL AND timer_id IS NULL)),
  FOREIGN KEY(timer_id,topic) REFERENCES timers(id,topic) ON DELETE CASCADE`
}

export const outboxSchema = `
CREATE UNIQUE INDEX timers_owner_topic ON timers(id,topic);
CREATE TABLE notification_preferences(
  id INTEGER PRIMARY KEY CHECK(id=1), timezone TEXT NOT NULL, dndStart TEXT NOT NULL,
  dndEnd TEXT NOT NULL, digestMinutes INTEGER NOT NULL,
  quietThreshold REAL NOT NULL DEFAULT 0.65 CHECK(quietThreshold BETWEEN 0 AND 1)
);
INSERT INTO notification_preferences VALUES(1,'Asia/Shanghai','22:00','07:00',0,0.65);
CREATE TABLE outbox(
  id TEXT PRIMARY KEY NOT NULL, delivery_id TEXT NOT NULL,
  surface TEXT NOT NULL CHECK(surface IN ('web','feishu','telegram')),
  recipient_id TEXT NOT NULL CHECK(length(recipient_id)>0 AND (surface!='web' OR recipient_id='web')),
  topic INTEGER NOT NULL DEFAULT 1 REFERENCES chat_topics(id) ON DELETE CASCADE CHECK(surface='web' OR topic=1),
  delegation_id TEXT REFERENCES delegations(id) ON DELETE CASCADE,
  timer_id TEXT REFERENCES timers(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('im_reply','task','timer','sandbox','deferred','alert','summary','system','tracking-impact')),
  title TEXT NOT NULL DEFAULT '', text TEXT NOT NULL,
  plain_text INTEGER NOT NULL DEFAULT 0 CHECK(plain_text IN (0,1)),
  artifacts_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(artifacts_json) AND json_type(artifacts_json)='array'),
  action TEXT, digest_group TEXT, on_time INTEGER NOT NULL DEFAULT 0 CHECK(on_time IN (0,1)),
  significance REAL CHECK(significance BETWEEN 0 AND 1),
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sending','retry','sent','failed','cancelled')),
  deliver_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),
  receipts_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(receipts_json) AND json_type(receipts_json)='array'),
  claim_token TEXT, last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, sent_at INTEGER,
  UNIQUE(delivery_id,surface,recipient_id),
  CHECK(kind != 'im_reply' OR surface != 'web'),
  ${ownership('delegation_id')}
);
CREATE INDEX outbox_due ON outbox(surface,state,deliver_at);
CREATE INDEX outbox_lane ON outbox(surface,recipient_id) WHERE state IN ('pending','retry','sending');
CREATE INDEX outbox_delegation ON outbox(delegation_id) WHERE delegation_id IS NOT NULL;
CREATE INDEX outbox_timer ON outbox(timer_id) WHERE timer_id IS NOT NULL;
CREATE TRIGGER immutable_outbox_surface BEFORE UPDATE OF surface ON outbox
BEGIN SELECT RAISE(ABORT, 'outbox surface is immutable'); END;
CREATE TABLE inbox_notifications(
  id TEXT PRIMARY KEY, delegation TEXT REFERENCES delegations(id) ON DELETE CASCADE,
  timer_id TEXT REFERENCES timers(id) ON DELETE CASCADE,
  topic INTEGER NOT NULL DEFAULT 1 REFERENCES chat_topics(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('task','timer','sandbox','deferred','alert','summary','digest','system','tracking-impact')),
  title TEXT NOT NULL, body TEXT NOT NULL, dedupeKey TEXT NOT NULL UNIQUE,
  created INTEGER NOT NULL, action TEXT, readAt INTEGER,
  ${ownership('delegation')}
);
CREATE INDEX inbox_created ON inbox_notifications(created DESC);
CREATE TRIGGER progress_outbox_web_INSERT AFTER INSERT ON outbox WHEN NEW.surface='web'
BEGIN UPDATE progress SET version=version+1, notifications=notifications+1; END;
CREATE TRIGGER progress_outbox_web_UPDATE AFTER UPDATE ON outbox WHEN NEW.surface='web'
BEGIN UPDATE progress SET version=version+1, notifications=notifications+1; END;
CREATE TRIGGER progress_outbox_web_DELETE AFTER DELETE ON outbox WHEN OLD.surface='web'
BEGIN UPDATE progress SET version=version+1, notifications=notifications+1; END;
CREATE TRIGGER progress_outbox_im_INSERT AFTER INSERT ON outbox WHEN NEW.surface IN ('feishu','telegram')
BEGIN UPDATE progress SET version=version+1, channels=channels+1; END;
CREATE TRIGGER progress_outbox_im_UPDATE AFTER UPDATE ON outbox WHEN NEW.surface IN ('feishu','telegram')
BEGIN UPDATE progress SET version=version+1, channels=channels+1; END;
CREATE TRIGGER progress_outbox_im_DELETE AFTER DELETE ON outbox WHEN OLD.surface IN ('feishu','telegram')
BEGIN UPDATE progress SET version=version+1, channels=channels+1; END;
`
