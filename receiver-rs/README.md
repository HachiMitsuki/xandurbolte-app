# receiver-rs（受付役の Rust 版）

PC に常駐して 60 秒ごとに Xandurbolte の「Claude への依頼」を取りに行き、Claude Code に渡して結果を返す
受付役（`receiver/xandurbolte-receiver.ps1`）を、Rust の 1 つの実行ファイルにしたものです。

**自宅PC は 2026-12-12 からこの Rust 版で本番稼働中です**（受け取り・見えない窓・結果を返す・返事の続き、を確かめ済み）。
事務所PC の本番は、まだ PowerShell 版（PR #50 の版）のままです。

## 元にした版

本番の事務所PC に入っている PowerShell 版は、main ではなく枝 `feat/receiver-in-app` の 049f7f4
（PR #50・未マージ）です。Rust 版はこの版の動きに合わせました（アプリの中の会話で始める `"in_app": true` を含む）。

## 移したもの・移していないもの

| 動き | Rust 版 |
|---|---|
| 60 秒ごとの取り出し（`/api/machine/claim`）・結果の返却（`/finish`）・返せなかった結果の送り直し（`finish.dpapi`） | 移した |
| 画面なし（`claude -p`）で動かす | 移した |
| 見えない窓で動かしてアプリの一覧に出す（`"remote_control": true`）・終わった窓を残す（24 時間・5 つまで） | 移した |
| アプリの中の会話で始める（`"in_app": true`）と、アプリが呼ぶ命令（`--watch-in-app`・`--take-job`・`--take-reply`・`--in-app-ack`） | 移した |
| 返事待ち（最後の行が【返事待ち】）・返事での続き（`--resume`）・モデルの指定 | 移した |
| 依頼の effort を `--effort` で、haiku を含むモデルを `--model` で渡す（2026-12-17 に足した・下の節） | 足した（main の PowerShell 版 PR #64 と同じ値の範囲） |
| 同じ PC で 2 つ動かさない仕組み（mutex）・ログの決まった文・鍵の保存の仕方（DPAPI） | 移した（ファイルは PowerShell 版と相互に読み書きできる） |
| 画面を操作して送信を押す古い形（`"run_in_desktop": true` の UI Automation） | **移していない**。この設定のときは、PowerShell 版が画面を使えなかったときと同じく画面なしで動かす |

今の版との小さな違い:
- 会話の ID が空のまま結果を返すとサーバーが断るので、空のときは「なし（null）」で返す（直したもの）。
- サーバーを待つ時間は「つなぐ・送る・受ける」のそれぞれ 45 秒（今の版は全体で 45 秒）。サーバーが固まったときに
  1 周が少し長くなるだけで、依頼の扱いは変わらない。
- 読むだけの点検 `--check` を足した。既定以外の設定フォルダで動かすと、同時に動かさない仕組み（mutex）の名前が別になる（試運転のため）。

## 今の版との数字の比べ（2026-12-11・事務所PC で実測）

| 項目 | 今の版（PowerShell） | Rust 版 |
|---|---|---|
| 常駐の本体が使うメモリ（Private） | 146.4 MB | 2.7 MB |
| 常駐の本体の実メモリ（Working Set） | 79.5 MB | 13.5 MB |
| 見えない窓 1 つを見守る係（Private） | 約 95 MB（3 つで約 286 MB） | 1.9 MB |
| アプリが呼ぶ命令（`-TakeJob`）の起動から終わりまで（中央値・5 回） | 484 ms | 10 ms |
| 1 周の間隔 | 約 60 秒 | 約 60.3 秒（同じ） |
| 置く物 | pwsh ＋ 77 KB のスクリプト | 486 KB の実行ファイル 1 本 |

測り方: 今の版は動いている本番のプロセスを読むだけで測った（本体は 12-05 から動き続けている物）。Rust 版は試運転用のフォルダで
常駐の形を約 2 分動かして測った。動かした時間が違うので、本体のメモリは目安。`-TakeJob` は同じ空のフォルダに両方を 6 回ずつ当て、
1 回目を除いた中央値。

## 確かめたこと（2026-12-11）

- `cargo build --offline --release` が警告なしで通る。`cargo test --offline` が 22 件通る。
- 鍵の暗号化ファイル（DPAPI）を、今の版が書いた物を Rust 版が読み、Rust 版が書いた物を今の版が読めた
  （`cargo test --offline interop_with_powershell -- --ignored` を PowerShell と組んで実行・本物の鍵 `key.dpapi` も `--check` で読めた）。
- アプリが呼ぶ命令（`--take-job` など）の標準出力が、同じ入力で今の版と 1 バイトも違わない。
- 試運転用の PC として登録した鍵で、本物の依頼 4 件を受けて返せた: 画面なし・その返事の続き（`--resume`）・見えない窓・その返事の続き。
  ログの文の並びも今の版と同じ。

確かめていないこと: アプリの中の会話で始める形（`"in_app": true`）を本物のアプリの定期タスクと組んで通すこと
（命令の出力とファイルの受け渡しは上のとおり同じことを確かめた）。長い時間（何日も）動かしたときのメモリの増え方。

## effort とモデルの渡し方（2026-12-17）

- 依頼の `effort` が `low`・`medium`・`high`・`xhigh` のどれかなら `--effort <値>` を付ける。無い・null・知らない値
  （`max` や大文字など）は付けない＝Claude Code の設定（`modelSettings` のモデル別の既定）のまま。今までと同じ動き。
- 依頼の `model` が `haiku`・`sonnet`・`opus`・`fable` なら `--model <値>` を付ける（前は haiku を知らない値として外していた）。
- 画面なし・見えない窓・返事の続き（`--resume`）のどれでも毎回付ける。続きの会話で effort が引き継がれるかは公式に書かれていないため。
- 起動時の `--effort` は `settings.json` の `modelSettings` より強い（公式 https://code.claude.com/docs/en/model-config.md
  「Adjust effort level」）。環境変数 `CLAUDE_CODE_EFFORT_LEVEL` と会話の中の `/effort` はさらに強い。
- アプリの中の会話で始める形（`in_app`）は、アプリの定期タスクがモデルごとに 1 つで haiku の分が無いので、haiku の依頼は
  受け口に回さず、いつもの形で動かす。受け口は effort を選べない。受け口が取らずにいつもの形へ戻るとき（fallback）は effort を引き継ぐ。

確かめたこと（2026-12-17・事務所PC）: 本番には一切つながず、手元だけの偽のサーバー（127.0.0.1）と別の設定フォルダ・偽の鍵で、
組み立てた exe に依頼を 4 件流し、会話の記録（jsonl）を読んだ。

| 依頼 | 記録の `perTurnEffort` | 記録のモデル |
|---|---|---|
| opus・effort xhigh | xhigh | claude-opus-5-5 |
| haiku・effort low | low | claude-haiku-5-5 |
| 上の opus の会話への返事（`--resume`）・effort xhigh | xhigh | claude-opus-5-5 |
| opus・effort なし（比べるため） | high（設定の既定のまま） | claude-opus-5-5 |

確かめていないこと: 見えない窓（`remote_control`）の形での実物の 1 件（引数は画面なしと同じ関数で作り、テストで確かめた）。

## 権限のモード: 自動モード（0.2.3・2026-12-18）

- 依頼の Claude Code は、画面なし・見えない窓・返事の続き（`--resume`）のどれも
  `--permission-mode auto --settings <設定フォルダ>\claude-settings.json` で動かす（0.2.2 までは
  `--permission-mode bypassPermissions`＝確認を全部省く形）。はちみつきさんの指示（2026-12-18）「今って依頼が全て
  権限バイパスだけどやめて自動に変更して」。
- 自動モード: 操作のたびに Claude Code の判定役（分類器）が危なくないかを見て、止めた操作は実行せず Claude に
  「止められた」と返す（公式 https://code.claude.com/docs/en/permission-modes ）。
- `claude-settings.json` の中身は `{"permissions":{"denyInsteadOfPrompting":true}}`（人に聞く画面を出す代わりに拒否する設定）。
  受け取り役が動かす前に、無ければ作り、違う中身なら書き直す（`claude::settings_file`）。書けないときは動かさない。
- この設定を付ける理由（2026-12-18・事務所PC・Claude Code 2.1.352・Haiku で、BLOCKME という名前のファイルを作る
  コマンドを止める試しの規則を足して試した）:
  - 自動モードは、3 回続けて（または合計 20 回）止められると、人に聞く形に戻る（公式・回数は変えられない）。
    見えない窓は人が見ていないので、設定が無いと聞く画面で待ち続けた（状態 `waiting` のまま 200 秒で打ち切った。
    受け取り役は `waiting` を作業時間に数えないので、上限があっても終わらない）。設定ありでは聞く代わりに拒否され、
    33 秒で「止められた」と返事を書いて休み（`idle`）に戻った。
  - 画面なし（`-p`）は設定が無くても待たずに終わった（23 秒）。設定ありだと「誰も承認できない・やり直さない」と Claude に
    伝わる（29 秒で終了）。同じファイルを渡して両方の動きをそろえる。公式は画面なしに `--permission-prompts none` も
    挙げている（https://code.claude.com/docs/en/headless 「Turn off permission prompts in unattended runs」）が、
    同じ働きを設定ファイル 1 つで渡し、古い Claude Code が知らない引数で止まる心配を避けた。
  - 文字（JSON）でなくファイルで渡す。Windows のコマンド・`pwsh -File`・`claude.ps1` を通る間に `"` が変わる心配が無いため。
    この設定は利用者の設定・管理の設定・`--settings` からだけ読まれ、プロジェクトの `.claude` には書けない（公式）。
    本人のふだんの会話（デスクトップアプリなど）には効かない（`~/.claude/settings.json` には書かない）。
- 変わること:
  - 判定役が止めた操作と、人の確認が要る操作（フックが「確認」を返す操作など）は実行されず、Claude が結果に書いて終わる。
    0.2.2 までは全部通っていた。
  - 自動モードでサンダーボルトの道具に書く（`add_comment`）ことは止められなかった（同じ日の試し）。
  - 自動モードが使えないとき（プラン・モデル・管理の設定）は、Claude Code が確認ありのモードで始める（公式）。そのときは
    確認の要る操作が全部拒否される（待ちはしない）。対応モデルは Opus 4.6 以降・Sonnet 4.6 以降・Haiku 5.5・Fable（公式）。
  - 操作ごとに判定役が動くので、少し時間と利用枠を使う（量は未確認）。
- 見え方: 見えない窓の会話は、画面の下が `⏵⏵ auto mode on` になる（窓の中身を読み取って確かめた）。会話の記録（jsonl）の
  `"type":"permission-mode"` の行は `default` と出る（編集許可モード `acceptEdits` でも同じだったので記録の書き方のくせ。
  全部許可のときだけ `bypassPermissions` と出る）。自動モードかどうかは、起動の引数か、記録に `"type":"auto_mode"` の
  添付があるかで見る。画面なしは記録に `"permissionMode":"auto"` が出る。
