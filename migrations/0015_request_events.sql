-- 知らせ箱（タスクを速く回す仕組みの段 1）。Claude への依頼が終わった・返事待ちになった・失敗したときに、
-- パソコンが結果を返したのと同じ書き込み（finish の batch）で 1 行ずつ入る。結果を保存できなかったときは入らない。
-- 頼んだ本人（user_id）だけが読む。人と話す AI（Claude Duet など）が list_request_events で読み、
-- mark_request_events_read で読んだ印（read_at）を付ける。足すだけの更新で、今ある表には触れない。
-- 依頼の表は作り直すことがある（0013）ので、request_id・goal_id・machine_id には外部キーを付けない
-- （依頼の表を作り直しても、この表の行は消えず、作り直しも止めない）。読むときは今のゴールの見え方で絞る。
-- kind は今は done・waiting・failed だけを入れる。残りは後の段（確かめの不合格・PC から知らせが無い・取り込みのぶつかり・枠切れ）で使う。
-- 列の CHECK はあとで書き換えられない（表の作り直しになる）ので、設計書 5-3 の 7 つを先に入れておく。
CREATE TABLE request_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  goal_id TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('done', 'waiting', 'failed', 'check_failed', 'stale', 'merge_conflict', 'limit')),
  summary TEXT NOT NULL CHECK (length(summary) BETWEEN 1 AND 300),
  created_at TEXT NOT NULL,
  read_at TEXT
);
-- 番号の順に読む（読んだ物も含めるとき）。
CREATE INDEX idx_request_events_user_seq ON request_events(user_id, seq);
-- まだ読んでいない物だけを番号の順に読む・まとめて既読にする。読んだ行が増えても、読んでいない行だけをたどる。
CREATE INDEX idx_request_events_user_unread ON request_events(user_id, read_at, seq);
