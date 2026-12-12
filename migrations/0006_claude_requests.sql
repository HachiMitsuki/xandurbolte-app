CREATE TABLE machines (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 64 AND name = trim(name)),
  key_hash TEXT NOT NULL UNIQUE CHECK (length(key_hash) = 64 AND key_hash NOT GLOB '*[^0-9a-f]*'),
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  revoked_at TEXT,
  UNIQUE (user_id, name)
);

CREATE TABLE claude_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  text TEXT NOT NULL DEFAULT '' CHECK (length(text) <= 4000),
  requested_by TEXT NOT NULL CHECK (length(requested_by) BETWEEN 1 AND 64),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'waiting', 'done', 'failed', 'canceled')),
  pending_text TEXT CHECK (pending_text IS NULL OR length(pending_text) <= 4000),
  claude_session_id TEXT,
  result TEXT CHECK (result IS NULL OR length(result) <= 20000),
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE INDEX idx_claude_requests_machine_status_created ON claude_requests(machine_id, status, created_at);
CREATE INDEX idx_claude_requests_goal_created ON claude_requests(goal_id, created_at);