- 入れ替える PC の前提: Claude Code 2.1.352 で確かめた（`denyInsteadOfPrompting` が入った版は公式の説明では 2.1.319・未確認）。
  古ければ先に `claude update`。
- Codex で動かす形（`"runner": "codex"`）は変えていない（下の「Codex で動かす」）。

## 件数と生きている知らせ（段 2・2026-12-17）

- 取りに行くとき（`/api/machine/claim`）に、今見張っている依頼の件数と上限を `{"running":N,"capacity":K}` で送る
  （前は `{}`）。サーバーはこれで「どれでも」の依頼を空いているパソコンに譲る（本体の README の「空いたパソコンが拾う」）。
- 見張っている依頼があるときは、1 周ごと（50 秒以上あけて）に `/api/machine/heartbeat` へ依頼の ID と件数を送り、
  依頼の期限を 15 分先へ延ばす。画面なしで動かしている間（周が止まる）は、別の流れが 60 秒ごとに送る。
  成功は `receiver.log` に書かない（書くと次の取り出しが遅れる作りのため）。失敗だけ `Heartbeat failed.` を残す。
  古いサーバー（窓口が無い・404）は失敗に数えない。
- `max_parallel`（1 以上の整数）は同時に動かす数の上限。新しく入れると 2、設定に無ければ上限なし。
  送る `capacity` は `max_parallel` を 3 で頭打ちにした値、無ければ 3。

確かめたこと（2026-12-17・事務所PC）: 本番にはつながず、手元だけの偽のサーバー（127.0.0.1）・別の設定フォルダ・偽の鍵で、
組み立てた exe を `--once` で 3 通り動かした。①見張りなし → 取り出しの体が `{"capacity":3,"running":0}` ②見張りが 1 件
→ 生きている知らせ `{"ids":[その依頼],"running":1,"capacity":3}` のあと取り出し `{"running":1,...}`、終わって結果を返した
③画面なしで 65 秒かかる偽の Claude → 取り出しから 60 秒目に生きている知らせが 1 回、そのあと結果を返した。

### 周が止まっている間も、見張っている依頼を全部知らせる（2026-12-17 の直し）

- 直す前: 画面なしの依頼（`claude -p`・最大 1 時間）で周が止まっている間、別の流れはその 1 件の知らせしか送らなかった。
  見えない窓で動いている別の依頼の期限が 15 分で切れ、サーバーが知らせ箱に「止まった（stale）」と入れることがあった
  （Codex の見直しの指摘）。アプリの受け口が取らずに画面なしへ戻るとき（fallback）は、知らせが 1 つも出なかった。
- 今: 周を止める所（画面なし・fallback・確かめコマンド）では、別の流れが **見張っている依頼の全部＋止めている 1 件**
  （`beat_ids`）を 60 秒ごとに送る。`--once` で見張りの終わりを待つ間も、周と同じ間隔（50 秒以上あけて）で送る。
- 周の知らせは、周の **最初** に送る（前は結果を返したあと）。終わった依頼の結果がサーバーに返せない間（`finish.dpapi` が
  残る・サーバーが 503 など）は周が途中で終わるので、ほかの見張り中の依頼の知らせまで止まっていた（見直し役の指摘・同じ日に直した）。
- 変わらないこと: 周が止まっている間は、ほかの依頼が終わっても結果を返すのは止めている 1 件が終わってから（前と同じ）。
  本当に固まった受け取り役は、止めている 1 件の上限（画面なし 60 分・確かめ 10 分）が過ぎると知らせが止まり、15 分後に stale になる。
- テスト: `beat_ids_keep_every_watched_request_and_the_blocking_one`・`headless_run_keeps_every_watched_lease_alive`
  （手元の偽のサーバー＋偽の Claude〈PowerShell 7・3 秒〉で、取り出しのあとの知らせが毎回 2 件とも入るか）・
  `a_result_that_cannot_be_sent_does_not_stop_the_other_heartbeats`（結果の返しが 503 でも見張り中の依頼の知らせが出るか）。
  どれも直す前の作りに戻すと落ちることを確かめた。

## 自分で自分を入れる `--setup`・`--uninstall`（2026-12-17）

PowerShell を開かずに入れられる形。サンダーボルトの画面で作る「つなぐ鍵」（`xbc_`・30 分・1 回だけ）を使い、
exe を 1 回 `--setup` で動かすだけで、鍵の引き換え・設定・常駐の予定タスク・最初の連絡までが済みます
（画面の「指示文をコピー」は次の段）。

```text
xandurbolte-receiver.exe --setup --server <https の住所> --code <つなぐ鍵> [--name <パソコン名>] [--workdir <フォルダ>] [--no-mcp] [--config-dir <フォルダ>] [--task-name <名前>]
xandurbolte-receiver.exe --uninstall [--remove-config] [--config-dir <フォルダ>] [--task-name <名前>]
```

- `--name` の既定は環境変数 COMPUTERNAME。`--workdir` の既定は `%USERPROFILE%\xandurbolte-work`（無ければ作る）。
  `--config-dir` の既定は `%LOCALAPPDATA%\xandurbolte-receiver`。`--task-name` の既定は `Xandurbolte Receiver`
  （**試すときだけ**別の名前にします。本物の受け取り役が動いている PC で試すときは、別の名前と別の `--config-dir` を必ず使う）。
- 終わりの最後の行は `RESULT=OK` か `RESULT=NG <理由コード>`（コードは ASCII。PowerShell で日本語の行が化けても読める）。
  終わりの番号は OK なら 0、NG なら 1。鍵（`xbc_`・`xbm_`・`xbk_`）は画面・ログ・エラー文に出ません。
- 引数の組み合わせの誤り（足りない・重複・知らない・`--setup` と他のモードの同時指定など）は `RESULT=NG bad-args`。

### `--setup` の順番

1. 引数の確認（`--server` は https かローカルの http だけ・`--code` は `xbc_`＋43 字・名前は前後の空白を除いて 1〜64 字）。
2. 設定フォルダに `config.json` か `key.dpapi` があれば `already-installed`（鍵は使わない）。
3. Claude Code を探す（PATH の `claude.exe` → PATH の `claude.cmd` の隣の `claude.ps1` → `%USERPROFILE%\.local\bin\claude.exe`）。`.ps1` で PowerShell 7 が無ければ `no-pwsh`。
4. ターミナル版 Claude Code のログインを確かめる（下の「ログインの確かめ」）。ログインしていない・切れていれば `claude-not-logged-in`（鍵はまだ使っていない）。確かめきれなかったとき（時間切れ・使用量の上限など、ログイン以外の理由）は「注意:」の 1 行を出して続ける。続けて、`--no-mcp` でなければ `claude mcp get xandurbolte` で AI の口がもうあるかを見る（あれば 7 で AI の鍵を頼まない。使わない鍵がサーバーの鍵の一覧に残るのを防ぐため）。
5. 作業フォルダを確かめる／作る。
6. 今動いている exe を設定フォルダの `xandurbolte-receiver.exe` に写す（そこから動いていれば写さない）。
7. つなぐ鍵を引き換える（`POST /api/machine-connect` に `{code, name, ai_key}`）。名前がかぶる（409）と「（2）」〜「（9）」を付けて同じ鍵でやり直す。**ここから先の失敗は、下の巻き戻しをしてから NG にします。**
8. パソコンの鍵を `key.dpapi`（DPAPI）に、`config.json` に `url`・`working_directory`・`claude_path` を書く（Codex では `runner`・`codex_path` を使う）。どちらも新しく入れるときだけ `max_parallel` は 2、`busy_limit_minutes` は 60、`team_goals` は false にする。すでにある設定は書き換えない。
9. AI の口: `--no-mcp` でなく、4 で無かったときだけ、返ってきた AI の鍵で `claude mcp add --scope user --transport http xandurbolte <住所>/mcp --header ...` を動かす。
10. 予定タスク: `schtasks /Create /XML`（ログオン時・対話・制限付き・多重起動は無視・時間の上限なし・電池でも動く・失敗したら 1 分おきに 3 回まで再起動・`conhost.exe --headless "<写した exe>"`。`--config-dir` が既定でないときは引数に足す）。
11. `POST /api/machine/heartbeat` で最初の連絡（`capacity` は 2。サーバーが「つながりました」を書く）。
12. `schtasks /Run` で常駐を起動（失敗しても NG にはしない。次のログオンで動く）。
13. 「つながりました（名前）」と `RESULT=OK`。

### ログインの確かめ（2026-12-17 夜に足した）

受け取り役は**ターミナル版の Claude Code（`claude` コマンド）**で依頼を動かします。そのログインは Claude のアプリのログインとは別です。
MacBook で、アプリにはログインしていたのにターミナル版のログインが切れていて、`--setup` は通ったのにテストの依頼が 3 回とも
`Failed to authenticate: OAuth session expired and could not be refreshed` で失敗しました（`claude auth login` をしたら 4 回目は通った）。

- **`claude auth status` だけでは見分けられない（確かめた）**: 保存されたログインを読むだけなので、期限が切れて作り直せない控えでも、
  一度も本物の呼び出しをしていなければ「終わりの番号 0・`loggedIn: true`」と答えます。Windows で、作り物の期限切れの控えを
  入れた別の設定フォルダ（`CLAUDE_CONFIG_DIR`）で再現しました（Claude Code 2.1.351）。一度本物の呼び出しで作り直しに失敗すると、
  そのあとは `auth status` も「ログインしていない」になります。
- そこで、`auth status`（0 でなければその場で `claude-not-logged-in`）のあと、**本物の短い呼び出しを 1 回**します:
  `claude -p --output-format json --model haiku --no-session-persistence -- "Reply with only the word OK."`
  （窓なし・一時フォルダで・会話として残さない・60 秒で打ち切り）。返事が `is_error: false` なら OK。
  結果かエラー出力にログインの失敗の言葉（`Failed to authenticate`・`Not logged in`・`Please run /login`・`Invalid API key`・
  `OAuth token has expired`・`API Error: 401` など・`claude::login_failure`）があれば `claude-not-logged-in`。
  それ以外の失敗（時間切れ・使用量の上限・混雑・知らないフラグ）は止めずに「注意:」の 1 行を出して続けます
  （このときもテストの依頼が失敗すれば、下の常駐中の文で分かる）。
