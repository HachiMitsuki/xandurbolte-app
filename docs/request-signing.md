# 依頼の署名（ハンコ）の決まり

2026-12-19・ゴール 6d2bebe2-957f-4517-9c8f-07f74562c047。はちみつきさんの答え: Q1 B（アプリの中の鍵）／Q2 A（押せない口の依頼は「署名待ち」）／Q3 A（見本はサーバー経由で運び、パソコンの前で指紋を見比べて本人が許可）。
Q1 の追加の答え（16:03）: ハンコは**ふだんは Pixel（Android 版）**で押す。鍵は Android Keystore の **StrongBox（Titan M2 の中）**、指紋か顔で押す。署名待ちはスマホ通知から中身を見て押す。**予備として PC の Windows Hello（PIN でも可）を 1 つ**登録できる。USB の鍵（YubiKey など）は作らない。
この PR で作るのは予備の Windows Hello と、サーバー・受け取り役（Pixel でも同じ形で使う）。ふだんの Pixel は次の PR（§8）。

この文書は、署名する端末・サーバー・受け取り役が同じ形でやり取りするための決まりです。形を変えるときは、3 つを同時に変えます。

## 0. ねらいと届く範囲

- ねらい: パスワード・AI の鍵（xbk_）・ChatGPT のつなぎ・サーバーの保管庫（D1）・サーバーのプログラムのどれかを取られても、本人の端末で押したハンコが無い依頼は、パソコン（受け取り役）が動かさない。
- 鍵（秘密の側）は署名する端末の中だけ。サーバーには鍵も照合用の見本も置かない（見本は各パソコンの受け取り役が持つ）。
- 新しい端末の見本は、パソコンの前で本人が指紋を見比べて許可したときだけ入る。サーバーやアカウントからは足せない。
- 署名は依頼文・確かめコマンド・宛先のパソコン・モデル・effort を含み、同じ署名の使い回しも防ぐ。
- 署名する画面はサーバーから届けない（アプリの中の画面）。サーバーのプログラムを書き換えられても、本人が見る中身と署名する中身は同じ。
- 届かない所（正直に）:
  - 端末が盗まれた場合（本人の決め・対象外）。
  - パソコンの中で動くプログラム（AI を含む）が、受け取り役の設定ファイル（`signers.json`・`config.json`）を直接書き換えること。同じ利用者の権限で動くので、署名では防げない（AI の閉じ込め・自動モードの見張りが頼り）。
  - 確かめコマンドは AI の閉じ込めの外で動く（AI が書き換えた台本を動かしうる）。署名では防げない。
  - 「どのパソコンでもよい」（`any`）の依頼の署名は、乗っ取られたサーバーが信頼した全部のパソコンに渡すと、1 台 1 回ずつ動きうる（使い回しの印はパソコンごと）。署名の画面にそう出す。気になる依頼はパソコンを決めて出す。
  - 署名の画面のパソコン名は見せるためだけで、受け取り役が確かめるのは宛先の UUID。乗っ取られたサーバーは、名前を「事務所PC」と見せて自宅PC の UUID を入れられる（同じ持ち主の信頼したパソコンに限る）。
  - Mac には署名の鍵を作らない（Q1 B）。Mac は受け取り役として署名を確かめるだけ。Mac から依頼を出したら「署名待ち」になり、Pixel（§8）か予備の Windows Hello で押す。
  - Android 版の署名（スマホの通知から押す・ふだんの押し方）は §8。Android 版の新しい版を入れるまでは予備の Windows Hello で押し、スマホは「署名待ち」の知らせを受けるだけ。

## 1. 鍵と指紋

- 鍵: RSA（2048〜4096 ビット）。署名は RSASSA-PKCS1-v1_5 と SHA-256。
  - Windows のパソコン版は Windows Hello の `KeyCredentialManager`（鍵は Windows Hello の中・押すたびに PIN か指紋か顔）。Windows Hello の鍵は RSA 2048 で、`RequestSignAsync` はこの形で署名する（**未確認**: 本物の端末で受け取り役が確かめられることを最初の試しで見る）。
  - Windows Hello は予備。受け取り役は信頼する鍵を何本でも持てるので、Pixel と Windows Hello の 2 本を信頼する（どちらの署名でも動く）。
  - Android 版（§8・ふだん）は Android Keystore の StrongBox の RSA 2048（押すたびに指紋か顔）。
