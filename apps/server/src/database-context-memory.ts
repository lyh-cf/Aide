export const contextMemorySchema = `
CREATE TABLE memory_evidence(
  id TEXT PRIMARY KEY,
  memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL CHECK(source_kind IN ('turn','memory')),
  source_id TEXT NOT NULL,
  source_rev INTEGER NOT NULL DEFAULT 0,
  role TEXT NOT NULL CHECK(role IN ('owner_statement','assistant_proposal','owner_acceptance','synthesis_support')),
  quote TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX memory_evidence_memory ON memory_evidence(memory_id);
CREATE INDEX memory_evidence_source ON memory_evidence(source_kind,source_id);
CREATE TABLE compaction_epochs(
  id TEXT PRIMARY KEY,
  topic INTEGER NOT NULL REFERENCES chat_topics(id) ON DELETE CASCADE,
  epoch_no INTEGER NOT NULL,
  prev_epoch_id TEXT,
  state_json TEXT NOT NULL CHECK(json_valid(state_json)),
  summary TEXT NOT NULL,
  member_ids_json TEXT NOT NULL CHECK(json_valid(member_ids_json)),
  member_count INTEGER NOT NULL CHECK(member_count>=0),
  through_rowid INTEGER NOT NULL DEFAULT 0,
  invalidated_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE(topic,epoch_no)
);
CREATE INDEX compaction_epochs_topic ON compaction_epochs(topic,invalidated_at,epoch_no DESC);
CREATE TABLE tool_result_refs(
  id TEXT PRIMARY KEY,
  run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
  topic INTEGER NOT NULL REFERENCES chat_topics(id) ON DELETE CASCADE,
  turn_id TEXT REFERENCES turns(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL DEFAULT 0,
  event_seq INTEGER NOT NULL DEFAULT 0,
  tool_name TEXT NOT NULL,
  spillover_id TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  char_count INTEGER NOT NULL CHECK(char_count>=0),
  memory_disabled INTEGER NOT NULL CHECK(memory_disabled IN (0,1)),
  tainted INTEGER NOT NULL CHECK(tainted IN (0,1)),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX tool_result_refs_topic ON tool_result_refs(topic,created_at DESC);
CREATE INDEX tool_result_refs_turn ON tool_result_refs(turn_id,generation);
CREATE INDEX tool_result_refs_spillover ON tool_result_refs(spillover_id);
`
