-- 出す係の試し用。見るだけの窓（VIEW）を 1 つ足すだけで、既存の表と行には触らない。
-- 出す係は「足すだけ」と確かめられない文なので、持ち主の「出して」を待つ。本番には出さず、札を閉じて終わる。
CREATE VIEW IF NOT EXISTS gate_trial_view AS SELECT 1 AS ok;
