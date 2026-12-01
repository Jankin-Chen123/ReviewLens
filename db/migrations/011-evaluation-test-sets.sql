CREATE TABLE evaluation_test_sets (
  dataset_id TEXT PRIMARY KEY REFERENCES datasets(dataset_id),
  file_hash TEXT NOT NULL UNIQUE,
  answers_json TEXT NOT NULL,
  review_count INTEGER NOT NULL,
  answer_count INTEGER NOT NULL,
  run_id TEXT UNIQUE REFERENCES runs(run_id),
  report_json TEXT
);
