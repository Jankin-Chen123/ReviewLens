CREATE TABLE runs (
  run_id TEXT PRIMARY KEY,
  dataset_id TEXT NOT NULL REFERENCES datasets(dataset_id),
  scope TEXT NOT NULL CHECK (scope = 'extraction'),
  status TEXT NOT NULL CHECK (status IN ('queued','running','completed','completed_with_issues','failed','cancelled','interrupted')),
  config_hash TEXT NOT NULL,
  config_json TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  request_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  error_code TEXT,
  session_file TEXT,
  settled INTEGER NOT NULL DEFAULT 0 CHECK (settled IN (0,1))
);
CREATE TABLE review_analyses (
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  review_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('accepted','needs_review','failed')),
  reasons_json TEXT NOT NULL,
  raw_extractions_json TEXT NOT NULL,
  PRIMARY KEY (run_id, review_id)
);
CREATE TABLE classifications (
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  review_id TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (run_id, review_id),
  FOREIGN KEY (run_id, review_id) REFERENCES review_analyses(run_id, review_id)
);
CREATE TABLE model_calls (
  model_call_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  review_id TEXT NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE TABLE quadruples (
  quadruple_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  review_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('accepted','needs_review','rejected')),
  payload_json TEXT NOT NULL,
  FOREIGN KEY (run_id, review_id) REFERENCES review_analyses(run_id, review_id)
);
CREATE TABLE evidence_spans (
  quadruple_id TEXT NOT NULL REFERENCES quadruples(quadruple_id) ON DELETE CASCADE,
  evidence_index INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (quadruple_id, evidence_index)
);
CREATE TABLE run_events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  stage TEXT NOT NULL,
  type TEXT NOT NULL,
  created_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE INDEX run_events_run ON run_events(run_id, event_id);
CREATE INDEX quadruples_run ON quadruples(run_id, status);
CREATE TRIGGER analysis_review_in_dataset BEFORE INSERT ON review_analyses
WHEN NOT EXISTS (SELECT 1 FROM reviews r JOIN runs n ON r.dataset_id = n.dataset_id WHERE n.run_id = NEW.run_id AND r.review_id = NEW.review_id)
BEGIN SELECT RAISE(ABORT, 'review outside run dataset'); END;