- 見本（公開鍵）の形: `{"kty":"RSA","n":"<base64url>","e":"<base64url>"}`。n と e は大きい方が先のバイト列で、先頭の 0 のバイトは付けない。base64url は `=` なし。
- `key_id` = ASCII の文字列 `xandurbolte-signer-v1:` + n + `:` + e（n と e は上の base64url の文字のまま）の SHA-256 を、小文字の 16 進 64 字にした物。
- 指紋（人が見比べる文字）= `key_id` の最初の 20 字を大文字にし、4 字ずつ `-` でつないだ物。
- 答え合わせの例（どの実装もテストで使う）: `receiver-rs/src/testdata/test-signers.json` の 1 本目（テスト専用の鍵）は、`key_id` = `fe22d40d324e630e1d1b946145379dede416a0a3706243112714e9e720f301e2`、指紋 = `FE22-D40D-324E-630E-1D1B`。

## 2. 署名する中身（payload）

署名する端末が、次の JSON を空白なしで書き出した文字列（UTF-8）に署名する。受け取り役は、受け取った文字列そのもののバイト列で確かめてから JSON として読む（並べ直し・書き直しはしない）。端末は下の順で欄を書く。

新しい依頼:

```json
{"v":1,"kind":"request","request_id":"<依頼の UUID>","account_id":"<持ち主のユーザー UUID>","target":"<パソコンの UUID か any>","machine_name":"<パソコン名>","goal_id":"<UUID>","goal_title":"<ゴール名>","team":null,"requested_by":"<頼んだ人>","text":"<依頼文 0〜4000 字>","check_command":null,"model":"opus","effort":null,"signed_at":"2026-12-19T06:00:00.000Z"}
```

- `team` は個人のゴールなら `null`、グループのゴールなら `{"id":"<UUID>","name":"<グループ名>"}`。
- `check_command` は無ければ `null`。`model` は haiku・sonnet・opus・fable。`effort` は `null` か low・medium・high・xhigh。
- `target` は「どのパソコンでもよい」依頼なら `"any"`。

返事:

```json
{"v":1,"kind":"reply","request_id":"<依頼の UUID>","reply_id":"<端末が作る UUID>","account_id":"<UUID>","target":"<依頼が動いているパソコンの UUID>","request_sha256":"<元の依頼の payload の SHA-256・小文字 16 進 64 字>","text":"<返事 0〜4000 字>","signed_at":"..."}
```

- `request_sha256` は、署名済みの元の依頼の payload（文字列そのもの・UTF-8）の SHA-256。返事を元の依頼の中身に結ぶ（乗っ取られたサーバーが、別の依頼の文を見せて返事に押させても、受け取り役が断る）。端末は元の依頼文をこの payload から出す（サーバーの `request_text` は使わない）。
- 返事の署名は、元の依頼に署名があるときだけ。署名なしで動いた依頼（署名を求める前に出した物）への返事は署名待ちにせず、署名を求めるパソコンは「署名の無い依頼」として断る（新しい依頼として出し直す）。

運ぶ形（サーバーが保管し、受け取り役へ渡す）: `{"payload":"<上の文字列>","signature":"<base64url>","key_id":"<64 字>"}`。

## 3. サーバー

