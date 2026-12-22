-- ログインのパスキー。足すだけで、既存の表と行は変えない。
-- パスキーは登録した住所（rp_id）でしか働かないので、行に残してログインで突き合わせる。
CREATE TABLE passkeys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rp_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  alg INTEGER NOT NULL CHECK (alg IN (-7, -257)),
  public_key TEXT NOT NULL,
  sign_count INTEGER NOT NULL DEFAULT 0,
  -- 登録時の旗 BE（写しを作れる鍵なら 1）。ログインで突き合わせる。
  backup_eligible INTEGER NOT NULL CHECK (backup_eligible IN (0, 1)),
  created_at TEXT NOT NULL,
  last_used_at TEXT
);
CREATE INDEX idx_passkeys_user ON passkeys(user_id, created_at);

-- 合言葉（challenge）の署名に使う乱数。1 行だけ。
CREATE TABLE passkey_secret (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  secret TEXT NOT NULL
);

-- 使い終わった合言葉。同じ合言葉を 2 回通さないため。期限が切れた行は消す。
CREATE TABLE passkey_used_challenges (
  hash TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
);
