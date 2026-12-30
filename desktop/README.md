# Yuirelay の Windows と Android のアプリ

Yuirelay を、タブやアドレスバーのない専用の窓で使うアプリです。Tauri v2（Web の画面をデスクトップの窓に表示する仕組み）で作っています。

Windows のアプリです。Android 版は 2026-12-15 から使っていませんでしたが、2026-12-18 にスマホへの通知（FCM）を足して、Google Play の内部テスト用に 0.3.1 を組み立て直しました（下の「Android 版」。組み立ての道具の節などは 2026-11 の記録のままです）。

## 名前について（2026-12-21 に Xandurbolte から Yuirelay へ）

替えたのは、人の目に見える名前とアイコンだけです。

| 何 | 今 | わけ |
| --- | --- | --- |
| 窓の題名・トレイの名前（`src-tauri/src/lib.rs` の `APP_NAME`）・中の画面（`dist/`）の文 | Yuirelay | 見えるだけで、ほかの仕組みは読んでいないため |
| Android のアプリの名前（`res/values/strings.xml`）・アイコン・通知のアイコン | Yuirelay・y の輪 | 同じ |
| `tauri.conf.json` の `productName` | **Xandurbolte のまま** | Windows のインストーラーは、この名前で入れる場所（`%LOCALAPPDATA%\Xandurbolte`）・アプリの一覧の登録・前の版の見つけ方を決める。替えると前の版が見つからず、別のアプリとして 2 つ並んで入る。だからスタートメニューと Windows のアプリの一覧には前の名前で出る |
| インストーラーのファイル名 `Xandurbolte_x64-setup.exe` | 前のまま | 上の `productName` と、配る口（`src/server/downloads.ts`）・`latest.json`・`scripts/release-desktop.ps1` がこの名前でそろっているため |
| 識別子 `com.hachimitsuki.xandurbolte`・Windows Hello の鍵の名前（`src-tauri/src/sign/hello.rs` の `NAME`）・受け取り役の名前・画面とアプリの間の合図（`__XANDURBOLTE_DESKTOP__` など） | 前のまま | 替えると、保存した設定・登録した署名の鍵・入っている受け取り役が見つからなくなるため |

新しい名前とアイコンは、パソコン版・Android 版とも 0.3.6（Android の Play 用の番号は 3006）から入ります。0.3.5 までを入れている人は、0.3.6 が届くまで前の名前とアイコンのままです。Android 版は 0.3.7（3007）から、新しい住所 `https://yuirelay.pages.dev/` につながります（0.3.6 までは `https://xandurbolte-app.pages.dev/`）。パソコン版の 0.3.7 と、Android 版の 0.3.8 は出していません（パソコン版は 0.3.6 の次が 0.3.8・受け取り役 0.5.0 入り）。

パソコン版は、版が変わって最初に開いたときに 1 回だけ、Windows にアイコンの絵を読み直してもらいます（`src-tauri/src/icon_refresh.rs`）。Windows は絵を exe の場所ごとに覚えているので、これが無いと、更新したあともデスクトップの絵が前の「X」のまま残るためです。インストーラーは 32 ビットで、そこから同じ合図を出しても替わりませんでした（2026-12-22 に Windows サンドボックスで確かめた）。

## つなぎ先と自動更新（0.2.0 から・2026-12-15）

サーバーの住所は、アプリの中に持っていません。**最初に起動したとき**「つなぐサーバーを決めます」の画面が出るので、Yuirelay を用意した人（ふつうは自分）のサーバーの住所（例: `https://<名前>.pages.dev/`）を入れて「つなぐ」を押します。

- 入れた住所は、アプリの設定用フォルダの `server.json` に保存します（Windows では `%APPDATA%\com.hachimitsuki.xandurbolte\server.json`）。保存の前に、その住所が Yuirelay のサーバーか（`/api/auth/me` に 1 回だけ問い合わせて、ログインしていない人への返事の形を見る）を確かめます。https だけ・ポート番号なし・ID やパスワードなしです
- 窓が開いてよいのは、保存した住所のサーバーだけです。ほかの住所へ移ろうとしたら、いつものブラウザで開きます
- あとで変えるときは、トレイの「つなぐ先を変える」。やめるときは「やめる」で元のサーバーに戻ります
- 住所の保存と窓の移動をする命令は、アプリの中の画面からだけ呼べます。サーバーのページには、Tauri の命令を一つも許していません（実物で、サーバーのページから呼ぶと全部断られることを確かめました）

**自動更新**: アプリは、起動の約 20 秒後と、そのあと 6 時間ごとに、つなぎ先の `/downloads/latest.json` を見に行きます。今の版より新しければ、インストーラーを落として署名を確かめ、入れ替えて自分で開き直します（進み具合の小さな窓が出ます）。窓を開いて使っているあいだの 6 時間ごとの確かめでは入れません。トレイの「更新を確かめる」は、いつでも確かめて入れます。

- 署名が合わない物は入れません（切れません）。署名は、持ち主が持つ鍵で付けます。鍵の作り方・置き場・出し方は `RELEASING.md` の「パソコン版の出し方」
- 更新の知らせとインストーラーは、つなぎ先のサーバーのものを使います（`latest.json` の中の住所は、サーバーが自分の住所に書き換えて返します）。写した人は、写した人のサーバーの版を使います
- **0.1.1 以前を入れている人**は更新の仕組みが無いので、0.2.0 を 1 回だけ手で入れ直してください。最初の 1 回だけ住所を入れます

