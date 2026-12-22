-- パスワードの確かめの回数制限。足すだけで、既存の表と行は変えない。
-- 確かめる前に 1 行足し、合っていたら消す（残るのは失敗だけ）。1 時間たった行は、次の確かめのときに消す。
-- メール・回線（IP）はそのまま残さず、サーバーの乱数を混ぜた印（HMAC-SHA-256）だけを入れる。
-- id は受け付けた順の番号。合っていたときに、あとから来た分まで消さないために使う（番号は使い回さない）。
CREATE TABLE password_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  who_hash TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_password_attempts_who ON password_attempts(who_hash, created_at);
CREATE INDEX idx_password_attempts_ip ON password_attempts(ip_hash, created_at);
CREATE INDEX idx_password_attempts_time ON password_attempts(created_at);
