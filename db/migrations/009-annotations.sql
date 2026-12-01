CREATE TABLE annotation_sets (
  set_id TEXT PRIMARY KEY,
  dataset_id TEXT NOT NULL REFERENCES datasets(dataset_id),
  name TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK(purpose IN ('development','test')),
  version INTEGER NOT NULL DEFAULT 0,
  resources_json TEXT NOT NULL,
  guidelines_text TEXT NOT NULL,
  guidelines_hash TEXT NOT NULL,
  taxonomy_hash TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  request_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE annotation_units (
  unit_id TEXT PRIMARY KEY,
  set_id TEXT NOT NULL REFERENCES annotation_sets(set_id),
  review_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','discussion','reviewed')),
  payload_json TEXT NOT NULL,
  UNIQUE(set_id,review_id)
);
CREATE TABLE annotation_revisions (
  unit_id TEXT NOT NULL REFERENCES annotation_units(unit_id),
  version INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY(unit_id,version)
);
CREATE TABLE annotation_freezes (
  freeze_id TEXT PRIMARY KEY,
  set_id TEXT NOT NULL UNIQUE REFERENCES annotation_sets(set_id),
  sha256 TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TRIGGER annotation_freeze_no_update BEFORE UPDATE ON annotation_freezes BEGIN SELECT RAISE(ABORT,'FROZEN_SNAPSHOT_IMMUTABLE'); END;
CREATE TRIGGER annotation_freeze_no_delete BEFORE DELETE ON annotation_freezes BEGIN SELECT RAISE(ABORT,'FROZEN_SNAPSHOT_IMMUTABLE'); END;
CREATE TABLE evaluation_runs (
  evaluation_id TEXT PRIMARY KEY,
  freeze_id TEXT NOT NULL REFERENCES annotation_freezes(freeze_id),
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  idempotency_key TEXT NOT NULL UNIQUE,
  request_hash TEXT NOT NULL,
  predictions_json TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