中身は、つないだサーバーの画面をそのまま表示します。Web 側の画面が更新されれば、次にアプリを起動したときに反映されます。画面の更新だけなら入れ直す必要はありません。窓やトレイの機能を更新するときは、新しい版が自動で入ります。インターネット接続が必要で、オフライン用の画面はありません。

「×」は窓を隠すだけなので、Web 側の更新を確実に読み込むには、トレイの「終了」を選んでからアプリを起動し直します。

## 依頼の署名

このパソコンで受け取る依頼に署名するだけなら、下の「セットアップを始める」で全部入ります。ここは、別のパソコンで受け取る依頼に、この端末で署名したいときの手順です。

Windows のトレイで「依頼の署名」を開き、「この端末で署名できるようにする」を押します。Windows Hello で本人確認を済ませたら「見本をサーバーに届ける」を押します。署名に使う鍵はこの端末に残ります。

受け取るパソコンで受け取り役の `--trust-signers` を実行します。トレイからもう一度「依頼の署名」を開き、受け取るパソコンに出る指紋の最初の 12 字が同じときだけ、この画面の指紋の最後の 8 字を受け取るパソコンに入力します（受け取るパソコンには最後の 8 字を出さないので、端末を見ないと打てません）。

依頼や返事に署名するときは、アプリの確認画面で宛先、頼んだ人、全文、モデルを確かめてください。確かめコマンドはパソコンで直接動きます。内容が分からなければ「やめる」で戻れます。

## 組み立てる（Windows）

組み立てる Windows PC には、次の道具が必要です。完成したアプリを使うだけの人には、Node.js・Rust・Build Tools は不要です。

- Node.js 24 LTS と npm（必要な部品をそろえる道具）。
- Rust の MSVC 版（Windows 向けの実行ファイルを作る道具）。
- Visual Studio Build Tools の「C++ によるデスクトップ開発」と Windows SDK（Windows 向けの組み立てに必要な部品）。
- Microsoft Edge WebView2 Runtime（アプリ内で Web ページを表示する部品。通常は Windows に入っています）。

PowerShell で、この `desktop` フォルダを開いて順に実行します。

```powershell
npm install
npm run build
```

**配る版は `npm run build` ではなく、署名つきで組み立てる `scripts/release-desktop.ps1` で作ります**（手順は `RELEASING.md`。組み立てと署名は分けて動かせます）。`npm run build` で作ったインストーラーには更新の確かめ用の鍵が入っていないので、更新を確かめられません（自分の試し用）。

アイコン（`src-tauri/icons/` と Android の `gen/android/app/src/main/res/mipmap-*`・通知の `drawable/ic_stat_xandurbolte.xml`）は、できあがった物をリポジトリに入れてあるので、組み立ての前に作る必要はありません。前にあった `npm run icon`（`src-tauri/icons/source.svg` から全部を作り直す命令）は、2026-12-21 に外しました。これを回すと、点の目にそろえて描いた小さいサイズ（`icon.ico` の 16・24・32・48px と `32x32.png`）と、地とマークを分けた Android の形が、大きい絵を縮めただけの物に置き換わり、小さいサイズで y がつぶれるためです（Yuirelay のアイコンへ替えたとき、小さいサイズと Android の形は別に描いて入れました）。大きいサイズだけ作り直したいときは、`npx tauri icon src-tauri/icons/source.svg -o <別のフォルダ>` で別のフォルダに出し、要る物だけを写してください。`npm run build` は Rust の部品も取得するため、初回は時間がかかります。

できあがるインストーラー（アプリを入れるためのファイル）は `desktop/src-tauri/target/release/bundle/nsis/` にある `Xandurbolte_<版の番号>_*_setup.exe` です。名前の「版の番号」は `src-tauri/tauri.conf.json` の `version` と同じです（例: `0.2.0`）。実行ファイル単体は `desktop/src-tauri/target/release/xandurbolte-desktop.exe` にあります。

開発中に動かす場合は、部品を用意したあと `npm run dev` を使います。この場合も、最初の起動で住所を入れる画面が出ます。

## 「セットアップを始める」（パソコン版の中だけ・0.4.0・2026-12-27）

「PCとつなぐ」ゴールのボタンか、トレイの「セットアップ」から開く、アプリの中の画面（`dist/connect.html`・`connect.js`・`setup.css`）です。Claude Code の準備 → ログイン → 署名の鍵 → 受け取り役 → 署名と照合の設定 → 照合の受け口 → 照合する側、の 7 段を順に進めます。決まりと守りは `docs/in-app-setup.md`。