- 測った時間（この PC）: ログインが無い・切れているとき 1 秒ほど、使えるとき 8〜9 秒（その人の hooks が動く分を含む）。
- 確かめの間だけ、ログインの環境変数（`CLAUDE_CODE_OAUTH_TOKEN`・`ANTHROPIC_API_KEY`・`ANTHROPIC_AUTH_TOKEN`）を、常駐が受け取らない物なら
  外します。Mac の launchd はシェルの変数を 1 つも渡さず（plist の PATH だけ）、Windows の予定タスクはユーザーかパソコンに保存された
  変数だけを渡すためです（Windows は `reg query` の終わりの番号だけを見る。値は読まない）。シェルの設定や AI を動かしているプログラムから
  来た変数でだけ通るログインは、常駐では通らないので、確かめでも通さない。

**常駐中にログインで失敗したとき**: 画面なしの依頼で、Claude の結果（JSON の `result`、JSON でなければエラー出力の先頭 16KB）に
同じ言葉があれば、依頼の `error` を「このパソコンのターミナル版 Claude Code（claude コマンド）のログインが切れています（Claude のアプリの
ログインとは別です）。…で claude auth login をしてから、依頼をもう一度送ってください。」にし、`result` の先頭にも同じ文、その下に元の英語の
エラーを残します（知らせ箱は失敗のとき `error` を先に、ゴールのコメントは `result` を出すため）。見えない窓（リモート操作）の依頼が
始まらなかったときは、Windows でログインの控え（`.credentials.json`）が無い・切れていれば同じ文を前に付けます（リモート操作は
`claude auth login` のログインでしか動かないため）。

### 巻き戻し（7 より後の失敗）

できる範囲で全部やります（途中で失敗しても続ける）: `POST /api/machine/unregister`（そのパソコンの鍵で自分を外す）→ 足したときだけ
`claude mcp remove xandurbolte --scope user` → 作ったときだけ `schtasks /Delete` → 書いた `key.dpapi`・`config.json` を消す →
写した exe を消す（今動いている自分なら残す）→ 自分で作った空の設定フォルダ・作業フォルダを消す。
7 より前の失敗でも、この回で作ったフォルダと写した exe は消します（鍵はまだ使っていないので、指示文はそのまま使える）。

### 画面から入れる・変える・外す（0.6.0・2026-12-27）

パソコン版の「セットアップを始める」が使う命令です。人が手で打つ物ではありません。作りと守りは `docs/in-app-setup.md`。

| 命令 | すること |
|---|---|
| `--setup … --require-signature` | 最初から署名必須で入れる |
| `--setup-status [--login]` | 今の様子を JSON 1 行で出す（読むだけ） |
| `--owner protect\|vouch-on\|vouch-off\|unprotect\|uninstall` | Windows Hello の本人確認をしてから、守りの設定を変える |
| `--origin-hook on\|off` | Claude Code の設定に、元の会話の照合のフックを足す・外す（直前の控えを `settings.json.yuirelay-backup` に残す） |
| `--vouch-consent` | 受け口を見える窓で開く（リモート操作の許可を自分で答えるとき） |
| `--protect` | Mac と、Windows Hello が無いパソコンの人が端末で打つ物。鍵の登録・署名必須・照合・フックを順に聞きながら入れる |

- 画面から守りを入れたパソコンでは、端末で打つ今までの命令（`--trust-signers`・`--signature-mode` など）にも Windows Hello の確認が付きます。設定のファイルを直接書き換えると、依頼を動かさずに止まります。
- 画面から入れていないパソコンは、今までと同じです。0.6.0 に入れ替えただけでは何も変わりません。
- 受け取り役が動かした AI（環境変数 `YUIRELAY_RECEIVER` が付く）からは、`--setup-status`・`--signers`・`--vouch-origin` のほかは断ります。

### `--uninstall`

`schtasks /End` → `/Delete`（無ければ気にしない）。続けて、その設定フォルダの `xandurbolte-receiver.exe` から動いている常駐を止めます
（タスクを終えても残ることがあったため。同じ場所の exe だけ・自分自身は止めない）。
`--remove-config` のときは、`key.dpapi` が読めればサーバーに自分を外す（失敗しても 1 行の注意だけ）→ `key.dpapi`・`config.json`・
写した exe（今動いている自分なら残す）を消す。**AI の口（MCP）は消しません**（ほかでも使っているかもしれないため）。サーバーの側では、つなぐときに作った AI の鍵もこのとき使えなくなる（サーバー 1.26.0 から）。
残った設定の消し方は `../GUIDE.md` の「やめるとき」を見る。消さずにつなぎ直すと、AI の口はもう設定されていると見て飛ばすので、AI の道具が使えないままになる。

### 理由コード（`RESULT=NG` のあと）

| コード | 画面に出る文 |
|---|---|
| `bad-server` | サーバーの住所が正しくありません（https で始まる住所だけ使えます）。サンダーボルトの画面で指示文をもう一度コピーして貼ってください。 |
| `bad-code` | 指示文のつなぐ鍵の形が正しくありません。サンダーボルトの画面で指示文をもう一度コピーして貼ってください。 |
| `bad-args` | 指定した内容（パソコンの名前や引数）が正しくありません。名前は前後の空白を除いて 1〜64 文字にして、指示文をもう一度コピーして貼ってください。 |
| `already-installed` | このパソコンにはもう受け取り役が入っています。入れ直すときは、先に --uninstall --remove-config で外してください。 |
| `no-claude` | Windows: Claude Code も Codex も見つかりません。Claude Code を公式の入れ方（https://code.claude.com/docs/en/setup ）で入れてログインしてから、サンダーボルトで指示文をもう一度コピーして貼ってください。Codex を使うときは、Codex を入れて codex login をしてから、パソコン版の「セットアップを始める」をもう一度押してください（指示文は Codex に貼っても止められます）。／Mac: 前半は同じで、最後が「（Mac で Codex だけを使ってつなぐ道は、いまはありません）」 |
| `no-codex` | Codex が見つかりません。Codex を入れて codex login をしてから、やり直してください（つなぐ鍵はまだ使われていません）。（`--runner codex` を手で付けたときだけ） |
| `no-pwsh` | Claude Code の起動に PowerShell 7（pwsh）が要りますが見つかりません。PowerShell 7 を入れるか、Claude Code を公式の入れ方（https://code.claude.com/docs/en/setup ）で入れ直してから、指示文をもう一度コピーして貼ってください。 |
| `claude-not-logged-in` | このパソコンのターミナル版 Claude Code（claude コマンド）のログインが切れているか、ログインしていません（Claude のアプリのログインとは別です）。PowerShell などのターミナル（Mac は「ターミナル」アプリ）で claude auth login をしてログインしてから、指示文をもう一度貼ってください（30 分を過ぎたら、サンダーボルトでコピーし直してください）。 |
| `codex-not-logged-in` | このパソコンの Codex（codex コマンド）にログインしていないか、ログインが切れています。PowerShell などのターミナルで codex login をしてから、サンダーボルトに戻って、パソコン版の「セットアップを始める」をもう一度押してください。（Mac は「Mac の「ターミナル」アプリで codex login をしてから、やり直してください（つなぐ鍵はまだ使われていません）。」） |
| `codex-model-unavailable` | このパソコンの Codex の設定にあるモデルが、このアカウントでは使えません。Codex の設定（ユーザーのフォルダの .codex/config.toml の model）を使えるモデルに直すか消してから、サンダーボルトに戻って、パソコン版の「セットアップを始める」をもう一度押してください。（Mac は最後が「やり直してください（つなぐ鍵はまだ使われていません）。」） |
| `workdir-failed` | 作業フォルダを使えません（作れない・フォルダではない）。--workdir で別のフォルダを指定するか、フォルダの場所を確かめてから、指示文をもう一度コピーして貼ってください。 |
| `copy-failed` | 受け取り役の実行ファイルを設定フォルダへ写せませんでした。フォルダの場所・空き容量・他のプログラムが使っていないかを確かめて、指示文をもう一度コピーして貼ってください。 |
| `name-taken` | 同じ名前のパソコンがすでに登録されています。--name で別の名前を指定し、サンダーボルトで指示文をもう一度コピーして貼ってください。 |
| `code-unusable` | この指示文のつなぐ鍵は使えません（期限切れ・使用済み・作り直し済み）。サンダーボルトの画面で指示文をもう一度コピーしてください。 |
| `machine-limit` | つなげるパソコンの数が上限に達しています。サンダーボルトの画面の「パソコン」で、使っていないパソコンを外してから、指示文をもう一度コピーして貼ってください（つなぐ鍵はまだ使われていません）。 |
| `network` | サーバーとうまくやり取りできませんでした。ネットのつながりを確かめ、サンダーボルトの画面で指示文をもう一度コピーしてやり直してください。 |
| `save-failed` | パソコンの鍵と設定を保存できませんでした。入れかけた物は元に戻しました。フォルダの場所を確かめ、指示文をもう一度コピーして貼ってください。 |
| `mcp-failed` | AI の口（Claude Code からサンダーボルトを使う設定）を足せませんでした。入れかけた物は元に戻しました。指示文をもう一度コピーして貼るか、--no-mcp を付けてやり直してください。 |
| `task-failed` | 常駐の予定（ログオン時に受け取り役を起動する設定）を作れませんでした。入れかけた物は元に戻しました。指示文をもう一度コピーして貼ってください。 |
| `first-contact-failed` | サーバーへの最初の連絡に失敗しました。入れかけた物は元に戻しました。ネットのつながりを確かめ、サンダーボルトで指示文をもう一度コピーして貼ってください。 |
| `remove-failed` | 鍵や設定のファイルを消せませんでした。受け取り役のプログラムが動いていないか確かめて、もう一度 --uninstall を実行してください。 |

### Codex で動かす（Claude Code が無い人・2026-12-18）

Claude Code を持たず Codex だけを持つ人も、ゴールから依頼を出すと、この PC の Codex が動いて結果が返ります。Claude Code の PC の動きは変わりません。

