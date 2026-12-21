-- MCP でパソコンを足した AI の鍵を記録し、その鍵を取り消すときにパソコンも外す。
-- 画面や「PCとつなぐ」で足したパソコンと、以前からあるパソコンは NULL のまま、どの鍵にも結ばない。
ALTER TABLE machines ADD COLUMN created_by_key_id TEXT;
CREATE INDEX idx_machines_created_by_key ON machines(created_by_key_id) WHERE created_by_key_id IS NOT NULL;