- **どこまで済んだか**は、開くたびに受け取り役の `--setup-status` で実物を見て決めます。途中で閉じても、続きから始まります。
- **本人確認**は `src-tauri/src/setup/owner.rs`。受け取り役の `--owner` を動かし、受け取った文の中身を画面に出し、本人がボタンを押したら、その文そのものに Windows Hello で署名して返します。1 つの文で 1 回・5 分まで。別の画面へ移ると捨てます。
- **命令**（`setup_status`・`setup_key`・`setup_change` など）は、アプリの中のページだけが呼べます（`permissions/setup.toml`・`capabilities/default.json` は `local: true` のまま）。サーバーのページができるのは、つなぐ鍵を渡してこの画面を開くことだけで、開いても本人が押すまで何も始まりません。
- **前からつないでいるパソコン**では、今の様子を出すだけです。「署名と照合を入れる」を押すまで何も変わりません。
- **まっさらな Windows での通し**は `scripts/sandbox/auto-setup-check.ps1`（`docs/clean-pc-check.md`）。偽の Windows Hello を使う試し用の組み立て（feature `insecure-local-test`・受け取り役は `insecure-test-hello`）で動かします。配る台本は、この組み立てを断ります。

下は、その中の「受け取り役を入れる」段の記録です（2026-12-17 に「このパソコンで受け取る」の名前で作った物。0.4.0 で 4 段目になりました）。

### 受け取り役を入れる段（2026-12-17）

Claude Code に指示文を貼らない人のための道です。パソコン版の中で Yuirelay を開き、「PCとつなぐ」ゴールのパネルでボタンを押すと、パソコン版が同梱した受け取り役（`xandurbolte-receiver.exe`）を `--setup` で動かします。PowerShell を本人が開くことはありません。

**Codex の人は、この道だけです**（2026-12-18 から）。受け取り役の `--setup` は、Claude Code が無く Codex があれば Codex を選びます（`receiver-rs/README.md` の「Codex で動かす」）。2026-12-18 の試し（Claude Code の無い Windows サンドボックス・Codex 0.179.0）で、指示文を Codex に貼る道は Codex 側に 2 回止められ、このボタンの道は通りました。そのため画面の案内と指示文（v5）から Codex 向けの手順を消し、Codex の人にはこのボタンを案内します。Mac にはパソコン版が無い（下の「Mac 版を作らない理由」）ので、Codex だけの Mac はいまはつなげません。

- **流れ**: パネルが鍵（`xbc_…`）を作る → `/desktop-connect#code=<鍵>&n=<合言葉>` へ移る → パソコン版（`src-tauri/src/connect.rs`・`lib.rs` の `on_navigation`）がその移動を止めて鍵をメモリにだけ置き、窓をアプリの中の `connect.html` へ移す → 「はい・入れる」で `connect_run` が受け取り役を動かす（窓なし・5 分で打ち切り・最後の行 `RESULT=OK` か `RESULT=NG <理由>` を読む）。
- **合言葉の理由**: グループのゴールの本文やコメントに `/desktop-connect#code=<他人の鍵>` というリンクを書かれ、パソコン版の中で押されると、他人のアカウントのパソコンとしてつながる恐れがあります（つながると、相手がこのパソコンの Claude を確認なしで動かせる）。そこで、パソコン版が起動のたびに乱数 32 バイト（16 進 64 字）の合言葉を作り、保存したサーバーのページを読み終えるたびにそのページへ差し込みます。合言葉が付いた移動だけを受け入れ、1 回使ったら作り直します。書かれたリンクでは合言葉を知り得ません。合言葉が無い（古いパソコン版・ふつうのブラウザ）ときは、パネルにボタンが出ません。
- **権限**: サーバーのページには権限を渡しません（`capabilities/default.json` は `local: true` のまま）。新しい命令（`connect_status`・`connect_run`・`connect_install_claude`・`connect_login`・`connect_clear`）はアプリの中のページからだけ呼べます。サーバーの住所はページから受け取らず、保存した物だけを使います。shell プラグインは足していません（`std::process::Command` で動かします）。
- **同梱**: `tauri.conf.json` の `bundle.externalBin` に `binaries/xandurbolte-receiver` があり、組み立てには `src-tauri/binaries/xandurbolte-receiver-x86_64-pc-windows-msvc.exe` が要ります（`.gitignore` 済み・コミットしない）。`scripts/release-desktop.ps1` が、組み立ての前に `receiver-rs` を `cargo build --release --locked` で組み立ててここへ写し、私的な文字が入っていないかの確かめも当てます。`npm run build` で自分の試しを組み立てるときは、この exe を自分で置いてください。実行時は、パソコン版の exe の隣の `xandurbolte-receiver.exe` を使います。
- **Claude Code を入れる流れ**: 受け取り役が `no-claude`（Claude Code も Codex も見つからない）を返したら、画面で「入れますか？」と聞き、「はい」のときだけ公式の入れ方（Windows PowerShell の 1 行・https://code.claude.com/docs/en/setup ）を裏で動かします（直前が `no-claude` のときだけ動く・10 分で打ち切り・出力は画面に渡さない）。入ったら「ログイン」の画面（`claude.exe auth login` を見える窓で開く）→「続ける」でもう一度 `--setup`。`claude-not-logged-in` のときも同じログインの画面です。同じ画面に「Codex を使うときは［やめる］→ Codex を入れて codex login → もう一度ボタン」も書いてあります。Codex の `codex-not-logged-in`・`codex-model-unavailable` は、受け取り役の日本語 1 行（「…してから、サンダーボルトに戻って『このパソコンで受け取る』をもう一度押してください」）をそのまま出します。
- **パソコン版より後に入れた Codex も見つける**: パソコン版は起動したときの PATH を受け取り役に渡すので、パソコン版を開いたあとに入れた Codex は、その PATH に入っていません（2026-12-18 にサンドボックスで、開き直すまで「Claude Code も Codex も見つかりません」になった）。受け取り役は `--setup` のときだけ、保存された PATH（新しい窓が受け取る物）を登録簿から読んで後ろに足してから探します。Codex の公式の入れ方の置き場（`%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`）も見ます。パソコン版の側は変えていません。この直しはパソコン版に同梱する受け取り役に入るので、届くのはその受け取り役を同梱した新しいパソコン版からです。
- **ログインの窓も、後から入れた Claude Code を見つける**（2026-12-19）: パソコン版の `connect_login`（`claude.exe auth login` を見える窓で開く）も、受け取り役と同じく、保存された PATH（全員用・自分用。登録簿から読むだけ）を今の PATH の後ろに足してから `claude.exe` を探し、`~\.local\bin\claude.exe` も見ます。開いた窓にも足した PATH を渡します（パソコン版自身の PATH は変えません）。それまでは、パソコン版を開いたあとに PATH の新しい置き場（winget の Links など）へ Claude Code を入れると、受け取り役は見つけて `claude-not-logged-in` になるのに、ログインの窓は「開けませんでした」になり、パソコン版を開き直すよう案内していました。登録簿の全員用の PATH は `%SystemRoot%\system32` の形で保存されているので、`%…%` は今の環境変数で置き換えます（`expand_env`）。
- **ログインの窓が見つけない物**: npm で入れた Claude Code（`claude.cmd` と `claude.ps1` だけ）。受け取り役は `claude.ps1` を PowerShell 7 で動かせますが、ログインの窓は `claude.exe` だけを開きます。そのときの画面の文は「黒い窓（PowerShell など）で `claude auth login` を打ってログインし、［もう一度］→［続ける］」です。
- **確かめていないこと**: 本物のパソコン版の画面での通し（まっさらな Windows で行う）／`claude auth login` だけでログインが済むか／公式の入れ方の 1 行を、このアプリから動かしたときの実際の結果。

