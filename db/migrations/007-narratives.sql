CREATE TABLE narrative_units (
  narrative_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  unit_key TEXT NOT NULL,
  scope TEXT NOT NULL CHECK(scope IN ('user','comment','group','cluster')),
  user_id TEXT,
  review_id TEXT,
  cluster_id TEXT,
  config_hash TEXT NOT NULL,
  input_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','accepted','needs_review','failed','no_evidence')),
  payload_json TEXT,
  UNIQUE(run_id,unit_key)
);
CREATE TABLE narrative_calls (
  call_id TEXT PRIMARY KEY,
  narrative_id TEXT NOT NULL REFERENCES narrative_units(narrative_id),
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('started','succeeded','failed')),
  payload_json TEXT NOT NULL,
  UNIQUE(narrative_id,attempt)
);
CREATE INDEX narrative_run_scope ON narrative_units(run_id,scope,user_id);