- **つなぎ方（2026-12-18 から）**: Codex の人は、パソコン版（Windows）の「セットアップを始める」（2026-12-27 までの名前は「このパソコンで受け取る」）だけで入れる。指示文（v5）は Claude Code 用で、Codex 向けの手順は消した。2026-12-18 の試し（Claude Code の無い Windows サンドボックス・Codex 0.179.0・gpt-6.3-astra）で、指示文を Codex に貼る道は Codex 側に 2 回止められ（Windows の守りが外へのダウンロードを止め、外させても AI が常駐ソフトを断った）、ボタンの道は通った（受け取り役が `runner=codex` を選び、テストの依頼が「テストOK」で返った）。Mac にはパソコン版が無いので、Codex だけの Mac はいまはつなげない。上の理由コードのうち Codex の 3 つ（`no-codex`・`codex-not-logged-in`・`codex-model-unavailable`）は、指示文を貼り直すのでなく、ボタンを押し直す（Mac はやり直す）よう書いてある。
- **後から入れた Codex も見つける（`--setup` だけ・Windows）**: `--setup` を動かしたプログラム（パソコン版・前から開いていたターミナル）が Codex を入れる前に開かれていると、その古い PATH には Codex の置き場が無い。2026-12-18 にサンドボックスで、パソコン版を開き直すまで「Claude Code も Codex も見つかりません」になった。そこで `--setup` は、保存された PATH（マシンとユーザーの分・新しい窓と常駐の予定が受け取る物）を登録簿から読み、自分の PATH の後ろに、まだ無い置き場だけを足してから探す（`Platform::refresh_path` を探す前に必ず 1 回呼ぶ。Windows は `setup::add_saved_path`・`setup::merge_path`・`winapi::saved_path`。自分の PATH の置き場が先のままなので、前に見つかっていた物は前と同じに見つかる。足した PATH はログインの確かめで動かす子にも渡る。足すと Windows の上限〈32,767 字〉を超えるときは足さない）。登録簿は読むだけで書かない。テストは、にせの Platform で「探す前に必ず呼ぶ」こと（呼び出しを外すと落ちるのを確かめた）と、PATH の足し方・登録簿の読み方・公式の置き場の探し方を見る。本物の exe で、PATH から npm の置き場を抜いて `--setup --runner codex`（存在しない住所・見せかけの鍵）を動かし、0.3.0 は `RESULT=NG no-codex`、直した版は Codex を見つけてログインの確かめを通り、住所の段（`RESULT=NG network`）まで進んだ。どちらもフォルダも予定タスクも残さなかった。
- **選び方**: `--setup` は、`--runner codex` なら Codex、`--runner claude` なら Claude Code。指定なしは、Claude Code があれば Claude Code（今までどおり）、無ければ Codex、どちらも無ければ `no-claude`。選んだ結果は config.json の `"runner": "codex"` と `"codex_path"` に入る（Codex のときは `claude_path`・`in_app`・`remote_control`・`run_in_desktop` を書かない）。
- **Codex の探し方**: Windows は PATH の `codex.exe`、無ければ `codex.cmd`（npm で入れた形）、無ければ公式の入れ方の置き場 `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`（https://github.com/openai/codex の README の `install.ps1`・2026-12-18 にサンドボックスで codex-cli 0.179.0 がここに入った）。Mac は PATH の `codex`・`~/.local/bin`・`/opt/homebrew/bin`・`/usr/local/bin`。
- **ログインの確かめ**: `codex login status`（0 でなければ `codex-not-logged-in`）のあと、短い本物の呼び出し（`codex exec --json --skip-git-repo-check --ephemeral`）を 1 回。`turn.completed` が出れば OK。モデルが使えない文は `codex-model-unavailable`、ログインの文は `codex-not-logged-in`、ほかは注意の 1 行を出して続ける。どれもつなぐ鍵を使う前。
- **依頼の動かし方**: `codex exec --json --skip-git-repo-check --sandbox workspace-write -C <作業フォルダ> [-m <codex_model>] [-c model_reasoning_effort="<effort>"] [-c mcp_servers.xandurbolte.url=… -c mcp_servers.xandurbolte.bearer_token_env_var="XANDURBOLTE_AI_KEY" -c mcp_servers.xandurbolte.default_tools_approval_mode="approve"] [resume <thread_id>] -`。依頼文は標準入力で渡す（引数に入れない）。出力は 1 行 1 つの JSON で、`thread_id`・最後の `agent_message`・`turn.completed`／`turn.failed`／`error` を読む（`item.type == "error"` は警告なので失敗にしない）。
- **閉じ込め（2026-12-19 から・ゴール 6d2bebe2）**: 既定は `--sandbox workspace-write`。Codex が動かすコマンドは作業フォルダ（と一時フォルダ）にだけ書け、ネットは閉じる（workspace-write の Codex の既定。https://learn.chatgpt.com/docs/agent-approvals-security ）。`codex exec` は止まって聞かないので、閉じ込めで許されない操作は失敗として Codex に返る。`-C` と `--sandbox` は `resume` の前に置く（公式: 「To override the working directory or sandbox, pass `-C` or `--sandbox` before `resume`.」 https://learn.chatgpt.com/docs/non-interactive-mode ）。変えられるのはこの PC の config.json だけ（サーバーからは変えられない）: `"codex_sandbox": "read-only"` でさらに閉じる、`"off"` で前の動かし方（`--dangerously-bypass-approvals-and-sandbox`・閉じ込めも確認もなし）に戻す。ほかの値と書いていないときは既定。
  - 理由: サーバー・鍵・ゴールの文への仕込みのどれか 1 つで、閉じ込めなしの Codex はパソコン全体を読み書きし外へ送れた（洗い出し D2・ゴール ba2a22a4）。OpenAI もこのフラグを「サンドボックスなし・承認なし（非推奨）」と書いている。
  - 口の道具: 閉じ込めありの `codex exec` は、承認の要る MCP の道具（readOnlyHint の無い書く道具。`add_comment` など）を「MCP tool call requires approval, but approval policy is never」で断る（openai/codex issue 24135）。口の道具はパソコンではなくサーバーに働くので、受け取り役が口を渡すときは `default_tools_approval_mode="approve"` も渡す（閉じ込めなしのときと同じく通る）。Codex の設定に自分の xandurbolte の口があり受け取り役が口を渡さない PC は、書く道具が断られる（読む道具は readOnlyHint があるので通る。結果は受け取り役がサーバーへ返すので、依頼そのものは終わる）。書かせたいときは、その節に `default_tools_approval_mode = "approve"` を書く。
  - **閉じ込めの外で動く物（残っている穴・2026-12-19 の Codex のレビュー）**: 確かめコマンド（段 4）は、Codex の閉じ込めの外で、受け取り役がこの PC のふつうの権限で動かす。閉じ込めの中の Codex が作業フォルダの台本（`package.json` の scripts・テストのファイルなど）を書き換えると、そのあと `npm test` などの確かめが書き換えた中身を外で動かす。前からある道で、Claude Code の自動モードでも同じ。2026-12-22 から、**署名の無い依頼ではこの道を閉じた**（使えるのは `Test-Path` だけ。下の「確かめコマンドの 2 つの形」）。署名した依頼と `--check-mode free` のパソコンでは残っている。
  - 気をつけること: Windows の閉じ込めは、Codex の設定 `[windows] sandbox`（elevated／unelevated）の準備が要る（無指定なら elevated を選ぶ・管理者の許可が要る。https://learn.chatgpt.com/docs/windows/windows-sandbox ）。準備していない PC で `codex exec` がどうなるかは公式に書いてなく、**未確認**（配る前に試す）。前の記録（2026-10-20）では Windows の閉じ込めの中で PowerShell・Python・鍵の暗号化が動かなかった。2026-12-19 に事務所PC（codex-cli 0.179.0・`[windows] sandbox = "elevated"`）で試し、作業フォルダの中への書き込みは通り、外への通信は止まった。作業フォルダの `.git` に書けるかは確かめていない。
- **前に確認なしで動かしていた理由（0.2.0〜0.3.x）**: 決めたとき（0.2.0）は Claude Code の受け取り役も `bypassPermissions` で動かしていて、同じ扱いにしたため。Windows では Codex のサンドボックスの中で PowerShell・Python・鍵の暗号化が動かない記録があり、サンドボックスありでは多くの依頼が失敗するため。Claude Code の側は 0.2.3 で自動モードに変え、Codex の側は 2026-12-19 に上の閉じ込めに変えた。
- **モデル**: 依頼のモデル名（haiku・sonnet・opus・fable は Claude の名前）は Codex に渡さず、Codex の設定のモデルで動く。設定のモデルがそのアカウントで使えないときの逃げ道として、config.json に手で `"codex_model": "<名前>"`（英数字と `.` `_` `-` の 64 字まで）を足すと `-m` で渡す（`--setup` は書かない）。
- **AI の口（xandurbolte）**: Codex に無いときだけ AI の鍵を頼み、設定フォルダの `ai-key.dpapi`（`key.dpapi` と同じ暗号化）に保存する。Codex を動かすときにだけ、`-c` で口の住所と鍵の入れ物の名前を渡し、鍵の値は環境変数 `XANDURBOLTE_AI_KEY` で子にだけ渡す。Codex の設定ファイルは書き換えない（持ち主の設定を壊さない・鍵を平文で置かないため）。`--uninstall --remove-config` で `ai-key.dpapi` も消す。
- **返事待ちと続き**: 会話の id は Codex の `thread_id`（今の `claude_session_id` の欄にそのまま入る）。続きは `codex exec resume <thread_id>`。
- **会話の id は UUID の形だけ（2026-12-19・Claude Code も同じ）**: 依頼の `claude_session_id` が空でも UUID でもないときは、AI を起動せずに `The conversation ID is not a UUID, so the reply was not run.` で失敗にする（`util::session_ok`・`util::BAD_SESSION`）。id は `--resume`／`resume` の後ろに置くので、`--dangerously-skip-permissions` のような文字が起動のオプションとして読まれないように（洗い出し B7）。AI が返した id も UUID の形だけ受け取る。サーバーも UUID の形だけ受け取り・渡す（`isSessionId`）。
- **使わないもの**: Claude のアプリで開く機能・見えない窓（remote_control）・アプリの中の実行（in_app）は Codex では使わない（画面なしで動かすだけ）。
- **`--check`**: Codex のときは `CHECK codex_path=` と `CHECK mode=headless`。最後に `CHECK runner=claude|codex`（Claude のときも出す）。pwsh は条件にしない。
- **確かめたこと**: Windows の codex-cli 0.153.4 で、成功・モデルが使えない（終わりの番号 1）・resume の出力を実物で読んだ。ログインが切れた実物の出力は未確認（文の読み取りは既知の形による）。
- **本物で通したこと（2026-12-18・Windows・npm の `codex.cmd` 経由）**:
  - `real_codex_door_probe`（`#[ignore]`・環境変数 `XB_PROBE_URL`・`XB_PROBE_AI_KEY`）で、受け取り役と同じ `invoke` から、`"` 入りの `-c`（effort と口の 2 つ）を付けて Codex を動かし、口の読む道具（`list_machines`）と書く道具（`add_comment`）を 1 回ずつ呼べた。承認で断られなかった（`--dangerously-bypass-approvals-and-sandbox` のとき、`default_tools_approval_mode` を付けなくても通る）。結果に AI の鍵は出なかった
  - 本物の exe の `--setup --runner codex`（別の `--config-dir`・別の `--task-name`・使えないつなぐ鍵）で、設定のモデルが使えない PC は 5 秒で `RESULT=NG codex-model-unavailable` を出して止まり、フォルダも予定タスクも作らなかった（つなぐ鍵を使う前）

### 確かめたこと（2026-12-17）