## 入れる・消す（Windows）

インストーラーを開き、表示される案内に沿って進めます。自分の Windows ユーザーだけに入る設定なので、アプリの導入に管理者の許可は不要です。WebView2 がない PC では、表示用の部品の取得が必要になります。

WebView2 の登録簿（レジストリ）の版と、実際の置き場のフォルダが食い違っている PC（2026-12-18 に Windows サンドボックスで実際に起きた）では、そのままだと「Could not find the WebView2 Runtime」で開けません。そのため 0.3.0 から、起動のいちばん最初に、登録簿が指すフォルダに本体（`msedgewebview2.exe`）があるかを確かめ、無いときだけ、実際にある一番新しい版のフォルダを `WEBVIEW2_BROWSER_EXECUTABLE_FOLDER` で WebView2 に教えます（`src-tauri/src/webview2.rs`）。入れる側（Tauri の `webviewInstallMode`）は変えていません。入れる側は登録簿に版があると WebView2 を入れずに飛ばし、Microsoft の入れ直しの道具を動かしても食い違いは直らなかった（0x80040902）ためです。

消すときは、先にトレイの「終了」を選びます。その後 Windows の「設定」→「アプリ」→「インストールされているアプリ」（Windows 10 では「アプリと機能」）で「Xandurbolte」を選び（アプリの一覧には前の名前で出ます。上の「名前について」）、アンインストールします。本番サイト上のデータは消えません。

### Web 版のダウンロードのボタン（2026-11-09）

Web 版をブラウザの広い画面で開くと、左の欄の下に「パソコン版をダウンロード」のボタンがあります（スマホの幅とパソコン版の窓の中では出ません）。`/downloads/` 以下は、次の 3 ファイルだけログインなしで渡し、ほかはログインを確かめてから渡します（`src/server/downloads.ts`・`functions/downloads/[[path]].ts`）。

- `Xandurbolte_x64-setup.exe`（インストーラー）・`Xandurbolte_x64-setup.exe.sig`（署名）・`latest.json`（更新の知らせ）。自動更新が、ログインの無い状態で取りに来るためです。中に入っているのは、つなぎ先を持たない殻と署名だけです
- 3 ファイルは `public/downloads/` にあり、Web 版を組み立てると `dist/downloads/` に写る。**公開用にも入れます**（写した人の画面のボタンが使えるように）
- パソコン版を直したら: `tauri.conf.json` の `version` を上げ、`scripts/release-desktop.ps1` で 3 ファイルを作り直し、Web 版を組み立てて公開する（`RELEASING.md`）
- 署名の無いインストーラーなので、落とすときと開くときに Edge と Windows が警告を出すことがあります（「保持する」→「詳細情報」→「実行」で進める）。Windows 11 の「スマート アプリ コントロール」が有効なパソコンでは開けないことがあり、そのときはブラウザで使い、受け取り役は「PCとつなぐ」の指示文を AI に貼る道で入れる
- **署名（発行元の証明）は付けない・Mac のパソコン版は作らない**（2026-12-18 のはちみつきさんの判断。判断シートの控えは持ち主の作業場）。理由: 日本の個人は Azure の署名サービス（Artifact Signing）を使えず（組織だけ・https://learn.microsoft.com/en-us/azure/artifact-signing/quickstart ）、ふつうの証明書でも EV でも SmartScreen の警告は評判がたまるまで出る（https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/smartscreen-reputation ）ため、今はお金に見合わない。Mac の人は指示文を AI に貼る道で受け取り役を入れられる。決め直すのは、配る人が増えて警告で困る声が出たとき・AI を持たない Mac の人に配りたくなったとき（Mac は Apple の開発者登録 年 99 米ドルが要る）

