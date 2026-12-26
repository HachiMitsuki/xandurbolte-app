-- 受け取り役が最後に送った「照合OKを受け付けている」。決めるのはパソコンの設定。
ALTER TABLE machines ADD COLUMN vouch INTEGER NOT NULL DEFAULT 0 CHECK (vouch IN (0, 1));
