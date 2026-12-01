CREATE TABLE import_previews (
  token TEXT PRIMARY KEY,
  source_content TEXT NOT NULL,
  format TEXT NOT NULL CHECK (format IN ('json', 'jsonl')),
  metadata_json TEXT,
  source_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  imported_dataset_id TEXT REFERENCES datasets(dataset_id),
  imported_policy TEXT
);
ALTER TABLE reviews ADD COLUMN import_warnings_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE reviews ADD COLUMN source_rows_json TEXT NOT NULL DEFAULT '[]';
CREATE INDEX import_previews_expiry ON import_previews(expires_at);
ALTER TABLE datasets ADD COLUMN import_report_json TEXT NOT NULL DEFAULT '{}';
