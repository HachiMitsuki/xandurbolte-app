-- パスワードを作り直すための印。本人と持ち主が 1 つずつ持てる。既存の表と行は変えない。
CREATE TABLE password_recovery_codes (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('self', 'owner')),
  code_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  PRIMARY KEY (user_id, kind),
  CHECK ((kind = 'self' AND expires_at IS NULL) OR (kind = 'owner' AND expires_at IS NOT NULL))
);
