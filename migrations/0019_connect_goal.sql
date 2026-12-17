-- 「PCとつなぐ」ゴール。足すだけで、既存の表と行は変えない。
-- users: その人の「PCとつなぐ」ゴールの ID と、用意した時刻（空ならまだ用意していない）。
ALTER TABLE users ADD COLUMN connect_goal_id TEXT;
ALTER TABLE users ADD COLUMN connect_goal_offered_at TEXT;
-- machine_connect_codes: つながったあとに作るテストの依頼の ID（依頼が終わったときに引くので索引を張る）。
ALTER TABLE machine_connect_codes ADD COLUMN test_request_id TEXT;
CREATE INDEX idx_machine_connect_codes_test ON machine_connect_codes(test_request_id);