- 持ち主ごとの設定「依頼に署名を求める」（`users.signing_required`・既定 0）。読む `GET /api/signing`、変える `PUT /api/signing {"required":true}`。どちらもログインした画面（クッキー）だけ。AI の鍵・MCP からは変えられない。切っても、受け取り役が「署名が要る」にしていれば署名の無い依頼は動かない（守りは受け取り役の側）。
- 署名待ち: 設定が 1 のとき、どの口（画面・MCP・ChatGPT・グループの口）から作った依頼も状態 `signing` で入る。元の依頼に署名がある返事も `signing`（`pending_text` に返事・`signed_reply` を空にする）。`signing` は claim で渡さない。先取りの期限・止まった知らせの対象にしない。取り消すと、新しい依頼は `canceled`、返事は `waiting` に戻る（`pending_text` を空にする）。
- 署名待ちの一覧（端末が中身を作るため）: `GET /api/signing/drafts`（クッキー）→ `{"drafts":[{request_id, kind, account_id, target, machine_name, goal_id, goal_title, team, requested_by, text, check_command, model, effort, request_text, request_payload, created_at, written_by, written_via}]}`。返事の `text` は返事の文、`request_text` は元の依頼文（画面の一覧用）、`request_payload` は署名済みの元の依頼の payload（返事だけ・新しい依頼は `null`）、`target` は依頼が動いているパソコン。新しい順に 50 件まで。
- 書いた人と口（2026-12-19・Codex のレビューの指摘で足した）: `written_by`・`written_via` は、今回署名する文（`text`）を書いた人と、どの口から来たか。依頼なら `requested_by` と同じ人、返事なら返事を書いた人（本人の依頼に AI の鍵が返事を書くことがあり、依頼した人の名前を出すと AI の文が本人の文に見えるため）。口は `app`（本人がログインしてアプリの画面で書いた）・`ai`（AI の鍵＝MCP。名前は鍵に付けた名前）・`auto`（サンダーボルトが決まった文で作った＝パソコンとつなぐテスト）・`unknown`（返事を書いた人の記録が無い＝この欄より前の返事。名前は「（記録がありません）」）。鍵の名前は自由に付けられ「本人」とも付けられるので、名前の字では見分けず口で見分ける（MCP から来た文は名前が何でも `ai`）。サーバーは依頼の行に `requested_via`、返事に `pending_by`・`pending_via` を残す（取り消し・終わりで空に戻す）。
  - 署名には入れない表示用の記録（サーバーが乗っ取られると偽れる。そのときは中身そのものを偽れるので、署名の画面で全文を読むのが守り）。依頼で署名に入るのは `requested_by` なので、端末は依頼の `written_by` が `requested_by` と違う下書きを断る。返事の画面の「元の依頼を出した人」は、サーバーの `requested_by` でなく署名済みの元の依頼（`request_payload`）から出す。
- 署名を受け取る: `POST /api/claude-requests/:id/signature`（クッキー）`{"payload","signature","key_id"}`。確かめること: payload は 20,000 字以内の JSON・`v` が 1・`kind` が待っている物と同じ・`request_id` が :id・`account_id` が本人・`target` が依頼の行き先（`any` の依頼は `"any"`）・新しい依頼なら `goal_id`・`text`・`check_command`・`model`・`effort` が保管した物と同じ・返事なら `text` が `pending_text` と同じで `request_sha256` が保管した元の依頼の payload の SHA-256 と同じ・`signed_at` がサーバーの時刻の前後 10 分以内・`signature` が base64url で 300〜700 字・`key_id` が 16 進 64 字。サーバーは署名そのものは確かめない（見本を持たないため）。通れば、新しい依頼は `signed_request`、返事は `signed_reply` に運ぶ形の JSON を保管し、状態を `queued` にする。依頼のコメントに「署名しました（端末 <指紋>）」。
- claim の返事に `signed_request` と `signed_reply` を足す（運ぶ形のオブジェクトか `null`）。返事を渡すときは両方。署名なしの返事（設定を切ってから出した物）には `signed_request` も付けない（付けると受け取り役が新しい依頼と見て「すでに受け取りました」で断るため）。今までの `prompt` などはそのまま（古い受け取り役のため）。
- 見本の運び（Q3 A）:
  - 端末が届ける `POST /api/signer-offers`（クッキー）`{"name":"1〜60 字","kty":"RSA","n","e"}`。n は 256〜512 バイト・先頭が 0 でない、e は 65537（`AQAB`）だけ（e を自由にすると、n を変えずに key_id を何通りでも作れて、指紋の見比べが弱くなるため。3 者とも同じ）。サーバーが `key_id` を計算して返す（`{"offer":{id,name,key_id,fingerprint,created_at}}`）。1 人 10 件まで（多いと古い物から消す）。24 時間で読めなくなる（読むときに除き、ついでに消す）。
  - 画面で見る・消す `GET /api/signer-offers`・`DELETE /api/signer-offers/:id`（クッキー）。
  - 受け取り役が読む `GET /api/machine/signer-offers`（パソコンの鍵 xbm_）→ `{"offers":[{id,name,kty,n,e,key_id,created_at}]}`。3 台が同じ見本を入れるので、読んでも消さない。
  - 受け取り役が自分を知る `GET /api/machine/me` → `{"machine_id","user_id","name"}`。
