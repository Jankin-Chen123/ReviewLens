CREATE TABLE product_title_profiles (
  cache_key TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_hash TEXT NOT NULL,
  fields_json TEXT NOT NULL
);
CREATE TABLE run_product_titles (
  run_id TEXT NOT NULL REFERENCES runs(run_id),
  title TEXT NOT NULL,
  cache_key TEXT NOT NULL REFERENCES product_title_profiles(cache_key),
  PRIMARY KEY (run_id, title)
);
