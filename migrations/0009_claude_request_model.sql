-- 依頼を進める Claude のモデル。前からある依頼は NULL（指定なし）のまま残す。
ALTER TABLE claude_requests ADD COLUMN model TEXT CHECK (model IS NULL OR model IN ('sonnet', 'opus', 'fable'));
