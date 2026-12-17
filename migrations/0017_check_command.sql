-- 完成の確かめコマンド（タスクを速く回す仕組みの段 4）。依頼に 1 行の確かめコマンドを書けるようにし、
-- 受け取り役が動かした結果（合格・不合格・出力の最後・動かした回数）を結果と同じ書き込みで残す。
-- 足すだけの更新で、今ある依頼は確かめなし（NULL・0）になる。コマンドの中身の決まり（先頭の語など）はアプリが確かめる。
ALTER TABLE claude_requests ADD COLUMN check_command TEXT CHECK (check_command IS NULL OR length(check_command) BETWEEN 1 AND 500);
ALTER TABLE claude_requests ADD COLUMN check_status TEXT CHECK (check_status IS NULL OR check_status IN ('passed', 'failed'));
ALTER TABLE claude_requests ADD COLUMN check_output TEXT CHECK (check_output IS NULL OR length(check_output) <= 4000);
ALTER TABLE claude_requests ADD COLUMN check_attempts INTEGER NOT NULL DEFAULT 0 CHECK (check_attempts BETWEEN 0 AND 9);
