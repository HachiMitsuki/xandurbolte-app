-- スマホで本人が見た時刻。人と話す AI が伝えた印（read_at）とは別に付ける。
ALTER TABLE request_events ADD COLUMN seen_at TEXT;
CREATE INDEX idx_request_events_user_seen ON request_events(user_id, seen_at, seq);
-- 返事待ちの見回りは直近 7 日分だけをたどる。同じ依頼がもう一度返事待ちになったら最後の回だけを使う。
CREATE INDEX idx_push_waiting_time ON request_events(created_at) WHERE kind = 'waiting';
CREATE INDEX idx_push_request_seq ON request_events(request_id, seq);

-- 端末は Google が発行した宛先ごとに 1 行。外した端末は止めておき、登録し直すとまた使える。
CREATE TABLE push_devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('android')),
  token TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_sent_at TEXT,
  disabled_at TEXT,
  disabled_reason TEXT
);
CREATE INDEX idx_push_devices_user ON push_devices(user_id, disabled_at);

-- 知らせと、返事待ちをもう一度知らせる各回に 1 行ずつ。送っている途中で止まっても、期限のあとに取り直せる。
CREATE TABLE push_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event_seq INTEGER NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('event','reminder')),
  reminder_no INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('pending','sending','sent','failed','skipped')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  lease_until TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  UNIQUE (event_seq, purpose, reminder_no)
);
CREATE INDEX idx_push_due ON push_outbox(status, next_attempt_at);
CREATE INDEX idx_push_user ON push_outbox(user_id, created_at);

-- すでにある知らせの末尾から始める。見回りの間隔はすべての入口で共通。
CREATE TABLE push_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO push_state (key, value) SELECT 'event_cursor', CAST(COALESCE(MAX(seq), 0) AS TEXT) FROM request_events;
INSERT INTO push_state (key, value) VALUES ('tick_until', '1970-01-01T00:00:00.000Z');
