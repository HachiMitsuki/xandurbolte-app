-- だれでも登録できるサーバー向け。登録の回線の印（生の IP ではない）と、規約に同意した時刻。足すだけ。
ALTER TABLE users ADD COLUMN signup_ip_hash TEXT;
ALTER TABLE users ADD COLUMN terms_accepted_at TEXT;
CREATE INDEX idx_users_created_at ON users(created_at);
CREATE INDEX idx_users_signup_ip ON users(signup_ip_hash, created_at);
