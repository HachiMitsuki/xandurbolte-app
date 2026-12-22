-- 箱（署名なしで動かしてよい依頼。docs/request-signing.md §9）。足すだけで、今ある依頼とパソコンは 0（今までどおり）になる。
-- claude_requests.box: 1 なら、箱を許しているパソコンだけが取り、受け取り役が箱（コマンドも外のファイルも使えない形）の中で動かす。
-- machines.box: 受け取り役が最後に送った「箱の依頼を受け付けている」。決めるのはパソコンの設定で、サーバーからは変えられない。
ALTER TABLE claude_requests ADD COLUMN box INTEGER NOT NULL DEFAULT 0 CHECK (box IN (0, 1));
ALTER TABLE machines ADD COLUMN box INTEGER NOT NULL DEFAULT 0 CHECK (box IN (0, 1));
