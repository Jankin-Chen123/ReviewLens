CREATE TABLE exports (
  export_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  idempotency_key TEXT NOT NULL UNIQUE,
  request_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  payload_json TEXT NOT NULL
);
CREATE TABLE export_files (
  export_id TEXT NOT NULL REFERENCES exports(export_id),
  artifact_id TEXT NOT NULL UNIQUE REFERENCES artifacts(artifact_id),
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  PRIMARY KEY(export_id,filename)
);