- `cargo test --offline`（偽の OS 部分と、`TcpListener` の偽サーバーで、正常・409・404・すでに入っている・ログインなし・MCP あり／なし・
  タスク作成の失敗の巻き戻し・鍵の文字が出力に無い・タスクの XML・全理由コード）と、本物の exe の通し（偽サーバー＋別のタスク名・別のフォルダ）。
- 確かめていない物: 本物のサーバーとの通し・MCP を足す道（`claude mcp add` の本物の実行。この PC は登録済みで「もうある」の道だけ通した）・
  `.ps1` 版の Claude・Mac。

## つなぐ先の住所を替える（2026-12-22）

運営者のサイトの住所が `https://yuirelay.pages.dev` に替わったので、受け取り役を入れているパソコンで 1 回だけ行います。鍵はそのまま使えます（作り直し・つなぎ直しは要りません）。
受け取り役は設定を起動のときにだけ読むので、台本が「動いている依頼が無くなるのを待つ → `config.json` の住所を替える → 起動し直す → 新しい住所で 2 回見に行けたか確かめる」までを行い、だめなら前の住所に戻します。

- Windows（PowerShell）:

  ```powershell
  irm https://raw.githubusercontent.com/HachiMitsuki/xandurbolte-app/next/receiver-rs/move-url.ps1 -OutFile "$env:TEMP\move-url.ps1"
  powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\move-url.ps1" -WithClaude
  ```

- Mac（ターミナル）:

  ```sh
  curl -fsSL https://raw.githubusercontent.com/HachiMitsuki/xandurbolte-app/next/receiver-rs/move-url.sh -o /tmp/move-url.sh
  bash /tmp/move-url.sh --with-claude
  ```

- 最後の行が `RESULT=OK` なら終わりです。`ABORT` は何も替えていない、`ROLLBACK OK` は前の住所に戻した、という意味です
- `-WithClaude`・`--with-claude` を付けると、Claude Code の接続（`~/.claude.json` の `xandurbolte`）の住所も替えます。付けなければ受け取り役だけです
- Codex の接続は替えません（`~/.codex/config.toml` の `xandurbolte` の `url` を手で替えます）
- 自分のサーバーで動かしている人には関係ありません（前の運営者の住所が書かれているときだけ替えます）
## Mac で動かす（2026-12-17・Mac 版）

Windows 版と同じ受け取り役を、Mac でも動かせるようにした物です。**Mac での実行はまだ確かめていません**
（この項の下の「確かめたこと」を見てください）。

### 対応の範囲

- **画面なしの形（`claude -p`）だけ**です。見えない窓の形（`remote_control`）、アプリの中の会話で始める形（`in_app`）、
  古い画面操作の形（`run_in_desktop`）は Windows だけです（設定に書いてあっても、Mac では画面なしで動かします）。
- Claude Code は、PATH の `claude` → `~/.local/bin/claude` → `/opt/homebrew/bin/claude` → `/usr/local/bin/claude` → `~/.claude/local/claude`（古い入れ方の置き場・0.5.0 から）の順で探します。
- 完成の確かめコマンド（段 4）は `/bin/sh -c`（ログインのシェルの設定は読まない）で動かします。決まり（`allowed`）は Windows と同じです。

### 置き場所

| 物 | 場所 |
|---|---|
| 設定フォルダ（鍵・設定・ログ・写した exe） | `~/Library/Application Support/xandurbolte-receiver`（権限 0700） |
| 写した実行ファイル | 上のフォルダの `xandurbolte-receiver`（拡張子なし） |
| 常駐の設定 | `~/Library/LaunchAgents/<ラベル>.plist` |
| 既定の作業フォルダ | `~/xandurbolte-work` |

### 鍵の守り方と、その理由

Mac では**暗号化せず**、鍵と依頼の控え（`.dpapi` という名前のファイル）を **16 進の文字にして保存し、ファイルの権限（0600）とフォルダの権限（0700）で守ります**。
書くときは、0600 の一時ファイルを作ってから名前を変えるので、広い権限で置かれる瞬間がありません。

理由:
- Windows の DPAPI も、同じユーザーで動くプログラムからは解けます。同じユーザーの悪いプログラムへの守りにはなりません。
  役に立つのは、電源が切れた PC のディスクを読まれたときだけで、Mac ではその役を FileVault（ディスクの暗号化）がします。
- Mac のキーチェーンを `security` コマンドで使っても、同じユーザーのプログラムが同じコマンドで読めるので、守りは変わりません。
- それなら、すべての保存物を同じ形（ファイルの権限）で扱えるほうが、仕組みも説明も単純です。

そのため、**Mac では FileVault を入れておくことをすすめます**（ディスクを読まれる場合への守りは、それだけが頼りです）。

### 通信

HTTPS は `/usr/bin/curl`（どの Mac にも入っています）を使います。**鍵は curl の引数に置かず、標準入力の設定（`curl -K -`）で渡す**ので、
`ps` で見えません。渡したあとの文字は消します。リダイレクトは追わず、プロキシは環境変数に従います。待つ時間は 45 秒です。

### launchd（常駐）

`--setup` は LaunchAgent を作って `launchctl bootstrap gui/<uid>` で読み込みます（ログインのたびに起動・失敗して終わったら
60 秒あけて起こし直す・`--setup` を動かしたときの PATH を持たせる＝npm で入れた Claude Code が node を見つけられるように）。
ラベルは `--task-name` の値そのままで、既定は `com.xandurbolte.receiver`。使える字は英数字と `.`・`_`・`-` の 1〜128 字で、
合わないと `bad-args` です。`--uninstall` は `launchctl bootout` のあと plist を消し、同じ場所の実行ファイルから動いている常駐も止めます。

### `--setup` の例

```text
./xandurbolte-receiver-macos --setup --server https://<住所> --code <つなぐ鍵>
# 試すときは別のラベルと別の設定フォルダを使う（本物が動いている Mac を壊さないため）
./xandurbolte-receiver-macos --setup --server https://<住所> --code <つなぐ鍵> \
    --task-name com.xandurbolte.receiver-trial --config-dir "$HOME/xandurbolte-receiver-trial"
./xandurbolte-receiver-macos --uninstall --remove-config --task-name com.xandurbolte.receiver-trial \
    --config-dir "$HOME/xandurbolte-receiver-trial"
```

ダウンロードした実行ファイルには、最初に `chmod +x` と、macOS の隔離の印を外す操作（`xattr -d com.apple.quarantine <ファイル>`）が要ることがあります。
署名・公証はしていません。

### GitHub での組み立て

公開用リポジトリ（`HachiMitsuki/xandurbolte-app`）の GitHub Actions（macOS）が組み立てます（`.github/workflows/receiver-macos.yml`・
枝 `next`・`release` かタグ `v*` への push、または手で動かす）。Apple Silicon 用と Intel 用を `lipo` で 1 本にまとめた
`xandurbolte-receiver-macos` と、その SHA-256（`xandurbolte-receiver-macos.sha256`）を成果物 `receiver-macos` として上げます。
配る口に置くのは `scripts/release-receiver.ps1 -MacArtifactDir`（RELEASING.md の「受け取り役を配る」）。非公開のリポジトリでは動きません（無料の枠を使わないため）。
受け取り役のコードは公開リポジトリに入るので、**鍵・個人の PC 名・個人の連絡先を、コードや README に書かない**でください。

### 確かめたこと・確かめていないこと

確かめた（Windows の PC 上）:
- Windows の `cargo test --offline`・`cargo build --offline --release` が今までと同じ（45 件通過・2 件 ignore・警告なし）。
- `cargo check --offline --target aarch64-apple-darwin`・`x86_64-apple-darwin`（本体とテスト）が警告なしで通る
  ＝ Mac 向けの書き間違いと型は確かめた。
- Mac 用の作り（curl の設定の文字列・plist・ラベルの形）の判定は、Windows 上で一時的に動かして通した。

**確かめていない（Mac の実機で確かめる）**: Mac でのリンクと実行そのもの・`flock` の取り合い・`ps` の出力の形・`launchctl` の動き・
`curl` での本物のサーバーとの通信・`claude` を呼ぶ道・GitHub の組み立て機での動き。

## 作り方

手元の部品の控えだけで組み立てます（ダウンロードなし）。

```powershell
cd receiver-rs
cargo build --offline --release   # target\release\xandurbolte-receiver-rs.exe
cargo test --offline
```

**組み立てに要る物（初めての PC）:**
- Rust（rustup・Windows の MSVC 版）に加えて、**Visual Studio 2022 Build Tools の C++（MSVC と Windows SDK）が要ります。**
  Rust が Windows 用の実行ファイルを作るときに、この C++ の道具を使うためです。
  Program Files に入るので、**入れるときに管理者の確認画面（UAC）が必ず出ます**。全画面のゲーム中などは出せないので、人が画面の前にいるときに入れてください。
  （自宅PC は 2026-12-12 に 17.14.46・MSVC 14.44.35207・Windows SDK 10.0.26100.0 で組み立てた）
- 部品の控えが無い PC では、`--offline` の前に一度だけ `cargo fetch --locked` で部品を取ってきます。

## 使い方

```text
xandurbolte-receiver-rs.exe [--once] [--config-dir <フォルダ>]   受付役（既定のフォルダは %LOCALAPPDATA%\xandurbolte-receiver）
xandurbolte-receiver-rs.exe --check [--config-dir <フォルダ>]     読むだけの点検（取り出さない・書かない・鍵を出さない）
```

既定のフォルダで動かすと PowerShell 版と同じ mutex を使うので、PowerShell 版が動いている間は動きません
（2 つが同じファイルを取り合わないため）。別のフォルダを `--config-dir` で渡したときだけ、別の mutex になります。

## 依頼の署名

依頼を送る端末の公開鍵を、受け取るパソコンごとに登録します。
**Windows のパソコン版なら、下の 1〜3 と照合は「セットアップを始める」（トレイの「セットアップ」の「署名と照合を入れる」）で全部入ります**。下は、別の端末の鍵を足すときと、画面を使わないときの手順です。
4 種類の操作は端末から実行してください。標準入力がファイルやパイプの場合は断ります。
試運転では全コマンドに同じ `--config-dir <試運転用の設定フォルダ>` を付けます。

1. Windows のパソコン版で「この端末で署名できるようにする」→「見本をサーバーに届ける」を選び、受け取り側で `xandurbolte-receiver-rs.exe --trust-signers` を実行します。
   名前・指紋の最初の 12 字（最後の 8 字は ? で伏せる）・届いた時刻が表示されます。署名する端末の画面の指紋と最初の 12 字を見比べ、一致した鍵だけ、端末の画面に出ている指紋の最後の 8 字を入力します（`-` と大文字小文字は問わない）。
   覚えのない鍵や一致しない鍵は空欄で見送ります。
