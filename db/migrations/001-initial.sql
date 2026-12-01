CREATE TABLE datasets (
  dataset_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  source TEXT NOT NULL,
  is_mock INTEGER NOT NULL CHECK (is_mock IN (0, 1)),
  collected_at TEXT,
  source_hash TEXT NOT NULL,
  import_policy TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE reviews (
  dataset_id TEXT NOT NULL REFERENCES datasets(dataset_id),
  review_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (dataset_id, review_id)
);
CREATE TABLE environment_checks (
  check_id TEXT PRIMARY KEY,
  payload TEXT NOT NULL
);
