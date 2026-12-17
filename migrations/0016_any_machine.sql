-- 空いたパソコンが拾う（タスクを速く回す仕組みの段 2）。列と索引を足すだけで、今ある表は作り直さない。
-- target: 'machine' は今までどおり名指しのパソコンだけが取る。'any' は「どのパソコンでもよい」。
--   machine_id は必須のまま（SQLite は NOT NULL を後から外せず、外すには表の作り直しが要るため）。
--   'any' の依頼の machine_id は、頼んだ時点で使えるパソコンの 1 つを仮に入れ、取り出したパソコンが自分に書き換える。
--   取り出した時点で 'machine' に戻す（返事の続きは、会話の記録がある最初のパソコンに固定するため）。
-- lease_until: 先取りの期限。新しい受け取り役が取った依頼にだけ入り、60 秒ごとの「生きている」知らせで 15 分先へ延ばす。
--   過ぎたら知らせ箱に「パソコンから知らせが無い」（stale）を 1 回だけ出す。状態は変えず、自動で回し直さない。
--   古い受け取り役（知らせを送らない）が取った依頼は NULL のまま（期限を見ない＝今までどおり）。
-- stale_notified_at: stale を出した時刻（同じ依頼に 2 回出さないため）。期限が延びたら NULL に戻す。
-- machines.running_count / capacity: 受け取り役が取り出しと「生きている」知らせのたびに送る、今動かしている件数と上限。
--   古い受け取り役は送らないので 0 と 1 のまま（＝空いている扱い・今までどおり）。
ALTER TABLE claude_requests ADD COLUMN target TEXT NOT NULL DEFAULT 'machine' CHECK (target IN ('machine', 'any'));
ALTER TABLE claude_requests ADD COLUMN lease_until TEXT;
ALTER TABLE claude_requests ADD COLUMN stale_notified_at TEXT;
ALTER TABLE machines ADD COLUMN running_count INTEGER NOT NULL DEFAULT 0 CHECK (running_count BETWEEN 0 AND 99);
ALTER TABLE machines ADD COLUMN capacity INTEGER NOT NULL DEFAULT 1 CHECK (capacity BETWEEN 1 AND 3);
-- 取り出し（その人の待ちの依頼）・期限切れの見回り（その人の動いている依頼）を、人と状態で絞って読む。
CREATE INDEX idx_claude_requests_user_status_created ON claude_requests(user_id, status, created_at);
