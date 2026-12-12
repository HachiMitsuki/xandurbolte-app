# Xandurbolte の Windows と Android のアプリ

Xandurbolte を、タブやアドレスバーのない専用の窓で使うアプリです。Tauri v2（Web の画面をデスクトップの窓に表示する仕組み）で作っています。

Windows に加え、Android（Google Play には出さず、USB でつないだ自分のスマホに入れる）でも使えます。

中身は本番の https://xandurbolte.pages.dev/ をそのまま表示します。Web 側の画面が更新されれば、次にアプリを起動したときに反映されます。画面の更新だけなら入れ直す必要はありません。窓やトレイの機能を更新するときは、アプリの入れ直しが必要です。インターネット接続が必要で、オフライン用の画面はありません。

「×」は窓を隠すだけなので、Web 側の更新を確実に読み込むには、トレイの「終了」を選んでからアプリを起動し直します。

## 組み立てる（Windows）

組み立てる Windows PC には、次の道具が必要です。完成したアプリを使うだけの人には、Node.js・Rust・Build Tools は不要です。

- Node.js 24 LTS と npm（必要な部品をそろえる道具）。
- Rust の MSVC 版（Windows 向けの実行ファイルを作る道具）。
- Visual Studio Build Tools の「C++ によるデスクトップ開発」と Windows SDK（Windows 向けの組み立てに必要な部品）。
- Microsoft Edge WebView2 Runtime（アプリ内で Web ページを表示する部品。通常は Windows に入っています）。

PowerShell で、この `desktop` フォルダを開いて順に実行します。

```powershell
npm install
npm run icon
npm run build
```

`npm run icon` は `src-tauri/icons/source.svg` から各サイズの PNG・ICO などのアイコンを作ります。最初の組み立ての前に必ず実行してください。`npm run build` は Rust の部品も取得するため、初回は時間がかかります。

できあがるインストーラー（アプリを入れるためのファイル）は `desktop/src-tauri/target/release/bundle/nsis/` にある `Xandurbolte_<版の番号>_*_setup.exe` です。名前の「版の番号」は `src-tauri/tauri.conf.json` の `version` と同じです（例: `0.1.1`）。実行ファイル単体は `desktop/src-tauri/target/release/xandurbolte-desktop.exe` にあります。

開発中に動かす場合は、部品とアイコンを用意したあと `npm run dev` を使います。この場合も本番ページへ接続します。

## 入れる・消す（Windows）

インストーラーを開き、表示される案内に沿って進めます。自分の Windows ユーザーだけに入る設定なので、アプリの導入に管理者の許可は不要です。WebView2 がない PC では、表示用の部品の取得が必要になります。

消すときは、先にトレイの「終了」を選びます。その後 Windows の「設定」→「アプリ」→「インストールされているアプリ」（Windows 10 では「アプリと機能」）で「Xandurbolte」を選び、アンインストールします。本番サイト上のデータは消えません。

### Web 版のダウンロードのボタン（2026-11-09）

Web 版をブラウザの広い画面で開くと、左の欄の下に「パソコン版をダウンロード」のボタンがあります（スマホの幅とパソコン版の窓の中では出ません）。落とせるのはログインした人だけです（`/downloads/` 以下はログインを確かめてから渡す。`src/server/downloads.ts`・`functions/downloads/[[path]].ts`）。

- 配っているファイルは `public/downloads/Xandurbolte_x64-setup.exe`（Web 版を組み立てると `dist/downloads/` に写る）
- パソコン版を直したら: 上の手順でインストーラーを組み立て、できた `Xandurbolte_<版の番号>_x64-setup.exe`（版の番号は `src-tauri/tauri.conf.json` の `version` と同じです。例: `0.1.1`）をこの名前に変えて `public/downloads/` に上書きし、Web 版を組み立てて本番に公開する
- 署名の無いインストーラーなので、落とすときと開くときに Edge と Windows が警告を出すことがあります（「保持する」→「詳細情報」→「実行」で進める）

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
- 画面は本番の https://xandurbolte.pages.dev/ をそのまま全面に出します。本番の外のリンクは、スマホのいつものブラウザで開きます。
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
