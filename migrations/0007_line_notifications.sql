CREATE TABLE line_notifications (
  event_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('handoff', 'held', 'limit_notice')),
  status TEXT NOT NULL CHECK (status IN ('reserved', 'sent', 'failed', 'skipped_limit')),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_line_notifications_created_at ON line_notifications(created_at);
