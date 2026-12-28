-- 「署名と照合の設定を、本人の確認なしに変えさせない」パソコンの公開鍵（Windows Hello の鍵の n）と、付けた・消したときに本人が署名した時刻。
-- 足すだけで、既存の行は変えない。1 度入ると、その鍵の署名が無いと消せない。パソコンの中の設定を消されても、受け取り役が気づけるようにするため（docs/in-app-setup.md §3）。
ALTER TABLE machines ADD COLUMN guard_key TEXT;
ALTER TABLE machines ADD COLUMN guard_at TEXT;
