-- Grok（Bot・xAI API）への質問と返事。頼んだ本人にだけ見える。
CREATE TABLE grok_questions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  question TEXT NOT NULL CHECK (length(question) BETWEEN 1 AND 4000),
  x_handles TEXT CHECK (x_handles IS NULL OR length(x_handles) <= 400),
  from_date TEXT,
  to_date TEXT,
  model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 64),
  via TEXT NOT NULL DEFAULT 'api' CHECK (via IN ('api', 'bot')),
  requested_by TEXT NOT NULL CHECK (length(requested_by) BETWEEN 1 AND 64),
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
  answer TEXT CHECK (answer IS NULL OR length(answer) <= 20000),
  citations TEXT,           -- JSON の配列 [{"url":"…","title":"…"}]（最大 30 件）
  error TEXT CHECK (error IS NULL OR length(error) <= 500),
  posts_fetched INTEGER,
  cost_usd_ticks INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX idx_grok_questions_user_created ON grok_questions(user_id, created_at);