## 普段の使い方（Windows）

- 初回は中央に 1280×840 の窓が開きます。最小サイズは 360×600 です。
- 前回の窓の位置・大きさ・最大化を覚えます。非表示や最小化の状態は覚えません。
- 窓の「×」は窓を隠す操作です。アプリは終了せず、トレイ（画面右下の時計の近く。隠れている場合は「∧」の中）に残ります。
- トレイのアイコンを左クリックすると窓を表示します。最小化していたら元に戻します。右クリックの「開く」でも同じです。
- 完全に終えるときは、トレイを右クリックして「終了」を選びます。
- アプリをもう一度起動しても窓は増えず、今の窓が手前に出ます。

ログインは本番サイトと同じメールアドレスとパスワードを使います。クッキー（ログインしたことを端末に記憶する情報）はアプリ内の WebView2 に保存されるため、普段のブラウザとは別に最初のログインが必要です。有効期限などは本番サイトの仕組みに従います。

外部の Web リンクは、Windows で既定にしたいつものブラウザで開きます。「新しいタブ・窓で開く」リンクもブラウザに渡し、アプリ内の窓は増やしません。メール・電話のリンクは Windows の対応アプリへ渡します。ファイルやスクリプトを開く形式のリンクは渡しません。

## 自動起動を止める（Windows）

アプリを初めて起動したときだけ、Windows へのログイン時に起動する設定を有効にします。自動起動では窓を表示せず、トレイだけに現れます。

トレイを右クリックし、「ログイン時に起動」のチェックを外すと止められます。もう一度選ぶと有効になります。Windows の「設定」→「アプリ」→「スタートアップ」から止めることもできます。

アプリの設定用フォルダ（`app_config_dir`）に `autostart-initialized` という印を残し、一度外した設定を次の起動で勝手に戻さないようにしています。印を消すと、初回として再び登録します。登録の初期処理に失敗した場合は、トレイのメニューから有効にしてください。

## Android 版

Google Play の内部テスト（指定した人だけが Play から入れられる配布）に出すための AAB と、USB で入れるための APK を作れます。

### 通知（スマホへの知らせ）

サーバーから FCM（Google がスマホに知らせを届ける仕組み）で通知が届きます。通知を押すと、アプリでその依頼が開きます。Android 13 以降では、通知を使える版を初めて開いたときに一度だけ許可を聞きます。あとからアプリのボタンでも設定できます。

組み立てる前に、自分のユーザーフォルダの下の `.xandurbolte-signing` に `google-services.json`（通知の設定ファイル）を置きます。コードの保管場所には入れないでください。環境変数（組み立てる道具に渡す設定）`XANDURBOLTE_GOOGLE_SERVICES_JSON` にファイルの場所を指定すると、そちらを優先します。ファイルがない、読めない、このアプリの設定がそろわない場合は、通知なしで組み立てます。

Google Play に出し直すときは、組み立てる前に `src-tauri/tauri.conf.json` の `version`（アプリの版）を上げてください。

### 依頼の署名（0.3.3 から）

Pixel など、StrongBox（鍵を守る専用の部品）と強い生体認証（指紋か、Pixel 8 以降の顔）がある Android 12 以降の端末で、依頼に署名できます。鍵はスマホの中だけにあり、署名するたびに指紋か顔で確かめます。決まりと作りは `docs/request-signing.md` の §8 です。

1. アプリでログインし、設定の「依頼の署名」→「このスマホで署名できるようにする」を押します。
2. 開いた画面で「この端末で署名できるようにする」（鍵を作る）→「見本をサーバーに届ける」を押します。画面に指紋が出ます。
3. 受け取る各パソコンで受け取り役の `--trust-signers` を打ち、スマホの画面の指紋の最後の 8 字を入れます。
4. 「署名待ち」の知らせの「署名する」を押すと、全文の画面と指紋か顔の確認が出ます（中身が 1 画面に収まらないときは、最後まで読んでから「署名する」を押します）。

`src-tauri/tauri.android.conf.json` は Android 版のときだけ重なる設定です。パソコン版だけで使う受け取り役の同梱（`externalBin`）と自動更新（`plugins.updater`）を外します。これが無いと、パソコン版にそれらを足した 0.3.0 以降、Android 版は組み立てに失敗します（受け取り役の exe が無い・自動更新の設定を読む部品が Android に入っていないため。2026-12-18 に確かめた）。

### 組み立ての道具（初回だけ）

