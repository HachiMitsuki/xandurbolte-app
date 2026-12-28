import { codexMacNote, codexPasteStopped, desktopButtonLabel } from './connect-guide';

/** 「PCとつなぐ」ゴールの中身（サーバーが作る）と、つなぐ状況の形。 */
export const connectGoalTitle = 'PCとつなぐ（このパソコンで Claude に頼めるようにする）';
export const connectGoalIdeal = 'ゴールの画面で「Claude に頼む」を押すと、自分のパソコンの Claude Code が動き、結果がここに返る。';
export const connectGoalBody = `このゴールの画面の「つなぐ」パネルで、指示文をコピーして自分の Claude Code に貼ると、AI がこのパソコンに「受け取り役」を入れます。

Codex を使う人は、指示文ではなく、Windows のパソコン版でこのゴールを開き「${desktopButtonLabel}」を押してください（${codexPasteStopped}）。${codexMacNote}

## 何が入るか
- 受け取り役（小さな常駐プログラム）。ログオンしている間、1 分おきにサーバーへ依頼を見に行きます。
- 「Claude に頼む」の依頼は、このパソコンの Claude Code（無ければ Codex）が確認なしで動かします。パソコン版の「${desktopButtonLabel}」で依頼の署名を入れたパソコンでは、あなたが署名した依頼と、AI が元の会話と照合できた依頼だけが動きます。

## つながると
- このゴールに「つながりました」と書かれ、テストの依頼が自動で 1 件出ます。テストが終わるとこのゴールが自動で完了します。

## 外すとき
- パソコン版（Windows）では、画面右下の時計の近くのアイコンを右クリックします。「セットアップ」があれば、その中の「このパソコンを外す」を押します。「セットアップ」が無いときや Mac では、受け取り役を --uninstall --remove-config で動かすと、止めて設定も消えます。つなぐときに作った AI の鍵も使えなくなります。
- Claude Code に残る設定の消し方は、使い方の案内の「やめるとき」にあります。

## このゴールについて
- 消してかまいません。消したあとは、AI の口の画面のボタンから作り直せます。`;

export const connectTestText = 'つながりの確かめです。『テストOK』とだけ返してください。ファイルやゴールは変えないでください。';
export const connectTestRequestedBy = 'Yuirelay（つながりの確かめ）';

export interface ConnectStatus {
  goal_id: string | null;
  code: { expires_at: string } | null;
  /** added_at はそのパソコンをつないだ時刻（「まだ来ない」の経過を数える）。 */
  machine: { id: string; name: string; seen: boolean; added_at: string } | null;
  test: { id: string; status: string; error: string | null } | null;
}
