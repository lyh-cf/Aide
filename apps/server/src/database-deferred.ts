const limits = {
  frozen_messages_json: 524288, frozen_system: 262144, frozen_tools_json: 262144,
  command_json: 65536, ui_payload_json: 65536, decision_json: 65536, effect_result_json: 65536,
  cancelled_siblings_json: 65536, loop_state_json: 524288, model_binding_json: 65536,
  sources_json: 262144, channel_origin_json: 65536,
}
const guards = Object.entries(limits).map(([name, max]) => {
  const field = 'NEW.' + name
  const json = name === 'frozen_system' ? 'json_quote(' + field + ')' : field
  return `  SELECT RAISE(ABORT,'待确认内容过大或含内联媒体') WHERE octet_length(${field})>${max}
    OR (${field} IS NOT NULL AND (NOT json_valid(${json}) OR EXISTS (
      SELECT 1 FROM json_tree(${json}) WHERE lower(key) LIKE '%data:image/%'
        OR lower(key) LIKE '%data:audio/%' OR lower(key) LIKE '%data:video/%' OR type='text' AND (
        lower(value) LIKE '%data:image/%' OR lower(value) LIKE '%data:audio/%' OR lower(value) LIKE '%data:video/%'
        OR (lower(key) IN ('base64','jpeg','data') AND octet_length(value)>128)))));`
}).join('\n')

export const deferredSchema = `
CREATE TABLE deferred_calls(
  id TEXT PRIMARY KEY, topic INTEGER NOT NULL REFERENCES chat_topics(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  owner_kind TEXT NOT NULL DEFAULT 'turn' CHECK(owner_kind IN ('turn','task_run','timer')),
  turn_id TEXT REFERENCES turns(id) ON DELETE CASCADE,
  task_run_id TEXT REFERENCES task_runs(id) ON DELETE CASCADE,
  delegation_id TEXT REFERENCES delegations(id) ON DELETE CASCADE,
  timer_id TEXT REFERENCES timers(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL DEFAULT 0, round INTEGER NOT NULL, ordinal INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('taint_approval','clarification','browser_takeover')),
  tool_call_id TEXT NOT NULL, tool_name TEXT NOT NULL, canonical_key TEXT NOT NULL,
  command_json TEXT NOT NULL, summary TEXT NOT NULL, ui_payload_json TEXT NOT NULL,
  frozen_system TEXT NOT NULL, frozen_tools_json TEXT NOT NULL, frozen_messages_json TEXT NOT NULL,
  cancelled_siblings_json TEXT NOT NULL, loop_state_json TEXT NOT NULL, model_binding_json TEXT NOT NULL,
  sources_json TEXT NOT NULL, frozen_prefix_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','resumed','cancelled')),
  decision_json TEXT, effect_result_json TEXT, claim_attempt INTEGER NOT NULL DEFAULT 0,
  tainted INTEGER NOT NULL, memory_disabled INTEGER NOT NULL, channel_origin_json TEXT,
  confirm_code TEXT UNIQUE, expires_at INTEGER, created_at INTEGER NOT NULL, resolved_at INTEGER, resumed_at INTEGER,
  CHECK(
    (owner_kind='turn' AND turn_id IS NOT NULL AND task_run_id IS NULL AND delegation_id IS NULL AND timer_id IS NULL)
    OR (owner_kind='task_run' AND turn_id IS NULL AND task_run_id IS NOT NULL AND delegation_id IS NOT NULL AND timer_id IS NULL)
    OR (owner_kind='timer' AND turn_id IS NULL AND task_run_id IS NULL AND delegation_id IS NULL AND timer_id IS NOT NULL)
  )
);
CREATE UNIQUE INDEX deferred_calls_active_run ON deferred_calls(run_id) WHERE status IN ('pending','approved','rejected');
CREATE UNIQUE INDEX deferred_calls_active_delegation ON deferred_calls(delegation_id) WHERE delegation_id IS NOT NULL AND status IN ('pending','approved','rejected');
CREATE UNIQUE INDEX deferred_calls_active_timer ON deferred_calls(timer_id) WHERE timer_id IS NOT NULL AND status IN ('pending','approved','rejected');
CREATE INDEX deferred_calls_turn ON deferred_calls(turn_id,generation,created_at DESC) WHERE turn_id IS NOT NULL;
CREATE INDEX deferred_calls_task_run ON deferred_calls(task_run_id,created_at DESC) WHERE task_run_id IS NOT NULL;
CREATE INDEX deferred_calls_timer ON deferred_calls(timer_id,created_at DESC) WHERE timer_id IS NOT NULL;
CREATE INDEX deferred_calls_topic_status ON deferred_calls(topic,status,created_at DESC);
${['insert', 'update'].map(event => `CREATE TRIGGER guard_deferred_calls_${event} BEFORE ${event.toUpperCase()} ON deferred_calls BEGIN
${guards}
END;
CREATE TRIGGER bump_deferred_turn_output_${event} AFTER ${event.toUpperCase()} ON deferred_calls WHEN NEW.turn_id IS NOT NULL BEGIN
  UPDATE turn_output SET seq=seq+1 WHERE turn_id=NEW.turn_id AND generation=NEW.generation;
END;`).join('\n')}
CREATE TRIGGER cancel_deferred_inbox_on_delete BEFORE DELETE ON deferred_calls BEGIN
  UPDATE outbox SET state='cancelled',claim_token=NULL WHERE delivery_id='defer_prompt:'||OLD.id AND state IN ('pending','retry','sending');
  UPDATE event_inbox SET state='cancelled' WHERE dedupe_key='defer:'||OLD.id AND state IN ('pending','claimed');
END;
`
