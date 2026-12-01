-- rebuild_foreign_keys
DROP TRIGGER analysis_review_in_dataset;
CREATE TABLE runs_new (
  run_id TEXT PRIMARY KEY,
  dataset_id TEXT NOT NULL REFERENCES datasets(dataset_id),
  scope TEXT NOT NULL CHECK (scope IN ('extraction','clustering','analysis')),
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
INSERT INTO runs_new SELECT * FROM runs;
DROP TABLE runs;
ALTER TABLE runs_new RENAME TO runs;
CREATE TRIGGER analysis_review_in_dataset BEFORE INSERT ON review_analyses
WHEN NOT EXISTS (SELECT 1 FROM reviews r JOIN runs n ON r.dataset_id = n.dataset_id WHERE n.run_id = NEW.run_id AND r.review_id = NEW.review_id)
BEGIN SELECT RAISE(ABORT, 'review outside run dataset'); END;
