-- 既存の鍵は依頼を出せるままにし、新しい OAuth の許可では本人が選んだときだけ認める。
ALTER TABLE api_keys ADD COLUMN can_request INTEGER NOT NULL DEFAULT 1 CHECK (can_request IN (0, 1));
ALTER TABLE api_keys ADD COLUMN expires_at TEXT;
ALTER TABLE oauth_codes ADD COLUMN can_request INTEGER NOT NULL DEFAULT 0 CHECK (can_request IN (0, 1));
