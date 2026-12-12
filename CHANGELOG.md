# 変わったこと

新しい版を上に足します。決まりは `RELEASING.md`。

## 1.0.0（2026-12-12・最初の配る版）

- 持ち主の本番（`deploy/grok-ask`）と `main` をそろえた。グループのチャット・議事録・文字起こし（Workers AI）、Grok に X のことを聞く道具が `main` に入った
- 表の更新: `0011_team_minutes`（議事録）・`0012_grok_questions`（Grok の質問）
- 画面に版を出し、新しい版があれば帯で知らせる（更新の入口は GitHub の写しの「Sync fork」）
- 表の更新は、新しい版が最初に動いたときにアプリが自分で当てる（wrangler で手で当てなくてよい。止めるには `AUTO_MIGRATE=off`）
- サーバーに GitHub の鍵を入れておけば、帯の「今すぐ更新する」1 押しで新しい版にできる（鍵が無ければ GitHub を開く）
- 使ってよい条件（ライセンス）を PolyForm Internal Use License 1.0.0 にした（LICENSE.md）。自分と自分の会社の中で使う・直すのはよい、配る・売るのはダメ