- 知らせ: 署名待ちができたら、知らせ箱に種類 `signing`（「署名待ち: <ゴール名>」）を入れ、スマホにも送る（今の知らせと同じ道）。
- MCP の `create_claude_request`・`reply_claude_request` は、署名待ちになったら答えに「署名待ちです。本人が署名の端末で中身を見て署名すると動きます。」と書く。
- 画面: 依頼の状態に「署名待ち」。設定に「依頼の署名」（求めるかの切り替え・届いている見本の名前と指紋と消すボタン・説明）。署名待ちの依頼には、Windows のパソコン版の中なら「このパソコンで署名」、署名の鍵を持つ Android 版の中なら「このスマホで署名」（§8）、それ以外なら「Windows のパソコン版か、Android 版（Pixel など）で署名してください」（鍵のまだ無い Android 版では「設定の「依頼の署名」で、このスマホを署名の端末にしてから署名してください」）。開いたときの `#xb-signed=…`（署名の結果）と `#xb-signer-offer=…`（端末の見本）を読み、上の窓口へ送って、結果を出し、`#` 以下を消す。

## 4. 受け取り役（receiver-rs）

- 署名の確かめは ring 0.17.14（手元のキャッシュにある）の `RsaPublicKeyComponents` と `RSA_PKCS1_2048_8192_SHA256`、指紋の SHA-256 も ring。
- 設定フォルダのファイル（書くときは一時ファイル＋名前の付け替え）:
  - `signers.json`: `{"version":1,"machine_id":"<UUID>","account_id":"<UUID>","signers":[{"key_id","name","kty":"RSA","n","e","added_at"}]}`
  - `signed-seen.json`: 動かした署名の印（`request:<依頼 ID>`・`reply:<依頼 ID>:<返事 ID>` → `signed_at`）。8 日より古い物は消す。
  - `signed-sessions.json`: 署名つきで動かした依頼の会話 ID（依頼 ID → 会話 ID）。新しい 500 件まで。
- `config.json` の `"require_signature": true` で「署名の無い依頼は動かさない」。既定は false（入れ替えただけでは何も変わらない）。
- コマンド（どれも本人がパソコンの前で打つ。入力が端末でなければ断る。ただしこれは AI の道具からうっかり動かないための関所で、新しいコンソールを開けば通れる。パソコンの中のプログラムが設定ファイルを直接書き換えるのと同じく §0 の「届かない所」）:
  - `--signers` 信じている端末の一覧（名前・指紋）。
  - `--trust-signers` サーバーから見本を読み、まだ信じていない物を 1 件ずつ出す（名前・指紋の最初の 12 字・届いた時刻。最後の 8 字は `?` で伏せる）。「署名する端末の画面に出ている指紋の、最後の 8 字を打ってください（違うなら Enter）」で、合えば `signers.json` に足す。初めてのときは `GET /api/machine/me` の `machine_id`・`user_id` を `signers.json` に書く（前に書いた物と違えば断る）。
  - `--untrust-signer <指紋か key_id の頭 8 字以上>` 外す。
  - `--signature-mode require|allow` `config.json` の `require_signature` を書き換える。
