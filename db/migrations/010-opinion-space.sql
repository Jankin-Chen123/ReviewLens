CREATE TABLE opinion_spaces (
  analytics_id TEXT PRIMARY KEY REFERENCES analytics_results(analytics_id),
  input_hash TEXT NOT NULL,
  projection_version TEXT NOT NULL,
  artifact_id TEXT NOT NULL REFERENCES artifacts(artifact_id),
  created_at TEXT NOT NULL
);
