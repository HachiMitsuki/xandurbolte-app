CREATE TABLE goals (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES goals(id),
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 128 AND title = trim(title)),
  ideal TEXT NOT NULL DEFAULT '' CHECK (length(ideal) <= 4000),
  body TEXT NOT NULL DEFAULT '' CHECK (length(body) <= 100000),
  status TEXT NOT NULL DEFAULT 'none' CHECK (status IN ('none', 'doing')),
  due_date TEXT CHECK (due_date IS NULL OR (
    due_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
    AND substr(due_date, 1, 4) BETWEEN '0001' AND '9999'
    AND date(due_date, '+0 days') IS NOT NULL AND date(due_date, '+0 days') = due_date
  )),
  completed_at TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);

CREATE INDEX idx_goals_user_parent_sort ON goals(user_id, parent_id, sort_order);
CREATE INDEX idx_goals_parent ON goals(parent_id);

CREATE TABLE goal_body_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_goal_body_versions_goal ON goal_body_versions(goal_id, id DESC);

CREATE TABLE goal_comments (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL CHECK (length(trim(text)) BETWEEN 1 AND 4000 AND text = trim(text)),
  created_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX idx_goal_comments_goal ON goal_comments(goal_id, created_at);
