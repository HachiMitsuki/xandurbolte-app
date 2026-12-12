CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 64 AND name = trim(name)),
  key_hash TEXT NOT NULL UNIQUE CHECK (length(key_hash) = 64 AND key_hash NOT GLOB '*[^0-9a-f]*'),
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
CREATE INDEX idx_api_keys_user ON api_keys(user_id, revoked_at);

ALTER TABLE goals ADD COLUMN last_ai_at TEXT;
ALTER TABLE goals ADD COLUMN last_ai_name TEXT;
ALTER TABLE goal_comments ADD COLUMN ai_name TEXT;
ALTER TABLE goal_body_versions ADD COLUMN source TEXT;
