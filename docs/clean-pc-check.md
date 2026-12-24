# まっさらなパソコンでの点検

Windows では `pwsh -File scripts/sandbox/auto-check.ps1`、Mac では `bash scripts/mac/clean-check.sh public/downloads/xandurbolte-receiver-macos public/downloads/receiver.json` で、配布した受け取り役が依頼を 1 件受けて返し、登録を外せるか分かります。

| 自動で分かること | 本人が確かめること |
| --- | --- |
| Windows でのパソコン版の導入、起動、削除、同梱の受け取り役の登録と削除 | ブラウザから入れたときの SmartScreen の警告と画面の見え方 |
| AI がないときと未ログインのときに、接続前に止まるか | 本物の Claude Code・Codex のログインと「PCとつなぐ」が緑になるまで |
| 偽の Claude と同じ PC 内の偽サーバーでの往復、Mac 版の両 CPU 対応 | Mac で最初に出る許可の画面と、実際の依頼の往復 |

## Windows で自動点検

リポジトリの先頭で、この文書の最初にある Windows のコマンドを実行します。約 30 秒で終わります。窓が 1 つ開きます。操作は不要です。終了時に閉じます。残して調べる場合は `-KeepOpen` を付け、最後に表示された停止コマンドを使います。

- `RESULT=PASS` は実施分がすべて成功、`RESULT=FAIL` は失敗です。最初の `NG` とその理由から見ます。終了番号 2 は機能か wsb が未準備、3 は別のサンドボックスが使用中です。
- `.cache/sandbox-auto/xb-out` に結果の `result.json`、起動時の写真 `desktop.png`、通信の道と時刻を記した `events.txt` が残ります。前回分は日時付きです。起動前の失敗は端末で確認します。
- `receiver-sha256` は配布ファイルと receiver.json の組み合わせ、`desktop-open` は窓の中に画面が実際に描かれたか（開く前の画面と比べ、色の数も数えます）、`receiver-round-trip` は claim と finish の記録を確認します。時間切れは既定で 420 秒です。

## Windows で本人が通す手順

1. 未設定なら本人が `scripts/sandbox/enable-windows-sandbox.cmd` を開き、依頼が動いていない時に自分で再起動します。機能の有効化には管理者の許可が必要で、再起動すると実行中の依頼が止まります。
2. `pwsh -File scripts/sandbox/new-sandbox-kit.ps1 -Installer public/downloads/Xandurbolte_x64-setup.exe` を実行し、表示された `xandurbolte-test.wsb` を開きます。
3. 開いた `guide.txt` に沿い、確認専用のアカウントで「PCとつなぐ」から Claude Code にログインし、緑になるまで確認します。Codex は別の新しい環境でログインし、パソコン版から接続します。終了後は確認用の PC を一覧から外します。
4. SmartScreen は別途、まっさらな Windows のブラウザから配布物を保存して開き、警告を記録します。共有からの自動導入では表示が異なります。

## Mac

手元ではログイン中のターミナルで、この文書の最初にある Mac のコマンドを実行します。設定と鍵は一時フォルダ、常駐は点検専用の名前を使います。`SKIP` は未確認です。固定の場所に AI があるときは「AI なし」を省きます。

GitHub の Mac は公開リポジトリに出して初めて動きます。対象は next・release への push、v で始まるタグ、手動実行です。組み立て直後のファイルを使うため配布用 SHA-256 との比較は省きます。両 CPU の収録を調べますが、動作を試すのは実行機の CPU だけです。

本人は既存の常駐がない確認用の Mac で配布物をダウンロードし、初回の許可の表示を記録します。Claude Code にログインし、確認用アカウントの接続案内に従って登録します。緑の表示と返信 1 件を確かめ、`./xandurbolte-receiver-macos --uninstall --remove-config` で外します。

## 記録

| 日付 | 版 | どこで | 結果 |
| --- | --- | --- | --- |
| 2026-12-24 | パソコン版 0.3.6・受け取り役 0.4.0 | Windows サンドボックス（Windows 11） | `RESULT=PASS`・11 項目・30 秒。写真で、つなぐ先を入れる画面が出ていることも確認 |
| 2026-12-24 | 受け取り役を 1 バイト変えた写し | 同じ | `receiver-sha256` だけが NG になり、先へ進まず止まる（期待どおり） |
| 2026-12-24 | 受け取り役を、指紋は合うがプログラムでないファイルに替えた写し | 同じ | 受け取り役の 5 項目が NG、ほかは OK（期待どおり） |
| まだ | — | Mac | 台本の文法と偽サーバーの動きだけ確認。実物の Mac では動かしていない |