- claim で受け取った依頼の扱い（AI を起動する前）:
  - `signed_request` も `signed_reply` も無い: `require_signature` なら失敗にする（「署名の無い依頼なので、このパソコンは動かしませんでした。」）。そうでなければ今までどおり。
  - ある: 運ぶ形を確かめる（`key_id` が `signers.json` にある・署名が合う・payload の欄が §2 のとおり・`request_id` が受け取った依頼の ID・`account_id` が `signers.json` の物・`target` が自分の `machine_id`（新しい依頼だけ `"any"` も可）・`signed_at` が今の 7 日前から 10 分先まで）。返事のときは `signed_request`（元の依頼）も同じく確かめ、返事の `request_sha256` が元の依頼の payload の SHA-256 と同じかを見る。ただし元の依頼の時刻は見ない（返事を 7 日より長く待つ会話があるため。返事そのものの時刻と使い回しの印で守る）。使い回しの印は返事の方だけ。
  - 使い回し: 印が `signed-seen.json` にあれば断る。無ければ、AI を起動する前に印を書く。
  - 通ったら、依頼文を受け取り役が自分で組み立て直す（§5）。モデル・effort・確かめコマンドも署名の中身を使う（サーバーの値は使わない）。返事の会話 ID は `signed-sessions.json` の物だけ使う（無ければ新しい会話で、元の依頼と返事を並べる）。
  - 断るときは AI を起動せず、失敗として理由を返す。
  - 署名つきの依頼が会話 ID（UUID）つきで終わったら `signed-sessions.json` に書く。

## 5. 依頼文の組み立て（サーバーと受け取り役で同じ）

- 決まった文は `src/shared/request-prompt.json` に置き、サーバー（`buildRequestPrompt`）と受け取り役（Rust）の両方がそこから読む。受け取り役は `include_str!` で組み込む。
- 見本 `tests/fixtures/request-prompts.json`（2026-12-19 の `buildRequestPrompt` から作った 13 件）と同じ文になることを、`npm test` と `cargo test` の両方で確かめる。
- 組み立て方（今のサーバーと同じ）:
  - 新しい依頼: `/goal ` + 頭の行（頼んだ人・パソコン名・使うモデル〈effort〉・ゴール名・ゴール ID・グループの行・確かめの行）+ `頼まれたこと: ` + 本文（空なら決まった文）+ 空行 + 決まり文句 + 空行 + 完了の条件。
  - 返事（続ける会話あり）: `/goal [Xandurbolte からの返事] ` + 返事 + 空行 + 完了の条件。
  - 返事（続ける会話なし）: 新しい依頼と同じ形で、本文を「元の依頼 + 空行 + 見出し + 返事（空なら（空））」にする。
  - 頭の行に入れる名前は、書式の文字（Cf）と対になっていないサロゲートを消し、制御文字・行と段落の区切り（Cc・Zl・Zp）の続きを 1 つの空白にし、前後の空白を取る。
  - 長さは UTF-16 の数え方で 4000 まで。超えたら本文だけを字の切れ目で切り、印（依頼 ID 入り）を足す。

## 6. Windows のパソコン版（desktop）

- 鍵: Windows Hello の `KeyCredentialManager`（名前 `Xandurbolte 依頼の署名`）。無ければ作る（作るときも Windows Hello の確認が出る）。見本は `RetrievePublicKey(BCryptPublicKey)` の `BCRYPT_RSAKEY_BLOB` から n と e を取り出す。
- 署名の流れ:
  1. サーバーの画面が `<サーバー>/desktop-sign?nonce=<合言葉>&draft=<base64url(署名待ちの 1 件の JSON＝GET /api/signing/drafts の 1 件)>` へ移ろうとする。合言葉と「署名できる」の印は、アプリが画面に渡す `window.__XANDURBOLTE_DESKTOP__`（`{ v: 2, nonce, sign: true }`。「このパソコンで受け取る」と同じ合言葉）。画面は `sign === true` のときだけ「このパソコンで署名」を出す。
  2. アプリがその移動を止め、中身の形を確かめて覚え、アプリの中の画面 `sign.html` を出す。
  3. `sign.html` は全文を出す: 宛先のパソコン・ゴール名・書いた人と口（§3 の `written_by`・`written_via`。返事なら「元の依頼を出した人」〈署名済みの元の依頼から〉と「返事を書いた人」を分けて出す）・依頼文の全文（返事なら元の依頼と返事）・確かめコマンド（色を変える）・モデルと effort（返事なら、アプリが署名済みの元の依頼から取り出した物＝受け取り役が実際に使う物。サーバーの下書きの値は出さない。`Draft::settings()`）。口が `app` でなければ、見出しを「AI などが書いた依頼（返事）に署名する前に」にし、上に「この返事は AI が書きました。あなたが書いた文ではありません…」の注意を出し、書いた人と口を目立たせる。ボタンは「署名する」と「やめる」。
  4. 「署名する」で、アプリが §2 の payload を自分で組み立て（`signed_at` は今・返事の `reply_id` は新しく作る）、Windows Hello で署名し、サーバーの画面へ `#xb-signed=<base64url({"request_id","payload","signature","key_id"})>` を付けて戻る。画面がそれをサーバーへ送る。
