CREATE TABLE terms_consents (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  version TEXT NOT NULL CHECK (length(version) = 10),
  consented_at TEXT NOT NULL,
  via TEXT NOT NULL CHECK (via IN ('signup', 'notice')),
  PRIMARY KEY (user_id, version)
);

-- 見られた人が退会しても記録が消えないよう、users への参照は付けない。
-- 残すのは日時と、だれの・どのゴールや依頼かを示す ID だけ。メールや見た中身は残さない。
CREATE TABLE admin_view_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_user_id TEXT NOT NULL,
  target_user_id TEXT,
  what TEXT NOT NULL CHECK (what IN ('unlock', 'users', 'goals', 'requests')),
  item_ids TEXT NOT NULL DEFAULT '[]',
  viewed_at TEXT NOT NULL
);
