-- グループ（内部名 team）。表の名前に groups は使わない（SQLite のキーワードのため）。
-- 既存の行は書き換えない。goals に足す欄は既存の行ですべて NULL（= 個人のゴール）になる。
CREATE TABLE teams (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 64 AND name = trim(name)),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  deleted_at TEXT
);

-- 招待リンクの元の文字列は保存せず、SHA-256 の16進だけを持つ。
CREATE TABLE team_invitations (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
  role TEXT NOT NULL CHECK (role IN ('editor', 'viewer')),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  used_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  revoked_at TEXT
);
CREATE INDEX idx_team_invitations_team_created ON team_invitations(team_id, created_at);

CREATE TABLE team_members (
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('admin', 'editor', 'viewer')),
  display_name TEXT NOT NULL CHECK (length(trim(display_name)) BETWEEN 1 AND 64 AND display_name = trim(display_name)),
  joined_at TEXT NOT NULL,
  invitation_id TEXT REFERENCES team_invitations(id),
  PRIMARY KEY (team_id, user_id)
);
CREATE INDEX idx_team_members_user ON team_members(user_id);

ALTER TABLE goals ADD COLUMN team_id TEXT REFERENCES teams(id);
ALTER TABLE goals ADD COLUMN assignee_user_id TEXT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE goals ADD COLUMN updated_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX idx_goals_team_parent_sort ON goals(team_id, parent_id, sort_order);