- 端末の登録: トレイのメニュー「依頼の署名」→ アプリの中の画面 `signer.html`。鍵の有無と指紋を出す。「この端末で署名できるようにする」で鍵を作り、「見本をサーバーに届ける」でサーバーの画面へ `#xb-signer-offer=<base64url({"name","kty","n","e"})>` を付けて戻る。名前は「<コンピューター名> のパソコン版」。
- サーバーの画面には命令の権限を付けない（今と同じ）。署名の命令はアプリの中の画面だけが使える。
- Android の組み立てでは、この Rust の署名の命令は「この端末では署名できません」を返す（Android の署名は §8 の Kotlin の部品が受け持つ）。

## 7. 移し方と戻し方

1. サーバーを出す（設定は既定で切。今までどおり動く）。パソコン版より先に出す（新しいパソコン版は下書きの `written_by`・`written_via` が無いと断るため。§3）。
2. 受け取り役の新しい版を入れる（既定は `require_signature` なし。今までどおり動く）。
3. Windows のパソコン版の新しい版で「この端末で署名できるようにする」→「見本をサーバーに届ける」（予備の鍵）。Pixel の鍵は、Android 版の新しい版（内部テスト）を入れてから、設定の「依頼の署名」→「このスマホで署名できるようにする」→ アプリの画面で同じ 2 つを押して足す（§8）。
4. 各パソコンで `--trust-signers`（本人が端末の画面の指紋の最後の 8 字を打つ）。事務所PC → 自宅PC → MacBook。
5. 画面の設定で「依頼に署名を求める」を入れ、署名待ち → 署名 → 動く、を 1 件通す。
6. 各パソコンで `--signature-mode require`。
- 戻し方: パソコンごとに `--signature-mode allow`（サーバーからは戻せない）。画面の設定を切る。受け取り役を前の版に戻してもよい（サーバーの変更は古い受け取り役でも動く）。

## 8. Android 版（Pixel）で押す（ふだんの押し方・Duet の「スマホ通知から 1 回で」）

- 鍵: Android Keystore の RSA 2048、`setIsStrongBoxBacked(true)`（Titan M2 の中）。`setUserAuthenticationParameters(0, AUTH_BIOMETRIC_STRONG)`（押すたびに本人確認・使い回しの猶予なし）。署名は `SHA256withRSA`（StrongBox が受ける形。今の決まり §1 のまま）。端末の外には出ない。
  - StrongBox が無い端末では鍵を作らない（ふつうの Keystore に落とさない。「この端末では署名できません」）。
  - 顔で押せるのは、顔が「強い生体認証（Class 3）」の Pixel だけ（Pixel 8 以降）。Pixel 6・7 の顔は弱い扱いで鍵に使えないので指紋になる（**未確認**: はちみつきさんの Pixel の型）。