Windows PC に次の道具を用意します。道具の一覧の出典は [Tauri の準備手順](https://v2.tauri.app/start/prerequisites/) です。

- Android Studio（Android 用の開発の道具）。2026-11-07 は、2026.2.2.8 を winget（Windows のアプリを入れる道具）の `Google.AndroidStudio` で入れました。途中で管理者の許可の画面が出ます。
- Android SDK（Android のアプリを組み立てる部品）。置き場は `%LOCALAPPDATA%\Android\Sdk` です。commandlinetools（コマンドで SDK を管理する道具）を SDK の中の `cmdline-tools\latest` に置き、sdkmanager（SDK の部品を入れる道具）で `platform-tools`・`platforms;android-36`・`build-tools;36.0.0`・`ndk;29.0.14206865` を入れました。規約への同意が必要です。NDK は Rust などのコードを Android 向けに組み立てる道具です。組み立て時に必要な compileSdk 37（組み立てに使う Android の版）の部品は、Gradle（Android の組み立てを進める道具）が自分で取り込みます。
- Rust の Android 用の部品。下のコマンドで追加します。
- Windows の開発者モード。オフのままだと組み立てが止まるため、Windows の設定でオンにしてください。出典: [Tauri の報告 #16087](https://github.com/tauri-apps/tauri/issues/16087)。

Rust の Android 用の部品は、PowerShell で次を実行して追加します。

```powershell
rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android
```

### 組み立てる

PowerShell で、この `desktop` フォルダを開きます。環境変数（道具の置き場を伝える設定）は Windows に登録せず、PowerShell の画面ごとに次の 3 行を実行してから組み立てます。

```powershell
$env:JAVA_HOME = 'C:\Program Files\Android\Android Studio\jbr'
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
$env:NDK_HOME = "$env:ANDROID_HOME\ndk\" + (Get-ChildItem -Name "$env:ANDROID_HOME\ndk" | Select-Object -Last 1)
```

続けて、初回だけ `npm install` を実行します。組み立てる前に、下の「署名（入れるための印）」の手順で提出用の鍵を 1 回だけ作ってください。USB で入れる版は `npm run android:build` で組み立てます。

```powershell
npm install # 初回だけ
npm run android:build
```

できあがる APK（Android に入れるためのファイル）は `desktop/src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release.apk` です。2026-11-07 は 9.9MB で、Pixel 向けの arm64（CPU の種類）だけを含みます。初回は Gradle の部品の取り込みで約 4 分かかりました。

Google Play の内部テストに出す版は、次で AAB（Play に提出するためのファイル）を作ります。aarch64・armv7・x86_64（端末の CPU の種類）を含めます。

```powershell
npm run android:bundle
```

できる AAB は、この `desktop` フォルダから見て `src-tauri/gen/android/app/build/outputs/bundle/universalRelease/app-universal-release.aab` です。Play Console（Play への提出を管理する画面）の内部テストに、このファイルを上げます。

Play に上げ直すたびに、組み立てる前に `src-tauri/tauri.conf.json` の `version`（アプリの版）を上げてください。たとえば `0.1.0` の次は `0.1.1` にします。Tauri はこの値から `versionCode`（Play が新旧を見分ける番号）を作るので、同じ番号のままでは Play が受け取りません。

組み立ての途中で、Kotlin（Android 側の処理を書く言語）の「this and base files have different roots」という長いエラーの表示が出ることがあります。C ドライブ（Rust の部品の置き場）と D ドライブ（このリポジトリ）にまたがるための表示です。「Using fallback strategy」（別の方法に切り替える）と出て組み立てが続き、最後まで通れば問題ありません。

### 署名（入れるための印）

release（配布用の組み立て）には、upload key（Play に上げる人を確かめるための鍵）で署名します。設定は `src-tauri/gen/android/app/build.gradle.kts` にあり、[Tauri の署名の手順](https://v2.tauri.app/distribute/sign/android/) と同じ 3 項目を使います。

Android Studio を用意したあと、この `desktop` フォルダを PowerShell 7 で開き、次を **1 回だけ** 実行します。

```powershell
.\scripts\new-upload-key.ps1
```

置き場は `$HOME\.xandurbolte-signing\`（Windows の自分のユーザーフォルダの下）です。`upload.jks`（鍵のファイル）と `keystore.properties`（鍵の場所と合言葉を書く設定ファイル）を作ります。既にどちらかがあれば、上書きせずに止まります。

合言葉は英数字 32 文字で自動で決め、鍵の隣の `keystore.properties` に書きます。画面には出しません。このファイルには `storeFile`（鍵の絶対パス。区切りは `/`）、`password`（合言葉）、`keyAlias`（鍵の名前。`upload`）の 3 項目を入れます。鍵の入れ物と鍵そのものには、同じ `password` を使います。

組み立て時は、環境変数 `XANDURBOLTE_SIGNING_PROPERTIES`（設定ファイルの場所を指定する値）があれば、そのパスを読みます。なければ Java の `user.home`（自分のユーザーフォルダ）の下の `.xandurbolte-signing/keystore.properties` を読みます。ファイルがない、または必要な項目がないときは、release の組み立てだけが止まります。設定の読み込みと debug（開発用の組み立て）は続けられます。

**鍵と `keystore.properties` は、リポジトリ（コードの保管場所）にも、OneDrive などの同期のフォルダにも入れないでください。** 控えは作らず、このパソコンだけに置く形にしています（2026-11-07 の判断）。提出用の鍵を失くした場合は、Play Console で提出用の鍵のリセット（作り直した鍵への変更）を申し込めます。出典: [Google Play の鍵の管理とリセットの手順](https://support.google.com/googleplay/android-developer/answer/9842756)。

Play App Signing（Play が配布するアプリに署名する仕組み）では、Play がスマホに入る最終の印を付け直します。そのため、Play から入れた版と、提出用の鍵で署名して USB から入れた版は、互いに上書きできません。切り替えるときは、先にスマホからアプリを消します。アプリの中のログインも消えます。以前の開発用の鍵で署名した版から切り替えるときも同じです。

### スマホに入れる

スマホ側で、次の順に準備します。機種によって設定の名前が少し違います。出典: [Android の開発者向けオプション](https://developer.android.com/studio/debug/dev-options)。

1. 「設定」→「デバイス情報」→「ビルド番号」を 7 回たたきます。
2. 「設定」→「システム」→「開発者向けオプション」を開き、「USB デバッグ」（USB でパソコンから操作できる設定）をオンにします。
3. USB でパソコンにつなぎ、「USB デバッグを許可しますか？」と出たら許可します。

パソコン側では、同じ `desktop` フォルダを PowerShell で開き、adb（USB でスマホを操作する道具）で接続を確かめます。

```powershell
& "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe" devices
```

スマホの行に `device` と出ることを確かめてから、上で作った APK を入れます。`-r` は上書きで入れる指定です。

```powershell
& "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe" install -r ".\src-tauri\gen\android\app\build\outputs\apk\universal\release\app-universal-release.apk"
```

消すときは、スマホでアプリを長押しして「アンインストール」を選ぶか、パソコンから次を実行します。

```powershell
& "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe" uninstall com.hachimitsuki.xandurbolte
```

### パソコン版との違い

- スマホでは、トレイ・自動起動・窓の記憶・二重起動防止はありません。使っている Tauri の部品がスマホに対応していないため、コードを `#[cfg(desktop)]`（パソコン向けだけに含める指定）で分けています。
- 画面は本番の https://yuirelay.pages.dev/ をそのまま全面に出します。本番の外のリンクは、スマホのいつものブラウザで開きます。
- 画面の上はスマホの時計・電池の帯の下から始め、帯の部分はヘッダーと同じ紺で塗ります。Android 15 以降は画面が帯の裏まで広がる決まりのためです。設定は `src-tauri/gen/android/app/src/main/java/com/hachimitsuki/xandurbolte/MainActivity.kt` にあります。キーボードが出たときは、その分だけ画面を縮めます。
- Android の「戻る」操作は、ページの履歴があれば 1 つ前に戻り、無ければアプリを閉じます。wry（Tauri が Web の画面を表示するために使う部品）の作りです。
- 「新しいタブで開く」リンクは、パソコン版と扱いが違います。Tauri の別窓の処理がスマホに対応していないため、別窓を作る処理はパソコンだけに付けています。スマホでは同じ画面での移動として扱われ、本番の外ならブラウザへ渡る見込みです（実物では未確認）。
- ログインはスマホのアプリの中に別に記憶されます。Chrome とは別なので、アプリでもログインが必要です。

### `gen/android` について

`src-tauri/gen/android/` は、`tauri android init` で作った Android の作り一式です。アイコン（`src-tauri/icons/android/` を写したもの）と署名の設定を直した状態で、リポジトリに入れてあります。

作り直すために `tauri android init` をやり直すと、アイコンと署名の設定を直し直す必要があります。組み立ての生成物は、中の `.gitignore`（リポジトリに入れないファイルの指定）で除いています。

## 組み立て後の確認

本番ページには Tauri の内部機能を使う権限を渡していません。窓・トレイ・自動起動・窓の記憶は、アプリ側の Rust（Windows 側の処理を書く言語）で管理します。`dist/index.html` は組み立て用の小さな同梱ページです。

### 確かめた結果（2026-11-06・Windows 11・Tauri 2.12.5）

組み立てに使った部品の版: tauri 2.12.5、autostart 2.7.0、opener 2.7.2、single-instance 2.5.5、window-state 2.5.0（`src-tauri/Cargo.lock`）。初回の組み立ては約 2 分 30 秒。インストーラーは 2.0MB、アプリ本体は 9.4MB。

インストーラーで入れて、次を実物で確かめました。

- 入れた先は `%LOCALAPPDATA%\Xandurbolte`。スタートメニューと Windows の「アプリ」の一覧に「Xandurbolte」が出る
- 起動すると題名「Xandurbolte」の窓が 1 枚開き、本番のログインの画面を表示する（タブ・アドレスバーなし）
- 初回の起動で、Windows のログイン時に起動する登録（`--autostart` 付き）が入る
- 「×」で窓が隠れ、アプリは動き続ける。隠れている間にもう一度起動すると、窓は増えずに今の窓が出る
- 窓の位置と大きさを変えて隠し、アプリを止めて起動し直すと、同じ位置と大きさで開く
- `--autostart` で起動すると窓を出さない
- リポジトリのルートの `npm test`（201 件）と `npm run build` は今までどおり通る

まだ人の手で確かめていないこと:

1. ログインと、アプリを起動し直したあともログインが続くこと
2. トレイのアイコンの左クリック・右クリックのメニュー（「開く」「ログイン時に起動」「終了」）
3. 本文の外のリンク（GitHub など）と、新しい窓で開くリンクが、いつものブラウザで開くこと
4. Windows に入り直したとき、トレイだけで起動すること

### 確かめた結果（2026-12-15・Windows 11・つなぎ先の入力と自動更新）

組み立てに使った部品の版: tauri 2.12.5、updater 2.14.1、dialog 2.8.4（`src-tauri/Cargo.lock`）。インストーラーは約 3.2MB（0.1.1 は 2.0MB）、アプリ本体は約 14MB。

試しは、本物の署名の鍵とは別に作った**使い捨ての鍵**と、本物とは別の名前（`XandurbolteTest`・識別子 `com.hachimitsuki.xandurbolte.test`）で行いました（試しに使った鍵・入れた試し版・自動起動の登録・保存データは、終わったあと全部消しました）。更新の取りに行き先は、手元で立てた `wrangler pages dev`（本物の `functions/downloads` の処理）です。http の手元のサーバーを許すのは、試し専用の組み立てだけ（`--features insecure-local-test`。配る版には入りません）。

実物で確かめたこと:

1. 初回に「つなぐサーバーを決めます」が出る。空・https でない・ポート番号つき・ID 入り・Xandurbolte でないサーバー・つながらない住所は、それぞれ別の案内が出て保存されない
2. 本物の新しい住所 `https://xandurbolte-app.pages.dev/` を入れると、1 回の問い合わせ（`/api/auth/me` は 401）で確かめて保存し、ログインの画面が開く。保存した住所は `server.json` に入る
3. 「つなぐ先を変える」の画面（今のつなぎ先つき）が出て、「やめる」で元のサーバーに戻る
4. サーバーのページ（本物の住所のページ）から、住所の保存・窓の移動・更新・ダイアログ・窓を隠す・ブラウザを開く、のどの Tauri の命令を呼んでも断られる
5. 起動の約 20 秒後に、新しい版（試し版の 0.9.2 → 0.9.4。言語を選ぶ画面を切った設定の版）を自分で見つけて落とし、署名を確かめ、入れ替えて、もう一度開く。入れ替えは約 3 秒、保存した住所は残る
6. 署名を壊した（インストーラーを 1 バイトだけ変えた）物と、署名が別の版のものの「新しい版」の知らせは、どちらも入れずに断る（インストーラーの起動も無い）
7. `latest.json` の中の住所は、サーバーが自分の住所に書き換えて返す。外のサーバーを指す住所は渡さない。インストーラー・署名・`latest.json` 以外は、今までどおりログインが要る（`tests/downloads.test.ts`）
8. 配る版のプログラムの中に、この PC のユーザー名・フォルダ名が入っていない（組み立てのたびに探して、あれば止まる。探し方が効くことは、入っている版で確かめた）

この試しで見つけて直したこと: インストーラーに言語を選ぶ画面（`displayLanguageSelector`）が付いていると、自動更新のとき「Installer Language」の画面が出て止まり、入れ替えに約 85 秒かかり、窓が残りました。画面を出さない設定（`false`）にしたら、止まらず約 3 秒になりました。

まだ確かめていないこと:

1. トレイの「つなぐ先を変える」「更新を確かめる」を右クリックのメニューから押す動き（同じ処理を呼ぶ部分は確かめたが、メニューの押下とダイアログの表示は未確認）
2. 本物の鍵で署名した版と、本物の https のサーバー（`xandurbolte-app.pages.dev`）からの更新（試しは手元の http のサーバーと使い捨ての鍵）
3. 持ち主以外の写したサーバーでの動き（写した人の画面の「パソコン版をダウンロード」から入れるところ）
4. Windows 10、Mac、Android（Android は 2026-12-15 から使っていません）

### 確かめた結果（2026-11-07・Android・Pixel 10 Pro・Android 16）

組み立ては約 3 分 40 秒（初回・Gradle の部品の取り込みを含む）。APK は 9.9MB（arm64 だけ）。署名は開発用の鍵（`apksigner verify --print-certs` で `CN=Android Debug`）。

USB で Pixel に `adb install -r` で入れて、次を確かめました。

- アプリの名前は「Xandurbolte」、パッケージ名は `com.hachimitsuki.xandurbolte`
- 開くと、アドレスバーの無い本番のログインの画面が出る（画面の撮影で確認）
- 本人がログインして使い、「問題なし」の返事（2026-11-07）。ログインのあとのゴールの画面が出て、上の時計や電池の帯が字に重ならないことを撮影で確認（横向きの 1 枚。縦向きは Claude は撮影していない）
- 同じ日に、パソコン版の `npm run build` も今までどおり通る（警告なし・インストーラー 2.01MB）

Android でまだ確かめていないこと:

1. 「新しいタブで開く」リンクと、本番の外のリンクの動き
2. 「戻る」操作の動き
3. ホーム画面とアプリの一覧のアイコンの見た目（本人の「問題なし」の返事はあるが、Claude は撮影していない）
