-- グループの議事録と、文字起こしの使った秒数。既存の行は書き換えない。
-- 一覧は (team_id, held_on, id) の索引の順に必要な件数だけ読む。本文は 1 件を開いたときだけ読む。
CREATE TABLE team_minutes (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 128 AND title = trim(title)),
  held_on TEXT NOT NULL CHECK (length(held_on) = 10 AND held_on GLOB '[0-9][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]'),
  attendees TEXT NOT NULL DEFAULT '' CHECK (length(attendees) <= 1000),
  body TEXT NOT NULL DEFAULT '' CHECK (length(body) <= 100000),
  -- つなぐゴール（同じグループのゴール）。無くてよい。
  goal_id TEXT REFERENCES goals(id) ON DELETE SET NULL,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT,
  -- 直すたびに 1 増やす。画面は読んだときの版を送り、間に別の人が直していたら保存しない。
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_ai_at TEXT,
  last_ai_name TEXT
);
CREATE INDEX idx_team_minutes_team_held ON team_minutes(team_id, held_on, id);

-- 文字起こしの料金が走らないよう、グループごと・日本時間の日ごとに使った秒数を数える。
CREATE TABLE team_transcription_usage (
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  seconds INTEGER NOT NULL DEFAULT 0 CHECK (seconds >= 0),
  PRIMARY KEY (team_id, day)
);