2. `--signers` で登録した鍵の名前・指紋・key_id と現在の設定を確認します。
3. 画面の設定で「依頼に署名を求める」を入れ、署名待ちの依頼に署名して 1 件動くことを確認します。
   各パソコンで `--signature-mode require` を実行すると、次に取り出す依頼から署名が必須になります。
   署名が合わない、宛先が違う、時刻の範囲を外れる、同じ署名を再使用した場合は AI を起動せず、失敗の理由を返します。
4. 鍵を外すには `--untrust-signer <指紋または key_id の先頭 8 字以上>` を使います。
   複数の鍵に一致したら、より長く指定してください。鍵を外しても署名必須の設定は続きます。

### 箱（調べものを署名なしで動かす）

`--signature-mode box` は、署名必須のまま、**箱の依頼だけ**を署名なしで動かします（`require` の代わりに打ちます）。
箱の中の Claude が使えるのは、その依頼だけの空のフォルダと Web 検索だけです。コマンド・ほかのファイル・つないだ道具は使えません。
Codex で動かすパソコンと、古い Claude Code では入れられません。やめるときは `--signature-mode require`（全部署名）を打ちます。
決まりと残る弱さは `docs/request-signing.md` §9 にあります。

### 照合OK（AI が出した依頼を、署名の代わりに照合で動かす）

`--vouch on` は、署名必須のまま、**照合する AI が「元の会話の記録と合う」と確かめた依頼だけ**を署名なしで動かします。やめるときは `--vouch off`。
照合する AI は 2 通りあります。使う方だけ用意すれば足ります。どちらも用意しない人は、今までどおり署名で動かします。

| 依頼を出す所 | 照合する AI | OK の届き方 | 用意する物 |
|---|---|---|---|
| Claude Duet | 話している Duet 自身 | このパソコンの受け口（受け取り役が見えない窓で動かし続ける `claude remote-control`）へ届く | Duet に `docs/照合する係の手順.md` を渡す |
| このパソコンの Claude Code | 道具の無い新しい Claude | このパソコンの中だけで済む | 下の「元の会話の照合」のフックを足す |

- 入れる前に要る物: 署名必須（`--signature-mode require` か `box`）・Claude Code 2.1.321 以上・`claude auth login` のログイン・リモート操作を 1 回許可してあること（`claude remote-control` が動くこと）。Codex で動かすパソコンでは入れられません。
- 入れると 1 分ほどで受け口が立ちます。`--signers` の 1 行目に「照合OK = 受け付ける（受け口は動いている）」と出れば使えます。
- 受け口が落ちたら 5 分おきに立て直します。その間も、依頼は「署名待ち」に残るので、今までどおり署名で動かせます。
- 消す・送る・お金が動く・本番に出す依頼、確かめコマンドの付いた依頼、画面から入れた依頼は、照合OKでは動きません（署名のまま）。
- 受け口も受け取り役と同じ exe で動きます。exe を入れ替えるときは、受け取り役のタスクを止めて、受け口も止まったのを確かめてからにします。

OK の文の形・決まり・残る弱さは `docs/request-signing.md` §10 にあります。

### 元の会話の照合（Claude Code から出した依頼）

このパソコンの Claude Code（端末・デスクトップアプリ）の会話から依頼を出したとき、その場で照合します。
依頼を出した直後に、受け取り役が会話の記録から**あなたの発言だけ**を抜き出し、道具の無い新しい Claude（あなたのアカウント・Sonnet）に「本人が頼んだか・範囲内か・危なくないか」を聞きます。

- 3 つとも良ければ、1 分ほどで動き始めます。
- だめなら動かさず、その会話の画面に「⚠ 元の会話に記録が無い依頼です」のように警告を出します。覚えが無ければ署名しないでください。進めたいときは、署名の端末で中身を読んで署名します。

**足し方**　パソコン版なら、トレイの「セットアップ」の「フックを足す」を押します（中身を見てから足せます）。端末なら `--origin-hook on` です。手で足すときは、`--vouch on` にしたうえで、自分の Claude Code の設定（`~/.claude/settings.json`）の `hooks` に、次を足します。受け取り役が、頼まれずにこの設定を書き換えることはありません。`command` は自分の受け取り役の場所に替えます（手で入れたパソコンでは、名前が `xandurbolte-receiver-rs.exe` のことがあります。照合OKの入った版でないと、`--vouch-origin` を知らずに失敗します）。

```json
{
  "hooks": {
    "PostToolUse": [
      {
        "matcher": "mcp__.*__(create|reply)_claude_request",
        "hooks": [
          {
            "type": "command",
            "command": "C:\\Users\\<あなた>\\AppData\\Local\\xandurbolte-receiver\\xandurbolte-receiver.exe",
            "args": ["--vouch-origin"],
            "timeout": 120
          }
        ]
      }
    ]
  }
}
```

- 設定フォルダを変えている人は、`args` に `"--config-dir", "<場所>"` も足します。
- すでに `PostToolUse` があるときは、中の `[ ]` に 1 つ並べて足します。外すときは、その 1 つを消します。
- 照合OKにならない物: 受け取り役が始めた会話から出した依頼・ほかの AI や定期の仕事やリンクから入った文だけで出した依頼・`claude -p` の会話・ほかのパソコンあて・「どのパソコンでもよい」・確かめコマンド付き・箱。どれも署名のままです。
- 端末（`claude`）の会話では、その端末で打った文だけを数えます。スマホなど別の端末から送った文と、`/` で始めた文（`/goal …` など）は、頼んだことに数えません。
- 照合に使う量は 1 件 約 2,000 トークン・1〜6 秒でした（2026-12-23・短い会話での実測。長い会話では増えます）。照合している間、その会話は次へ進みません（長くて 90 秒）。
- 会話の記録の形は、Claude Code の版で変わることがあります。読めなくなったときは、警告が出て動かない側に倒れます。

### 戻し方と、設定フォルダのファイル

**戻し方**　画面から入れたパソコンでは、トレイの「セットアップ」→「変える・外す」→「署名必須をやめる」。ほかは、各パソコンで `--signature-mode allow` を実行し、画面の「依頼に署名を求める」を切ります。画面だけで署名必須を解除することはできません。
署名を取り除いた依頼も実行できるようになるため、移行中だけ使ってください。署名付きの依頼は引き続き検証します。

| 設定フォルダ内のファイル | 役割 |
|---|---|
| `config.json` | `require_signature` が true なら必須、false または省略なら署名なしも受け付ける。`unsigned_box` も true なら、箱の依頼だけは署名なしで箱の中で動かす。`vouch` も true なら、照合OKの届いた依頼を署名なしで動かす |
| `signers.json` | アカウントとパソコンの ID、確認済みの公開鍵 |
| `owner.json`・`owner.lock` | 画面から守りを入れたパソコンだけ。本人が Windows Hello で確かめた設定の一覧と署名（`config.json` の `owner_check` と組）。今の設定と違えば依頼を動かさない |
| `signed-seen.json` | 実行前に記録する再使用防止の印。新しい印を付けるときに 8 日を過ぎた分を除く |
| `signed-sessions.json` | 署名した元の依頼と、このパソコンで得た会話 ID の対応（新しい 500 件） |
| `box-sessions.json` | 箱で動かした依頼と会話 ID の対応（新しい 500 件）。箱の返事の続きにだけ使う |
| `box\<依頼 ID>` | 箱で動いた依頼のフォルダ。ファイルが残っていれば消さない（要らなければ手で消す） |
| `vouch-<依頼 ID>.dpapi` | 届いた照合OK。30 分で切れ、1 回使うと消える |
| `vouch-sessions.json` | 照合OKで動かした依頼と会話 ID の対応（新しい 500 件）。照合OKの返事の続きにだけ使う |
| `vouch-window.json`・`vouch-received.json`・`vouch.lock` | 受け口の番号と立てた時刻・届いた文の数・同時に書かないための印 |
| `vouch-window-settings.json`・`vouch-run-settings.json` | 受け口の設定（どの文も止める・道具は全部禁止）と、照合OKで動かす会話の設定（送る・消す道具を禁止） |
| `vouch-judge-settings.json`・`vouch-judge-rules.txt` | 元の会話を照合する Claude の設定（道具は全部禁止）と、決まりの文。毎回 exe の中の物で書き直す |

署名付きの返事では元の依頼も検証し、手元に記録した会話 ID だけを使います。
署名必須を解除するときも、再使用防止の印や会話の記録はそのまま残してください。

## 試運転のしかた（本番と依頼を取り合わない）

1. `trial-setup.ps1` で「別の PC」として登録し、別のフォルダ（既定 `%LOCALAPPDATA%\xandurbolte-receiver-rs-trial`）に
   鍵と設定を作る。依頼は PC ごとに 1 台にしか渡らないので、本番の受付役の依頼を取ることはありません。
   鍵は画面にも引数にも出ません（`receiver/install.ps1` と同じ取り方）。予約タスクは作りません。
2. Xandurbolte で、その PC（例: `office-rust-trial`）あての依頼を作る。
3. `xandurbolte-receiver-rs.exe --once --config-dir %LOCALAPPDATA%\xandurbolte-receiver-rs-trial` で 1 周だけ動かす。
   見えない窓の形を試すときは、試運転のフォルダの `config.json` の `remote_control` を `true` にする。

## 本番に入れ替えるとき（PC ごとに、はちみつきさんが決める）

事務所PC 向けの具体的な手順（控えの取り方・確かめ方・戻し方）と、自宅PC の exe の差し替えは
`docs/2026-12-17_受け取り役をRust版へ入れ替える手順.md` に書いた。下は一般の形。

