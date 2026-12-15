-- 依頼を進める Claude のモデルに haiku を足し、考える深さ（effort）の欄を足す。
-- SQLite は列の CHECK を書き換えられないので、表を作り直して写す。今ある依頼の行はそのまま残る
-- （前からある依頼の effort は NULL＝指定なし。model の NULL もそのまま）。
-- この表を参照する表は無いので、作り直しの途中でほかの表の外部キーには触れない。
CREATE TABLE claude_requests_new (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  machine_id TEXT NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  text TEXT NOT NULL DEFAULT '' CHECK (length(text) <= 4000),
  requested_by TEXT NOT NULL CHECK (length(requested_by) BETWEEN 1 AND 64),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'waiting', 'done', 'failed', 'canceled')),
  pending_text TEXT CHECK (pending_text IS NULL OR length(pending_text) <= 4000),
  claude_session_id TEXT,
  result TEXT CHECK (result IS NULL OR length(result) <= 20000),
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  model TEXT CHECK (model IS NULL OR model IN ('haiku', 'sonnet', 'opus', 'fable')),
  effort TEXT CHECK (effort IS NULL OR effort IN ('low', 'medium', 'high', 'xhigh'))
);
INSERT INTO claude_requests_new (id, user_id, goal_id, machine_id, text, requested_by, status, pending_text, claude_session_id,
    result, error, created_at, updated_at, started_at, finished_at, model)
  SELECT id, user_id, goal_id, machine_id, text, requested_by, status, pending_text, claude_session_id,
    result, error, created_at, updated_at, started_at, finished_at, model FROM claude_requests;
DROP TABLE claude_requests;
ALTER TABLE claude_requests_new RENAME TO claude_requests;
CREATE INDEX idx_claude_requests_machine_status_created ON claude_requests(machine_id, status, created_at);
CREATE INDEX idx_claude_requests_goal_created ON claude_requests(goal_id, created_at);
