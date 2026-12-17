-- パソコンをつなぐ鍵（xbc_）。短い時間だけ・1 回だけ使える。足すだけで、既存の表と行は変えない。
-- 鍵の元の文字列は保存せず、SHA-256 の 16 進だけを持つ。
CREATE TABLE machine_connect_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
  goal_id TEXT REFERENCES goals(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  machine_id TEXT REFERENCES machines(id) ON DELETE SET NULL,
  announced_at TEXT,
  revoked_at TEXT
);
CREATE INDEX idx_machine_connect_codes_user ON machine_connect_codes(user_id);
CREATE INDEX idx_machine_connect_codes_machine ON machine_connect_codes(machine_id);