1. `target\release\xandurbolte-receiver-rs.exe` を `%LOCALAPPDATA%\xandurbolte-receiver\` に写す。
2. タスク「Xandurbolte Receiver」の操作を、`pwsh ... -File xandurbolte-receiver.ps1` から
   **`conhost.exe --headless "%LOCALAPPDATA%\xandurbolte-receiver\xandurbolte-receiver-rs.exe"`**（作業フォルダは同じ）に変える。
   設定・鍵・状態のファイルはそのまま使える。
   - **exe をタスクから直接起動しないでください。** Rust 版は黒い窓（コンソール）を持つ作りで、自分で窓を隠さないため、
     直接起動すると常駐の黒い窓が出たままになります（PowerShell 版は `-WindowStyle Hidden` で隠していた）。
     `conhost.exe --headless` を通すと窓が出ません。依頼用の見えない窓もこの形の下から開けます。
   - 自宅PC はこの形で動いています（2026-12-12 に切り替え・再起動後のログオンでも自動で起動した）。
   - 例（PowerShell）:
     ```powershell
     $exe = "$env:LOCALAPPDATA\xandurbolte-receiver\xandurbolte-receiver-rs.exe"
     $a = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless `"$exe`"" -WorkingDirectory '<今と同じ作業フォルダ>'
     Set-ScheduledTask -TaskName 'Xandurbolte Receiver' -Action $a
     ```
   - 見えない窓で依頼が走っている間にタスクを止めると、その窓も閉じることがあります。走っている依頼が 0 件のときに切り替えてください。
3. アプリの定期タスク（in_app）の中の `pwsh -File ...xandurbolte-receiver.ps1 -TakeJob opus` などを、
   `xandurbolte-receiver-rs.exe --take-job opus` などに変える（出る行は同じ）。

## 今の版への戻し方

- 試運転だけのいま: 本番には何も変えていないので、戻す作業はありません。試運転をやめるときは、
  Xandurbolte で試運転用の PC を止める（または消す）と、`%LOCALAPPDATA%\xandurbolte-receiver-rs-trial` を片付けるだけです。
- 入れ替えたあとに戻すとき: タスク「Xandurbolte Receiver」の操作を `pwsh.exe -NoProfile -NonInteractive -WindowStyle Hidden
  -File "%LOCALAPPDATA%\xandurbolte-receiver\xandurbolte-receiver.ps1"` に戻し、アプリの定期タスクの命令も PowerShell 版に戻す。
  設定・鍵・状態のファイルは両方の版で同じ形なので、そのまま続きから動きます（見張り中の依頼も引き継がれます）。

## 同時に動かす数（段 3・2026-12-17 → 0.3.0 で上限を外した・2026-12-18）

- 新しく入れると上限は 2 件。`max_parallel` が無いパソコンは、これまでどおり上限なし。上限があるときは、見張っている依頼（`desktop-runs.json` の件数）がその数に届いている間は取りに行かず、
  `receiver.log` に `At capacity.` を書く（1 分の周を保つため）。画面なしの形は前から 1 件ずつ。
- サーバーのアカウント全体の上限（3 件）も外した（本体の README の「並べて動かす」）。

### 空きがある間は続けて取りに行く（2026-12-21・ゴール 9e3aec3a-8f06-4864-b52e-1bb6cde63d71）

- 直す前: 1 周で取りに行くのは 1 件だけ。次の周は最後のログの行から 60 秒後なので、まとめて送った依頼が
  1 分おきに 1 件ずつ始まった（12-21 の事務所PC で 12:44・12:45・12:46）。
- 今: 1 周の中で、見張っている依頼の件数が `max_parallel` に届くか、待っている依頼が無くなるまで、続けて取りに行く
  （`receiver.rs` の `claim_while_room`）。取りに行くたびに、その時の件数を `running` で送る。届いたら `At capacity.`、
  無くなったら `No request.` を書く（どちらも前と同じ行）。`max_parallel` が無い PC は、待っている依頼が無くなるまで。
- その周の取りに行くのをやめるとき（次の周は前と同じく、最後の行から 60 秒後）:
  - 見張っている依頼をサーバーがもう一度渡してきた: 2 回目は始めず、`Already watched; not started again.` を書く
    （同じ依頼を 2 つ動かさない。サーバーも条件付きの 1 文で 1 件ずつ渡すので、ふつうは起きない）。
  - 始めた依頼が見張りに入らなかった（画面なしで動いて終わった・署名で断った・始められなかった）。画面なしは周を止めていたので、
    先に見張っている依頼を見る。
  - アプリの中の新しい依頼が、まだ自分の会話を見つけていない（同じフォルダの新しい会話の 1 つ目を取る作りのため、
    見つけるまで次を取らない。前と同じ）。見えない窓の依頼は自分の窓のプロセスの木で会話を見つけるので、見つける前でも次を取りに行く
    （前は見つけるまで、その周の取りに行くのを見送っていた）。
  - 取りに行き始めてから 2 分たった（`claim_for`）。作業用フォルダ作りは、混んだ HDD では 1 件で最大 5 分かかる。
    続けて何件も作る間、終わった依頼の結果を返すのが長く遅れないようにするため。
- 取りに行く合間にも、見張っている依頼の生きている知らせを送る（50 秒以上あけて・作業用フォルダ作りが長引いても期限の 15 分を越えないように）。
- 試しの `--once` も同じ 1 周なので、空きがある分だけ続けて取りに行く（前は 1 件だけ）。1 件だけ試したいときは `max_parallel` を 1 にした設定フォルダで動かす。
- 生きている知らせに載せる依頼は 20 件まで（前からの作り）。`max_parallel` を書かない PC で 21 件以上を同時に見張ると、21 件目からは期限が延びない。
- 変わらないこと: 待っている依頼が無いときの間隔（約 60 秒）。作業用フォルダは 1 件ずつ順に作る（遅いときの待ちは残る。
  見回りと別の流れにする案・置き場を速いドライブにする案はしていない）。サーバーへ送る `capacity`（3 で頭打ち）。
- テスト: `claims_go_on_while_there_is_room_and_stop_at_max_parallel`・`claims_go_on_until_nothing_waits`・
  `a_request_already_watched_is_never_started_twice`・`claims_stop_after_a_headless_run_a_run_waiting_for_its_conversation_or_the_time`・
  `only_runs_found_by_their_folder_hold_claims_back`（サーバーと始め方の代わり `Burst` で）・
  `the_receiver_claims_a_request_then_hears_that_nothing_waits`（手元の偽のサーバーで、受け取り役そのものの取り出し）。
  `headless_run_keeps_every_watched_lease_alive` に「画面なしのあとは取りに行かない（取り出し 1 回）」を足した。
  「もう一度渡された依頼を始めない」「見張りに入らなかったらやめる」を外すと、3 つのテストが落ちることを確かめた。

## 依頼ごとの作業用フォルダ（`src/worktree.rs`・0.3.0・2026-12-18）

12-17 は「作業場の記録しないフォルダが作業用コピーに入らない」ため作業用フォルダをやめた。0.3.0 でその手当てを入れて戻した。

- **使う形**: 見えない窓の形（`remote_control`）の依頼だけ。作業フォルダが git のリポジトリの一番上で、枝を取り出しているとき。
  画面なし・アプリの中・Codex・前からある会話への返事（`--resume` は会話を始めたフォルダで探すため。会話の記録の `cwd` で見る）は、
  今までどおり作業フォルダ。設定 `"worktrees": false` で切れる。途中で何か失敗したら、作りかけを戻して作業フォルダで動かす。
- **置き場所と枝**: `<作業フォルダ>\.claude\worktrees\xb-<依頼 ID の先頭 8 字>`・枝 `xb/<同じ 8 字>`。本体の今の枝の最後の記録から作る。
  `.claude/worktrees` は Claude Code と同じ置き場で、親の作業フォルダを信頼していれば信頼の確認も出ない
  （Claude Code 本体の文言で確かめた）。本体の git が `.claude/worktrees` を無視していなければ `.git/info/exclude` に 1 行足す
  （記録されない・この PC だけ）。状態は受付役のフォルダの `worktrees.json`（場所・枝・リンクの一覧・状態だけ。秘密は無い）。
- **git に入っていないデータ**: `git ls-files --others --ignored --exclude-standard --directory` の物を、フォルダはジャンクション
  （Mac はシンボリックリンク）、ファイルはハードリンクで本体へつなぐ。`.claude/worktrees` と `*.lock` はつながない。
  無視されていない新しいファイル（まだ記録していない物）はつながない（つなぐと依頼が記録して、取り込みで本体の物とぶつかる）。
  依頼文の先頭に「【受け取り役から】」で、場所・本体の新しいファイルは本体を読むこと・リンクの先は本体のデータそのものであること・
  自分で取り込んだり消したりしないことを書く。
- **自動で取り込まない変更**　`.claude`・`.codex`・Git のフック（本体の `core.hooksPath` がリポジトリ内ならそこも）・`.mcp.json`・`package.json` の `scripts` を変えたときや、変更を確かめられないときは、フックを止めて枝に記録し、結果の先頭で知らせる。あとからの変更なら記録に 1 行残す。中身を見て、よければ本体で `git merge 枝の名前`。作業用フォルダは自分で消さない。
- **このパソコンの設定**　端末で受け取り役に次のどちらかを付けて 1 回動かす。動いている受け取り役にもすぐ効く。今の設定は `--check` で見られる。
  - `--merge-config on|off`　on のときだけ上の設定変更も自動で取り込む（`merge_config_changes`。書いていなければ off）。
  - `--team-goals on|off`　off ならグループのゴールの依頼を、箱の依頼も含めて AI を動かす前に断る（`team_goals`。新しく入れると off、書いていなければ on）。
- **終わったとき**: done → 作業用フォルダの変更を記録（リンクは除く）→ 本体の枝が作ったときと同じで、ほかの取り込みが途中でないことを
  確かめ → 依頼の変更と本体のまだ記録していない変更が重なるファイルだけ先に本体で記録（`commit --only`）→ `git merge --no-edit`
  （`index.lock` は 5 秒あけて 6 回まで）。取り込めたら結果の最後に「【取り込み】…」。ぶつかったら `merge --abort` し、結果の**先頭**
  （知らせ箱の要約に入る所）に「【取り込みでぶつかりました】…」と枝の名前を書いて残す。返事待ち → そのまま残す（文は足さない。
  最後の行の【返事待ち】を守るため）。失敗 → 記録だけして、本体に無い変更が枝にあればそう書いて残す。
- **片付け（毎周の見回り）**: 見張りが終わり、その作業用フォルダを `cwd` にした生きている会話が無い（アプリから続きを話せるよう残した窓も
  含む）ときだけ。あとからの変更（残した窓での続き）も同じ形で記録して取り込む → リンクを外す（ハードリンクは中身が本体と同じか古いときだけ）
  → リンクが 1 つも残っていないかたどって確かめる → 作り直せる物（node_modules など）以外に git に入らない物が残っていないか、
  変更が残っていないか確かめる → 鍵を外して `git worktree remove`（`--force` なし）→ 取り込み済みの枝を `branch -d`。
  どこかで止まったら `left` にして、以後は触らない（`Worktree left in place; check it by hand.`）。ぶつかって残した物は、
  まとめ役が本体に取り込んだあとで片付ける。
- **鍵の理由**: 2026-12-18 の試しで、ジャンクションを残したまま `git worktree remove` すると、**ジャンクションの先の本体のデータまで消えた**。
  鍵（`git worktree lock`）を掛けると `remove` も `remove --force` も断られる。だから受付役は、リンクを外して確かめてからでないと鍵を外さない。
- `receiver.log` の文: `Worktree ready.`・`Worktree merged.`・`Worktree merge conflict; branch kept.`・`Worktree kept with unmerged work.`・
  `Worktree cleaned.`・`Worktree left in place; check it by hand.`
- 試験（`cargo test`）: 試しの git リポジトリで、2 件を同時に作る・リンクの先が読み書きできる・両方取り込む（本体のまだ記録していない
  変更と重なる場合も）・ぶつかったら本体を触らず枝を残す・片付けのあともリンクの先のデータが残る・鍵の効き目・会話が残っている間は消さない・
  git に入らない物が残っていたら消さない・返事待ちと返事の続き・前からある会話と git でない作業フォルダ。

## exe の入れ替え（`swap-rs-exe.ps1`・2026-12-17）

タスク（`\Xandurbolte Receiver`）を止めずに、受付役の本体（`--remote-job` の付かない `xandurbolte-receiver-rs.exe`）だけを
止めて exe を差し替える道具。タスクを止めると、同じまとまりで動く見えない窓（依頼の会話）も終わるため
（2026-12-17 14:15 に実測）。本体だけ止めると見えない窓は残り、新しい本体が `desktop-runs.json` から見張りを続ける。

```powershell
# 受付役の子として動かさない（本体を止めると一緒に終わるため）。WMI から Windows PowerShell 5.1 で立てる。
$d = "$env:LOCALAPPDATA\xandurbolte-receiver"
$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$cmd = "`"$ps`" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$d\swap-rs-exe.ps1`" -NewExe `"<新しい exe>`" -Sha256 <新しい exe の SHA-256> -Label <名前> -KeepId <切らずに残す依頼 ID>"
Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; CurrentDirectory = $d }
```