- 通知（ボタン 1 回＋指紋か顔）: 署名待ちの知らせを広げると、ゴール名・書いた人と口（§3。AI の文なら知らせにも「AI が書いた」と出す）・依頼文の頭・確かめコマンドが見える。知らせの「署名する」を押すと、アプリの中の画面（Kotlin の画面・サーバーから届けない）が全文と確かめコマンドを出し、その上にすぐ本人確認が出る。指紋か顔で終わる（ボタン 1 回＋本人確認）。中身の画面を通らずに押せる形（知らせのボタンだけで終わる形）は作らない（確かめコマンドを見ないまま押すのを防ぐため。全文の画面は本人確認の裏に見えている）。
- 中身はアプリがログインのクッキーで `GET /api/signing/drafts` から取り、署名をアプリが `POST /api/claude-requests/:id/signature` へ送る。
- 手間: Kotlin の画面と鍵の部品・通知のボタン・内部テストへの出し直し（はちみつきさんの Play Console での操作）。12-15 の「スマホ版は作らない」の決めは、通知（12-18）に続いて署名でも変わる。
- 作った形（2026-12-19・`desktop/src-tauri/gen/android/app/src/main/java/com/hachimitsuki/xandurbolte/`）:
  - `SigningProtocol.kt`: 端末なしで確かめられる部分（下書きの形の確かめ・payload の組み立て・key_id と指紋・知らせと画面の文）。パソコン版の `desktop/src-tauri/src/sign/protocol.rs` と同じ決まりで、同じ答え合わせの例（`SigningProtocolTest.kt`）を通す。Android の JSON（org.json）は端末なしのテストで動かないので、小さな読み書きを自分で持つ（同じ欄が 2 回ある JSON は断る）。
  - `SigningKey.kt`: 鍵（上のとおり）。Android 12 以降・StrongBox あり・強い生体認証が登録済みのときだけ使える（12 から `KeyInfo.securityLevel` で StrongBox の中かを確かめられるため）。鍵ができたときと、署名するたびに StrongBox の中かを確かめ、外なら使わない。指紋や顔の登録が変わると鍵は使えなくなる（作り直して見本を届け直す）。
  - `SigningServer.kt`: つなぎ先は固定の `https://xandurbolte-app.pages.dev`（スマホ版が開く唯一の住所・`desktop/src-tauri/src/lib.rs` の `MOBILE_APP_URL`。テストで同じかを確かめる）。ページから住所を受け取らない（別のサーバーへログインのクッキーを送らないため）。送るときは `Origin` に同じ住所と `Content-Type: application/json` を付ける（§3 の書き込みの決まり）。
  - `SignActivity.kt`（署名の画面）: 画面の写しを撮らせない（`FLAG_SECURE`）・ほかのアプリの窓が重なっているとボタンを押せない。宛先・確かめコマンド・モデルと effort を本文より上に出す（長い本文の下に隠さない）。本人確認（`BiometricPrompt`・強い生体認証だけ・顔でも確かめのボタンを押す）を自動で出すのは、知らせの「署名する」から開き、中身が 1 画面に収まったときだけ。ページから開いたとき（ページは何度でも開けるため）と長くて収まらないときは、最後まで読んで「署名する」を押してから出す。時刻と返事の ID は本人確認が通ってから決めて署名する。
  - 見えない字（向きを変える字 U+202E・幅ゼロの字・制御文字・行の区切り）は `[U+202E]` の形で見せる（確かめコマンドは書式の字を全部・ほかは絵文字のつなぎを残す）。署名する字は変えない。
  - 返事の画面と知らせの確かめコマンド・モデル・effort は、署名済みの元の依頼（`request_payload`）から出す。返事の署名にこの 3 つは入らず、受け取り役は元の依頼の物を使うため（サーバーの下書きの値を出すと、乗っ取られたサーバーが別のコマンドを見せられる）。パソコン版も同じ決まり（§6）。
  - `SignerActivity.kt`（端末の登録の画面）: 鍵を作る・指紋を出す・見本を届ける（名前は「<機種名> の Android 版」）・作り直す。
  - 通知: 種類 `signing` の知らせ（サーバーが送る `kind`）に「署名する」のボタンを付け、本文を下書きから「書いた人（口）・文の頭・確かめコマンド・宛先」にする（4 秒で取れなければサーバーの文のまま）。ロックしたままの画面には中身を出さない（「署名待ちの依頼があります」だけ）。鍵が使えない端末ではボタンを付けない。
  - 署名待ちの一覧は、対のないサロゲートを含む 1 件があっても、ほかの行は読めるように緩く読み、その 1 件だけを断る（元の依頼の payload は厳しく読む）。
  - ページとのつなぎ: 同じ `XandurbolteAndroid` に `signingState()`（ready／nokey／unavailable）・`openSign(依頼 ID)`・`openSigner()` を足す。中身も鍵もページに渡さない。古い Android 版にはこの 3 つが無いので、画面は「Windows のパソコン版か、Android 版（Pixel など）で署名してください」を出す。
  - **未確認**: 本物の Pixel での鍵づくり・本人確認・署名が受け取り役で通るか（このパソコンでは端末なしのテストと組み立てまで）。
