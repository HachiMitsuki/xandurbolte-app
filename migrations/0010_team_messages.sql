-- グループのチャット（1 グループに 1 部屋）。既存の行は書き換えない。足す欄は既存の行ですべて 0 になる。
-- 発言にはグループの中の通し番号（seq）を付け、グループの行に最後の番号を持たせる。
-- 所属の確かめで読むグループの行だけで「新しい発言があるか」「未読があるか」が分かり、発言の表を読まずに済む。
ALTER TABLE teams ADD COLUMN last_message_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_message_seq >= 0);
ALTER TABLE team_members ADD COLUMN last_read_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_read_seq >= 0);

CREATE TABLE team_messages (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL CHECK (length(trim(text)) BETWEEN 1 AND 2000 AND text = trim(text)),
  created_at TEXT NOT NULL,
  deleted_at TEXT,
  -- AI の口から送ったときの鍵の名前。人が送ったときは NULL。
  ai_name TEXT
);
-- 新しい分・前の分・最新を、この索引の順に必要な件数だけ読む。
CREATE UNIQUE INDEX idx_team_messages_team_seq ON team_messages(team_id, seq);
