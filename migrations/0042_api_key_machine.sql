-- パソコンをつなぐときに自動で作った AI の鍵に、どのパソコンの物かを記録する。足すだけで、既存の行は変えない。
-- パソコンを外すときに、この記録がある鍵だけを使えなくする（名前や作った時刻では推し量らない）。
-- NULL＝人が作った鍵・OAuth の鍵・前の版でできた鍵。パソコンを外しても変えない。
ALTER TABLE api_keys ADD COLUMN machine_id TEXT;
CREATE INDEX idx_api_keys_machine ON api_keys(machine_id) WHERE machine_id IS NOT NULL;