- 先に `-DryRun` を付けると、控えを取って「入れ替えてよい状態か」まで見て、何も変えずに終わる。
- `-AfterLabel <名前>`（2026-12-17）: 先に立てた別の入れ替えの係 `<名前>` が終わる（記録に `RESULT=OK`・`ROLLBACK`・`ABORT` などの
  最後の行が出る、または係のプロセスが無くなる）まで待ってから、控え・待ち・入れ替えに進む。2 つの係が同時に入れ替えないため。
  控えは、前の係が入れ替えたあとの exe から取る。
- 順番: 新しい exe の SHA-256 を確かめる → 控え（`backup-before-<名前>-<日時>` にタスクの定義・設定・見張りの記録・今の exe）
  → `-KeepId` 以外の依頼が動いていない・最後の行が新しい `No request.` になるまで待つ（既定 240 分まで）→ 本体だけ止める
  → 今の exe を `.old-<名前>-<日時>` に名前を変えて残し、新しい exe を写す → タスクを始める →
  2 回取りに行った（`No request.` か `Request started.`）・`Cycle failed.` などが無いのを確かめる。だめなら元の exe に戻す。
- `-AfterFinish`（2026-12-18）: 待つとき、最後の行が新しい `Finish sent.` でも「休んでいる」と見る（ほかの依頼が動いていない
  決まりは同じ）。そのパソコンあての依頼が待ち行列にあると、1 件終わるたびに受付役がすぐ次を取るので `No request.` が出ず、
  何時間も入れ替えられないため。受付役は結果を送ったあと、最後の行から 60 秒たつまで 1 秒ごとの待ち（`wait()`）にいて、
  `No request.` のあとと同じ状態（`receiver.rs` の `wait`）。その 60 秒のうちに本体だけ止める。
- 記録は `swap-<名前>.log`。文字は ASCII だけ（Windows PowerShell 5.1 で読むため）。
- 2026-12-17 15:28 の 1 回目は、5.1 で「1 件だけのときに件数が空になる」書き方のせいで「本体が無い」と誤って判断し、
  自分で元の exe に戻した（見えない窓 6 つは残った）。`@()` で数えるように直し、15:33 の 2 回目で入れ替えた。

## 完成の確かめコマンド（段 4・2026-12-17）

- 取り出した依頼に `check_command` があると、見えない窓の形では見張りの記録（`desktop-runs.json`）に `check`・`model`・
  `effort`・`goal_title`・`check_attempts` を残す。会話が結果（返事待ち・失敗でない）で終わったら、`check.rs` が
  決まりをもう一度確かめてから `pwsh -NoProfile -NonInteractive -Command` で作業フォルダで動かす（10 分まで・
  `PYTHONIOENCODING=utf-8`・`NO_COLOR=1`・`CLAUDE_CODE_OAUTH_TOKEN` は渡さない）。`Test-Path` は答え（True・False）を終わりの番号にする。
- 合格 → 結果に `check:{status:"passed",output,attempts}` を付けて返す（`Check passed.`）。
- 1 回目の不合格 → 出力の最後 2,000 字（色の記号と制御文字を除き、鍵を伏せる）を付けた「直して」の文で、同じ会話を
  `--resume` で開き直す（返事の続きと同じ道・`Check failed; asking for a fix.`）。その続きが結果で終わったら、もう一度動かす。
- 2 回目の不合格 → 状態を `failed` にし、Claude の返事は残して `check:{status:"failed",...,attempts:2}` を付けて返す（`Check failed.`）。
  サーバーが知らせ箱に `check_failed` を入れる。
- 画面なしの形（`claude -p`）でも同じ（1 回目の結果 → 確かめ → 直させる `claude -p --resume` → 確かめ）。アプリの中で動かす形は確かめない。
- 確かめている間（最大 10 分×2）も、別の流れが 60 秒ごとに生きている知らせを送る（`beat_while`）。

### 確かめコマンドの 2 つの形（2026-12-22・ゴール 58113b45）

確かめは AI の守りの外で、このパソコンのふつうの権限で動く。だから「だれが書いた文か」で、動かせる形を分ける。決めるのは受け取り役（`src/check/rules.rs`）で、サーバーからは変えられない。

| 依頼 | 動かせる形 |
| --- | --- |
| 署名した依頼（本人が全文を見て押した） | **自由な形**（`allowed`）。今までと同じ決まり |
| 署名の無い依頼 | **決まった形**（`simple`）。下の表 |
| 署名の無い依頼で、このパソコンの持ち主が `--check-mode free` を打ってある | 自由な形 |
| 署名の無い依頼で、囲いの中の Codex が動かす（`"runner": "codex"`・`"codex_sandbox": "off"` でない） | `Test-Path` だけ（Codex が書き換えたテストを囲いの外で動かさないため） |

- 決まった形で動くのは、作業フォルダの中の物だけ（`D:\…`・`\\サーバー\…`・`/…`・`..`・`~` は不可）。指定は次の物だけで、書いていない指定は断る（断る言葉の一覧だと、`git -c diff.external=…`・`npm init … test`・`cargo --config …`・`pytest --basetemp=…`〈フォルダを空にする〉のような抜け道が残るため）。

| 道具 | 使える形 |
| --- | --- |
| npm | `test`・`run <名前>`（`--prefix`・`--workspace` など）。`--` の後ろは、どのテストを・どう出すかの指定だけ |
| node | `--test`（名前での絞り込みなど）・作業フォルダの `.js`・`.mjs`・`.cjs` |
| cargo | `test`・`check`・`build`・`clippy`・`fmt` と、よく使う指定（`--manifest-path`・`-p`・`--release` など） |
| pytest・`python -m pytest`・`python -m unittest` | どのテストを・どう出すかの指定。`python` は作業フォルダの `.py` も |
| git | `diff`・`status`・`log`・`show`（前に `-C <フォルダ>` を置ける）と、出し方の指定 |
| Test-Path | 場所と `-PathType` など（Mac では `test -e`・`-f`・`-d` に読み替える。場所 1 つと `-PathType` だけ） |

- 語の形でも断る: 空白が入って `\` で終わる語（Windows PowerShell 5.1 で次の語とくっつく。Test-Path は除く）・git 以外の `{ } % ^`・npm と node の `[ ]`（`{..,x}` のような形で外のフォルダを指せる）・pytest の `@ファイル`（中の行が指定として読まれる）・`python -m unittest` の `tests.test_a` のような点つなぎの名前（フォルダに無い名前は、入っているほかの道具を呼んでしまう。`tests/test_a.py` か `discover -s tests` で書く）。
- `git show HEAD:<ファイル>` は、作業フォルダがもっと大きなリポジトリの一部なら、フォルダの外の**記録済みの中身**も出せる（確かめの出力は依頼した人に返る）。同じリポジトリの中なので許している。
- `npm run` の名前と、node・python のファイルの名前には、確かめだと分かる語（test・check・verify・lint・build・確かめ・テスト など）が要り、送る・消す・入れる語（deploy・publish・install・本番 など）があると断る。名前だけを見る目安で、中身は見ていない。
- 合わない確かめが付いた署名の無い依頼は、**AI を動かす前に**断る（1 時間動かしたあとで分かるのを避けるため）。結果のエラーに、理由と直し方（署名するか、`--check-mode free`）が出る。
- 設定: `--check-mode free|strict`（端末からだけ。`config.json` の `"unsigned_check": "free"`。書いていなければ決まった形）。今の設定は `--signers` の 1 行目に出る。動いている受け取り役にもすぐ効く。
- どちらの形でも、コマンドは受け取り役が語に分け、1 語ずつ文字のまま渡す（PowerShell は `npm 'test' '--' 'a b'`・Mac は `'npm' 'test'`）。`@{a=…}` のような PowerShell の書き方や `*` は、シェルでは働かない。`*` を自分で読むのは Windows の `Test-Path` と `node --test`・`unittest` の `-p`。pytest は読まないので、`pytest tests` のようにフォルダで書く。
- **残る穴**: 決まった形でも、`npm test` は作業フォルダの `package.json` に書いてある物を動かす。Claude Code に「テストを書き換えて」と頼む文と `npm test` を組にすると、書き換えた中身が動く。Claude Code の自動モードの見張りが、書き換えの中身まで止めるかは確かめていない。囲いのある Codex では上の表のとおり閉じた。すべて閉じるには `--signature-mode require` か `box`。
- 見本は `tests/fixtures/check-commands.json`（サーバーのテストと共通。`simple`＝両方の形で動く・`signed_only`＝自由な形だけ・`refused`＝どちらでも動かない）。

確かめたこと（2026-12-22・事務所PC・手元の偽のサーバーと偽の Codex で、組み立てた exe を `--once`）: 本物の npm・node・python・pytest・cargo・Test-Path を 16 通り。空白・`*`・`@{…}`・`’` の入った語が 1 字も変わらずにプログラムへ届く。`npm --prefix D:\…`・`git -c …`・`npm install` は AI を動かす前に断る。

確かめたこと（2026-12-17・事務所PC）: `cargo test` 27 件（決まりの表はサーバーのテストと同じ例）と、PowerShell 7 を
本当に動かすテスト 1 件（`--ignored`。Test-Path の真偽・git diff の終わりの番号・決まりに合わない物は動かさない）。
手元の偽のサーバーと偽の Claude で exe を `--once`（画面なしの形）: ①直させたら通る → `attempts:2`・passed
②直しても通らない → Claude を 2 回呼び、`status:"failed"`・`check:{status:"failed",attempts:2}`。
