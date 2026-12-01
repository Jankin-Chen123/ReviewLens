ALTER TABLE review_analyses ADD COLUMN context_review_ids_json TEXT NOT NULL DEFAULT '[]';
CREATE TABLE stage_batches (
  batch_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  stage TEXT NOT NULL,
  config_hash TEXT NOT NULL,
  review_ids_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running','completed','interrupted','failed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX stage_batches_run ON stage_batches(run_id, stage);
