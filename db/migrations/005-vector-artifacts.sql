CREATE TABLE artifacts (
  artifact_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  relative_path TEXT NOT NULL UNIQUE,
  sha256 TEXT NOT NULL,
  byte_size INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE embedding_cache (
  cache_key TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifacts(artifact_id),
  dimension INTEGER NOT NULL CHECK (dimension > 0),
  model TEXT NOT NULL,
  reported_model TEXT NOT NULL,
  reported_version TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE embedding_batches (
  embedding_batch_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  config_hash TEXT NOT NULL,
  batch_index INTEGER NOT NULL,
  manifest_json TEXT NOT NULL,
  artifact_id TEXT NOT NULL REFERENCES artifacts(artifact_id),
  created_at TEXT NOT NULL,
  UNIQUE (run_id, config_hash, batch_index)
);
CREATE TABLE analytics_results (
  analytics_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  config_hash TEXT NOT NULL,
  input_artifact_id TEXT NOT NULL REFERENCES artifacts(artifact_id),
  result_artifact_id TEXT NOT NULL REFERENCES artifacts(artifact_id),
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(run_id, config_hash)
);
CREATE TABLE clusters (
  analytics_id TEXT NOT NULL REFERENCES analytics_results(analytics_id),
  cluster_id TEXT NOT NULL,
  label INTEGER NOT NULL,
  member_count INTEGER NOT NULL,
  PRIMARY KEY (analytics_id, cluster_id),
  UNIQUE (analytics_id, label)
);
CREATE TABLE cluster_members (
  analytics_id TEXT NOT NULL REFERENCES analytics_results(analytics_id),
  quadruple_id TEXT NOT NULL REFERENCES quadruples(quadruple_id),
  cluster_id TEXT,
  is_noise INTEGER NOT NULL CHECK (is_noise IN (0,1)),
  x REAL NOT NULL,
  y REAL NOT NULL,
  PRIMARY KEY (analytics_id, quadruple_id),
  FOREIGN KEY (analytics_id, cluster_id) REFERENCES clusters(analytics_id, cluster_id)
);
