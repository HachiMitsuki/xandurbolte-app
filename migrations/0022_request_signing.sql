ALTER TABLE users ADD COLUMN signing_required INTEGER NOT NULL DEFAULT 0 CHECK (signing_required IN (0, 1));

CREATE TABLE signer_offers (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  kty TEXT NOT NULL CHECK (kty = 'RSA'),
  n TEXT NOT NULL,
  e TEXT NOT NULL,
  key_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_signer_offers_user_created ON signer_offers(user_id, created_at);

-- CHECK を広げるために作り直す。既存の依頼は署名なし。
CREATE TABLE claude_requests_new (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  text TEXT NOT NULL DEFAULT '' CHECK (length(text) <= 4000),
  requested_by TEXT NOT NULL CHECK (length(requested_by) BETWEEN 1 AND 64),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('signing', 'queued', 'running', 'waiting', 'done', 'failed', 'canceled')),
  pending_text TEXT CHECK (pending_text IS NULL OR length(pending_text) <= 4000),
  claude_session_id TEXT,
  result TEXT CHECK (result IS NULL OR length(result) <= 20000),
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  model TEXT CHECK (model IS NULL OR model IN ('haiku', 'sonnet', 'opus', 'fable')),
  effort TEXT CHECK (effort IS NULL OR effort IN ('low', 'medium', 'high', 'xhigh')),
  target TEXT NOT NULL DEFAULT 'machine' CHECK (target IN ('machine', 'any')),
  lease_until TEXT,
  stale_notified_at TEXT,
  check_command TEXT CHECK (check_command IS NULL OR length(check_command) BETWEEN 1 AND 500),
  check_status TEXT CHECK (check_status IS NULL OR check_status IN ('passed', 'failed')),
  check_output TEXT CHECK (check_output IS NULL OR length(check_output) <= 4000),
  check_attempts INTEGER NOT NULL DEFAULT 0 CHECK (check_attempts BETWEEN 0 AND 9),
  signed_request TEXT,
  signed_reply TEXT,
  -- 文がどの口から来たか（app＝アプリの画面・ai＝AI の鍵・auto＝つながりのテスト）。署名の画面で AI の文だと分かるように出す。
  requested_via TEXT NOT NULL DEFAULT 'app' CHECK (requested_via IN ('app', 'ai', 'auto')),
  -- 返事（pending_text）を書いた人と口。依頼した人と別のことがある（本人の依頼に AI が返事を書くなど）。
  pending_by TEXT CHECK (pending_by IS NULL OR length(pending_by) BETWEEN 1 AND 64),
  pending_via TEXT CHECK (pending_via IS NULL OR pending_via IN ('app', 'ai', 'auto'))
);
-- 既存の依頼の口は、それまでの決まった名前から戻す（画面は「本人」・つながりのテストは決まった名前・ほかは AI の鍵の名前）。
-- 既存の返事を書いた人は記録が無いので null のまま（署名待ちになるのはこの後の返事だけで、その返事は必ず書いた人を残す）。
INSERT INTO claude_requests_new (id, user_id, goal_id, machine_id, text, requested_by, status, pending_text, claude_session_id,
    result, error, created_at, updated_at, started_at, finished_at, model, effort, target, lease_until, stale_notified_at,
    check_command, check_status, check_output, check_attempts, requested_via)
  SELECT id, user_id, goal_id, machine_id, text, requested_by, status, pending_text, claude_session_id,
    result, error, created_at, updated_at, started_at, finished_at, model, effort, target, lease_until, stale_notified_at,
    check_command, check_status, check_output, check_attempts,
    CASE WHEN requested_by = '本人' THEN 'app' WHEN requested_by = 'サンダーボルト（つながりの確かめ）' THEN 'auto' ELSE 'ai' END
  FROM claude_requests;
DROP TABLE claude_requests;
ALTER TABLE claude_requests_new RENAME TO claude_requests;
CREATE INDEX idx_claude_requests_machine_status_created ON claude_requests(machine_id, status, created_at);
CREATE INDEX idx_claude_requests_goal_created ON claude_requests(goal_id, created_at);
CREATE INDEX idx_claude_requests_user_status_created ON claude_requests(user_id, status, created_at);

-- push_outbox.event_seq と push_state の続き位置を保つ。消えた末尾の番号も再利用しない。
CREATE TABLE request_events_new (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  goal_id TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('signing', 'done', 'waiting', 'failed', 'check_failed', 'stale', 'merge_conflict', 'limit')),
  summary TEXT NOT NULL CHECK (length(summary) BETWEEN 1 AND 300),
  created_at TEXT NOT NULL,
  read_at TEXT,
  seen_at TEXT
);
INSERT INTO request_events_new (seq, user_id, request_id, goal_id, machine_id, kind, summary, created_at, read_at, seen_at)
  SELECT seq, user_id, request_id, goal_id, machine_id, kind, summary, created_at, read_at, seen_at FROM request_events;
UPDATE sqlite_sequence SET seq = MAX(seq, COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'request_events'), 0))
  WHERE name = 'request_events_new';
DROP TABLE request_events;
ALTER TABLE request_events_new RENAME TO request_events;
CREATE INDEX idx_request_events_user_seq ON request_events(user_id, seq);
CREATE INDEX idx_request_events_user_unread ON request_events(user_id, read_at, seq);
CREATE INDEX idx_request_events_user_seen ON request_events(user_id, seen_at, seq);
CREATE INDEX idx_push_waiting_time ON request_events(created_at) WHERE kind = 'waiting';
CREATE INDEX idx_push_request_seq ON request_events(request_id, seq);
