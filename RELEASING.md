# 配る版の決まり

Yuirelay（前の名前は Xandurbolte）を、ほかの人が自分の Cloudflare で動かす（GitHub の写し＝fork から自動で公開する）ときの決まりです。
相手の写しは、こちらの決まった枝だけを見て新しくなります。どの枝を配るか・版の番号をどう上げるかを決めておかないと、相手に「持ち主が使っている物と違う版」や「確かめていない版」が届きます。

## リポジトリは 2 つ

| リポジトリ | 役目 | 枝と履歴 |
| --- | --- | --- |
| 開発用 `HachiMitsuki/xandurbolte`（非公開） | 作る所。PR はすべてここに取り込む。持ち主の本番もここから出す | `main` で開発する |
| 公開用 `HachiMitsuki/xandurbolte-app`（公開） | 確かめた版を配る所。ほかの人はこれを写す（fork） | 既定の枝は `release`。版ごとに中身を写した 1 コミットを作り、出す係が進める（下の「出し方」） |

- 公開用では直接直しをコミットしない・ほかの人の PR を受けない。直しは開発用で行い、下の手順で確かめた版だけを写す。版を取り込む PR も、2026-12-24 からは使わない（出す係が進める）。開発用のコミット履歴は公開用に持ち込まない
- 公開用の `release` と `next` は前に進めるだけ。戻す・書き換え・force push・枝の削除はしない（相手の写しが合わせられなくなるため）。2026-12-21 から GitHub の保護（下の「枝の保護」）でも止まる
- 持ち主の本番を `main` 以外の枝（`deploy/…`）から出さない。出すと、`main` と本番が食い違い、配る版に入れ忘れが出る（2026-12-12 に `deploy/grok-ask` を `main` に取り込んでそろえた）
- 相手は既定の `release` だけを写せばよい。Cloudflare の公開に使う枝（Production branch）も `release` にする（[相手向けの手順](UPDATING.md)）

## 先行の枝 `next`（持ち主の本番が受け取る枝・2026-12-15）

持ち主の本番も、ほかの人と同じ「帯の 1 押し」で新しくなるように、GitHub から自動で出す Cloudflare Pages（Production branch は `next`）に乗り換えた。配る前に本番で確かめるため、枝は 2 本ある。

| 枝 | 誰が見るか | 進め方 |
| --- | --- | --- |
| `next` | 持ち主の本番（環境変数 `UPDATE_BRANCH=next`・`UPDATE_REPO_URL`＝組織の写し） | 確かめる前の版を、今の本番の上の 1 コミットにして、出す係が進める |
| `release` | ほかの人の写し（`UPDATE_BRANCH` を付けなければ `release`） | `next` で確かめたコミットを、出す係が merge commit で進める。タグ `vX.Y.Z` もこのとき出す係が付ける |

- `release` には `next` に無い中身を入れない。`next` の確かめたコミットを取り込むだけにする（本番が写しを合わせるときにぶつかるため）。取り込みで増える merge commit は `release` にしか無いが、中身（ファイル）は取り込んだ `next` のコミットと同じ
- 本番の帯と 1 押しは `next` の `package.json` の版と比べ、`next` に合わせる。環境変数 `UPDATE_BRANCH`（既定 `release`）は、組み立て時（帯・画面）とサーバー（1 押し）の両方で読む。不正な枝名は `release` に戻す。1 押しは、2026-12-24 から持ち主の本番では使えない（鍵を消し、写しの `next` も出す係しか進められないため）。ほかの人の写しでは今までどおり
- 出し方は下の「出し方」のとおり。まず `next` に出し、本番で確かめてから `release` で配る
- 本番を乗り換えたあとも、古い本番（直接アップロード型）は同じ D1 を使う間、表の更新は「足すだけ」の決まりを守る
- 2026-12-22 から、持ち主の本番の住所は `https://yuirelay.pages.dev/`（Cloudflare Pages の `yuirelay`）。前の `xandurbolte-app` と同じ組織の写しの `next` につながっているので、写しの `next` が進むと 2 つとも出る。一番古い `xandurbolte`（直接アップロード型）を残している間は、下の「前の出し方」の 2 でここにも出す

## 版の番号

- 正本は `package.json` の `version`（形は `大.中.小`、例 `1.2.0`）。画面に出す版も、更新の帯が比べる「最新の版」も、ここから読む
- どこを上げるか:
  - 小（`1.0.0` → `1.0.1`）: 直しだけ。相手は帯を押して写しを新しくするだけ
  - 中（`1.0.0` → `1.1.0`）: 機能を足す。表の更新が「足すだけ」で入るときもここ
  - 大（`1.0.0` → `2.0.0`）: 相手に手作業が要る変更（Cloudflare の設定を足す・パソコン版を入れ直すなど）。`CHANGELOG.md` に相手がすることを書く
- 変わったことは `CHANGELOG.md` の上に足す（相手が帯から読む）
- 出した版には `v1.2.0` の形のタグを付ける（`release` へ取り込んだあとの `release` の先頭のコミット）

## 出し方（出す係に頼む。2026-12-24 に切り替えた）

本番に出す鍵を AI のいるパソコンから離すため、出すのは別の公開リポジトリ `HachiMitsuki/yuirelay-gate`（出す係）がする。元は [release-gate/](release-gate/README.md)。
2026-12-24 に小さな版で試し、決めた 8 項目がすべて思ったとおりに動いたので、同じ日に前の出し方を閉じた。公開用と組織の写しの `next`・`release` は、出す係の鍵でしか進まない（下の「枝の保護」）。

**AI の仕事は、候補を置くところまで。**

1. 開発用の `main` で `package.json` の `version` と `CHANGELOG.md` を上げる PR を作り、取り込む（今までと同じ）
2. 何が出るかを手元で見る。何も送らない

   ```powershell
   git fetch origin
   node scripts/propose-release.mjs --dry-run
   ```
3. 候補を置く。公開しない物を外した 1 コミットを、今の本番の上に作り、公開用の `publish/` の枝に上げて、出す係に札を立てる

   ```powershell
   node scripts/propose-release.mjs
   ```
4. あとは出す係がする。検査に落ちたら、立てた札に理由が書かれる。通れば持ち主のスマホに知らせが行き、30 分後に出る。**出たかどうかは、出す係の札の「出ました」を見て報告する**（自分で出したと言わない）
5. 本番で確かめた版を、ほかの人に配るとき（`release`）: `node scripts/propose-release.mjs --distribute`。持ち主が「出して」と書くまで出ない。この道は、まだ本物で使っていない（2026-12-24 の時点）。最初の 1 回は、`release` とタグが進んだかを確かめる

- 持ち主が「出して」と書くまで出ない物は 3 つ: 受け取り役の実行ファイル・データベースの表を「足す」以外で変える更新・配る版
- 枝の名前は `publish/vX.Y.Z-<番号の先頭 7 字>`。同じ版を作り直しても（Mac 用を入れた 2 回目など）ぶつからない
- 候補は、今の本番の上の 1 コミットでないと断られる。ほかの版が先に出たら、作り直す
- 1 日の上限は 10 件。止められたら、持ち主が「再開」と書くまで受け付けない

## 前の出し方（2026-12-24 に閉じた。ふだんは使わない）

手順を残すのは、出す係が使えなくなったときに戻せるようにするため。

- 4・5 の PR の取り込みは、`--admin` でも通らない（下の「枝の保護」の `only-gate-updates` のため。本番を動かしうるので、断られるかを実際には試していない）
- 戻すとき: 持ち主が、公開用と組織の写しの Settings → Rules → Rulesets → `only-gate-updates` を **Disabled** にする。終わったら **Active** に戻す
- 2 の一番古い本番（`xandurbolte`）は、Cloudflare へ直接出す形なので、この決まりでは止まらない

1. 開発用の `main` で `package.json` の `version` と `CHANGELOG.md` を上げる PR を作り、取り込む
2. 開発用の `main` から持ち主の本番に出す（`wrangler pages deploy dist --project-name xandurbolte --branch main`）。表の更新は初回の API/MCP 要求で当たる（自動更新を止めている場合は先に手で当てる）。しばらく自分で使って確かめ、そのコミットの SHA を控える
3. 公開用を新しい作業フォルダに clone し、`next` の先頭で `.git` 以外を消して、確かめたコミットを `git archive` で展開する。「公開しない物」を除外し、個人情報の検索が 0 件になったら、1 コミットにして別の枝 `publish/vX.Y.Z` に上げる（`next`・`release` へは直接 push できない）

   初回は GitHub に空の公開リポジトリ `HachiMitsuki/xandurbolte-app` を作る（README・ライセンスなどの初期コミットは作らない）。以下は PowerShell の例。開発用の場所・SHA・作業フォルダ・版の番号を実際の物に合わせる。`v1.2.0` は例で、初回は `v1.0.0`。Git・tar・rg が必要。

   ```powershell
   $ErrorActionPreference = 'Stop'
   $PSNativeCommandUseErrorActionPreference = $false # 終了コードは各コマンドの直後に確認
   Get-Command git, tar, rg -ErrorAction Stop | Out-Null
   $devRepo = (Resolve-Path -LiteralPath 'D:\work\xandurbolte').Path
   $verifiedCommit = '<本番で確かめたコミットのSHA>'
   $publishWork = 'D:\work\publish-v1.2.0' # 毎回、新しい専用フォルダ
   if (Test-Path -LiteralPath $publishWork) { throw '作業フォルダが既にあります' }
   New-Item -ItemType Directory -Path $publishWork | Out-Null
   $publishWork = (Resolve-Path -LiteralPath $publishWork).Path
   $publicRepo = Join-Path $publishWork 'xandurbolte-app'
   $archive = Join-Path $publishWork 'release.tar'

   git clone https://github.com/HachiMitsuki/xandurbolte-app.git $publicRepo
   if ($LASTEXITCODE -ne 0) { throw 'clone に失敗しました' }
   git -C $publicRepo rev-parse --verify --quiet HEAD
   if ($LASTEXITCODE -ne 0) {
       # 初回の空リポジトリにも release を作る
       git -C $publicRepo symbolic-ref HEAD refs/heads/release
   } else {
       # 版のコミットは next の先頭の上に作る（next へ PR で取り込んだとき、中身が版のコミットと同じになるように）
       git -C $publicRepo switch next
   }
   if ($LASTEXITCODE -ne 0) { throw 'next を選べませんでした' }
   git -C $devRepo archive --format=tar --output=$archive $verifiedCommit
   if ($LASTEXITCODE -ne 0) { throw '確かめたコミットを展開できませんでした' }

   # 消す先が専用 clone の直下であることを確認し、.git を残す
   $publicRepo = (Resolve-Path -LiteralPath $publicRepo).Path
   if ($publicRepo -ne (Join-Path $publishWork 'xandurbolte-app') -or
       !(Test-Path -LiteralPath (Join-Path $publicRepo '.git') -PathType Container)) {
       throw '削除先が専用 clone ではありません'
   }
   $targets = @(Get-ChildItem -LiteralPath $publicRepo -Force | Where-Object Name -ne '.git')
   foreach ($item in $targets) {
       $target = (Resolve-Path -LiteralPath $item.FullName).Path
       if ([IO.Path]::GetDirectoryName($target) -ne $publicRepo -or
           ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
           throw '削除先を確認してください'
       }
   }
   foreach ($item in $targets) { Remove-Item -LiteralPath $item.FullName -Recurse -Force }
   tar -xf $archive -C $publicRepo
   if ($LASTEXITCODE -ne 0) { throw 'archive の展開に失敗しました' }

   Push-Location -LiteralPath $publicRepo
   try {
       Remove-Item -LiteralPath 'wrangler.toml' -Force -ErrorAction Stop
       # 持ち主の出す係だけの物（下の「公開しない物」）
       Remove-Item -LiteralPath 'release-gate' -Recurse -Force -ErrorAction SilentlyContinue
       Remove-Item -LiteralPath 'scripts/propose-release.mjs' -Force -ErrorAction SilentlyContinue
       # 0.1.1 以前のインストーラー（持ち主のサーバーの住所入り・更新なし）は、更新の知らせ latest.json と組でなければ入れない
       if (-not (Test-Path -LiteralPath 'public/downloads/latest.json')) {
           Remove-Item -LiteralPath 'public/downloads/Xandurbolte_x64-setup.exe' -Force -ErrorAction SilentlyContinue
       }
       # 下の「公開しない物」と同じ条件。ファイル名だけを表示する
       rg --hidden --no-ignore -l -i 'mitsu[k]ii|desktop-uhs5hu[v]|D:[\\/]clau[d]e|@gmail[.]com' . -g '!.git/**' -g '!**/dist/**' -g '!**/node_modules/**' -g '!**/.wrangler/**'
       if ($LASTEXITCODE -ne 1) { throw '個人情報が残っているか、検索に失敗しました' }
       git add --all
       if ($LASTEXITCODE -ne 0) { throw '追加に失敗しました' }
       git -c user.name=HachiMitsuki -c user.email=90622998+HachiMitsuki@users.noreply.github.com commit -m "v1.2.0"
       if ($LASTEXITCODE -ne 0) { throw 'commit に失敗しました' }
       # next・release へは直接 push できない（下の「枝の保護」）。別の枝に上げて、次の手順の PR で取り込む。タグは release へ取り込むときに付ける
       git push origin HEAD:refs/heads/publish/v1.2.0
       if ($LASTEXITCODE -ne 0) { throw 'push に失敗しました。書き換えずに確認します' }
       git rev-parse HEAD # 版のコミットの SHA。次の手順の確かめに使う
   } finally {
       Pop-Location
   }
   ```

   初回の push 後は、GitHub の公開用リポジトリの既定の枝が `release` になっていることを確かめてから、相手に写しを作ってもらう。

4. `next` へ PR で取り込む（持ち主の本番が受け取る）。承認 1 の決まりは、持ち主だけが PR の取り込みのときに抜けられる（`--admin`）。取り込み方は merge commit だけ

   ```powershell
   gh pr create -R HachiMitsuki/xandurbolte-app --base next --head publish/v1.2.0 --title 'v1.2.0' --body '開発用 main <確かめたコミットのSHA> から写した版'
   gh pr merge publish/v1.2.0 -R HachiMitsuki/xandurbolte-app --merge --admin
   # 取り込んだ next の中身が、版のコミットと同じか（何も出なければ同じ）
   git -C $publicRepo fetch origin next
   git -C $publicRepo diff --stat <版のコミットのSHA> origin/next
   ```

   - `--admin` で断られたときは、GitHub の PR の画面で「Merge without waiting for requirements to be met (bypass rules)」に印を付けて「Create a merge commit」を押す
   - `--admin` はこの手順のときだけ使う。PR の画面で中身（ファイルの数・`publish/` の枝の先が版のコミットか）を見てから押す
   - 持ち主の本番は、組織の写しの画面で「Sync fork」を押して受け取る（帯の 1 押しは、鍵を消したので使えない）。組織の写しの `next` は PR なしで合わせられる（下の「枝の保護」）
   - `publish/v1.2.0` の枝は残しても害は無い（保護の外）。片付けるときは `gh pr merge` に `--delete-branch` を付ける

5. 本番で確かめたら、`release` へ PR で取り込み、タグを付ける。`next` が確かめた版より先に進んでいても出せるよう、確かめた `next` のコミットに枝を作って取り込む

   ```powershell
   $verifiedNext = '<本番で確かめた next のコミットのSHA>'
   gh api -X POST repos/HachiMitsuki/xandurbolte-app/git/refs -f ref=refs/heads/publish/release-v1.2.0 -f sha=$verifiedNext
   gh pr create -R HachiMitsuki/xandurbolte-app --base release --head publish/release-v1.2.0 --title 'release v1.2.0' --body 'next の <SHA> を配る'
   gh pr merge publish/release-v1.2.0 -R HachiMitsuki/xandurbolte-app --merge --admin
   $releaseHead = gh api repos/HachiMitsuki/xandurbolte-app/branches/release --jq .commit.sha
   gh api -X POST repos/HachiMitsuki/xandurbolte-app/git/refs -f ref=refs/tags/v1.2.0 -f sha=$releaseHead
   # release の中身が、確かめた next のコミットと同じか（何も出なければ同じ）
   git -C $publicRepo fetch origin release
   git -C $publicRepo diff --stat $verifiedNext origin/release
   ```

   - `release` に取り込むのは `next` にあるコミットだけ。PR の差分に `next` に無い変更が出たら取り込まない

6. 相手の画面に「新しい版があります」の帯が出る（最新の版の確認結果は 6 時間保存するため、すぐには出ないことがある）

## 枝の保護（2026-12-21・2026-12-24 に出す係だけの決まりを足した）

GitHub の鍵 1 本で `next` を書き換えると、そのまま持ち主の本番に出る。`release` も、force push で履歴ごと書き換えたり枝を消したりできた（2026-12-21 の点検まで保護が無かった）。そのため、公開用の 2 つのリポジトリの `release`・`next` に GitHub のルールセット（Settings → Rules → Rulesets の `protect-release-next`）をかけた。

| リポジトリ | 対象の枝 | 決まり | 抜けられる人 |
| --- | --- | --- | --- |
| 公開用 `HachiMitsuki/xandurbolte-app` | `release`・`next` | 枝の削除の禁止・force push の禁止・PR が必須（承認 1・新しい push で前の承認を取り消す・最後の push は別の人が承認・取り込み方は merge commit だけ） | 出す係の鍵。管理者（＝持ち主だけ）も PR を取り込むときは抜けられるが、下の `only-gate-updates` で止まる。直接の push は持ち主もできない |
| 組織の写し `Xandurbolte/xandurbolte-app` | `release`・`next` | 枝の削除の禁止・force push の禁止だけ | だれもいない |

- **承認を 1 にして、持ち主だけ抜けられるようにした理由**: 1 人で運営しているので、持ち主は自分の PR を承認できない（GitHub の決まり）。承認 1 だけだと詰まるので、持ち主（管理者）だけが PR の取り込みのときに承認なしで通れるようにした。承認を 0 にしなかったのは、あとで AI 用のアカウントに書き込みの権限を渡したとき、その AI が自分の PR を自分で取り込めてしまうため
- **取り込み方を merge commit だけにした理由**: 版のコミットがそのまま残り（SHA が変わらない）、`release` に `next` のコミットがそのまま入るため。squash や rebase はコミットを作り直すので、`next` と `release` の履歴がずれる
- **組織の写しを PR 必須にしなかった理由**: 持ち主の本番の帯の 1 押し（サーバーが `merge-upstream` を呼ぶ）と「Sync fork」は、写しの `next` へ直接書く。PR 必須にするとこの 2 つが止まる。削除と force push の禁止は、合わせる動き（早送りか merge commit）を止めない。2026-12-24 に下の `only-gate-updates` を足したので、持ち主の写しではこの 2 つも止まる
- **AI 用の GitHub アカウントを作るときの前提**: AI には持ち主の鍵（gh のログインなど）を使わせず、AI 用のアカウントを使う。管理者はルールセットを変えられるので、持ち主の鍵を持った AI には保護が効かないため
  - 公開用には、足しても共同作業者（書き込み）まで。個人のリポジトリでは管理者は持ち主だけなので、AI は持ち主の承認なしに `release`・`next` へ入れられない。承認のあとに AI が push すると、承認が取り消される。force push と削除もできない
  - 組織 `Xandurbolte` には入れない。組織の写しの `next` は PR 必須ではないので、書ける人なら本番へ直接出せるため。入れる必要が出たら、先に写しにも「PR 必須・持ち主だけ抜けられる」を足す
- **困ったとき**: 画面の Rulesets で `protect-release-next` を開き、Enforcement status を Disabled にすれば止まる（消さない）。出す係を使わずに進めるときは、`only-gate-updates` も同じようにする。直したら Active に戻す
- **まだ守っていない物**: タグ `v*`（消す・付け直すことができる）。確かめ（テスト）が通ることを PR の条件にはしていない。公開用には PR で動く確かめが無いため（`receiver-macos` は `next`・`release`・タグへの push でだけ動く）。必須にすると、結果が来ないまま PR が止まる。条件にするなら、PR で動く確かめを開発用で作って次の版で公開用に入れ、1 回動いたのを見てから、その名前をルールセットの必須の確かめに足す

### 出す係だけが進められる決まり `only-gate-updates`（2026-12-24）

`protect-release-next` に重ねて、公開用と組織の写しの両方の `release`・`next` に、更新そのものを止める決まり（Restrict updates）をかけた。通れるのは書ける Deploy key だけで、いまは出す係の `yuirelay-gate` の 1 本しか無い。

- **なぜ**: AI のいるパソコンに持ち主のログインが残っていても、押し間違いや、だまされた AI が、そのまま本番に出せないようにするため。持ち主の push・PR の取り込み・「Sync fork」・帯の 1 押しも止まる。ほかの人の写しには関係ない
- **この 2 つのリポジトリに、書ける Deploy key を足さない**: 例外は鍵の名前ではなく種類に効くので、足した鍵も通れてしまう
- **まだ守れないこと**: 管理者は、この決まりを切れる。持ち主のログインを AI のいるパソコンから外すまで、守りは途中
- 入れ方・点検・戻し方: [release-gate/setup/README.md](release-gate/setup/README.md) の 5

## 公開しない物

| ファイル | 理由・除外を外す条件 |
| --- | --- |
| `public/downloads/Xandurbolte_x64-setup.exe`（`latest.json` が同じ所に無いとき） | `latest.json` が無い＝パソコン版 0.2.0 の出し方をまだしていない。この場合の installer は 0.1.1 以前で、持ち主のサーバーの住所が入っているため。`release-desktop.ps1` で 0.2.0 以降を作ったら、この除外は働かない |
| `docs/2026-12-17_タスクを速く回す仕組みの設計.md` | 持ち主の PC 名と作業場の場所が入った、持ち主の環境向けの設計メモのため（2026-12-17 の 1.9.0 から除外）。中身を一般の形に書き直したら除外を外す |
| `release-gate/`・`scripts/propose-release.mjs` | 持ち主の本番に出す係と、そこへ候補を置く道具のため（持ち主のリポジトリの名前が入っている。写した人には要らない）。中身は出す係のリポジトリで公開する |
| `wrangler.toml` | 持ち主の D1 の番号と設定が入っているため。Cloudflare はこのファイルを設定の正本にするので、写した人の画面の設定が効かなくなる。写した人は [SETUP.md](SETUP.md) のとおり画面でつなぐ。新しいつなぎ先などの設定を足す版は「大」の版にし、`CHANGELOG.md` に相手の手作業を書く |

除外するのは公開用へ展開したコピーだけ。開発用のファイルは残す。
公開する前に、展開した中身で今回置換した個人 PC 名 2 種（大文字・小文字の違いも含む）、個人用の作業パス（区切りが `\`・`/` の両方）、個人の Gmail アドレスを同じ条件で検索し、0 件を確かめる。上の `rg` はその検索で、検索式自身が一致しないよう一部を文字クラスで書いている。`.git`・`dist`・`node_modules`・`.wrangler` は検索から除く。`はちみつき`・`HachiMitsuki` は公開名なので残してよい。

## 表の更新（`migrations/`）の決まり

新しい版の各実行環境で最初の API/MCP 要求時に、未適用の SQL を名前順に当てる。1 本＝1 つの取引で、失敗した本は戻し、次の要求で再試行する。
wrangler と同じ `d1_migrations` にファイル名で記録するため、手で先に当てても食い違わない。止めるには環境変数 `AUTO_MIGRATE=off`。
`migrations/` に足したら `npm run migrations:bundle` を実行し、生成した `src/server/migrations-bundle.ts` も含める（build 時も生成する）。

- 出したあとのファイルは書き換えない。直すときは次の番号のファイルを足す
- 1 回の版では「足すだけ」にする（表・列・索引を足す）。表や列を「消す・名前を変える」ときは 2 回の版に分ける: 1 回目の版でコードがそれを使わなくなり、2 回目の版で消す（新しい版と古い版が少しの間まざって動くため）
- 番号は今ある最後の続き（`0013_…`）。`0005` は欠番のまま

## 今の状態（2026-12-12）

- 公開用 `HachiMitsuki/xandurbolte-app` を作り、最初の配る版 `1.0.0` を出した（2026-12-12。`release` の枝とタグ `v1.0.0`）
- `1.0.1` で公開用から `wrangler.toml` を外し、写した人が Cloudflare の画面で自分の D1 をつなげるようにする。[SETUP.md](SETUP.md) に初めの手順をまとめた。開発用の `wrangler.toml` は持ち主の本番とローカルの開発に使うため残す
- 画面に版を出して帯で知らせる仕組みと、表の更新をアプリが自分で当てる仕組みは `1.0.0` に入っている。帯の無い版を配ると、その人には次の版の知らせが届かないため、この 2 つは外さない
- パソコン版（0.2.0 から）は、サーバーの住所を中に持たず、最初に入れてもらう形になった。そのため、インストーラー・署名ファイル・更新の知らせ（`public/downloads/` の 3 ファイル）を公開用にも入れる。写した人の画面の「パソコン版をダウンロード」はそのまま使える。出し方は下の「パソコン版の出し方」

## 部品の著作権表示（配る物を変えたとき）

配る物に入っている部品（npm・Rust）は、著作権表示と使用条件の文を付けて配ることが条件の物がほとんど。`public/third-party-licenses.txt` に 1 つにまとめ、`/legal.html` からリンクしている。

- `package-lock.json`・`receiver-rs/Cargo.lock`・`desktop/src-tauri/Cargo.lock` の部品が変わったら（Yuirelay 自身の版だけなら要らない）、`node scripts/third-party-notices.mjs` で作り直してコミットする。忘れると `tests/third-party-notices.test.ts` が落ちる
- 作り直すには cargo と、取ってきた部品が要る（無ければ `cargo fetch --locked` を受け取り役とパソコン版のフォルダで 1 回）。通信はしない
- 条件の文を持たない部品が増えて、条件の名前からも文を決められないときは、部品の名前を出して止まる（黙って抜かさない）
- 作者のメールアドレスは省いている。上の「公開しない物」の検索がメールアドレスを通さないため
- まだ入っていない物: Rust の標準ライブラリ、WebView2 の部品（`WebView2Loader`）、インストーラーを作る NSIS、Android 版の部品

## パソコン版の出し方（持ち主・この PC で行う）

パソコン版（`desktop/`・Tauri）の版の番号の正本は `desktop/src-tauri/tauri.conf.json` の `version`（ウェブの `package.json` とは別）。パソコン版は、サーバー（`保存した住所 + /downloads/latest.json`）を見て、自分より新しい版があれば入れ替える。**番号を上げずに出すと、入れている人には更新が届かない。**

なぜこうしているか: パソコン版が、偽の更新を入れないよう、版に付けた署名（はちみつきさんだけが持つ鍵で付ける）を必ず確かめるため。署名の確かめは切れない（Tauri の決まり）。

### 署名の鍵（最初の 1 回）

1. `desktop` で `npm install`（Tauri の道具を入れる）
2. `pwsh -File desktop/scripts/new-updater-key.ps1`（パスワードは、道具が聞いてくるので自分で決める。鍵は `~/.xandurbolte-signing/updater.key` と `updater.key.pub`）
3. `updater.key` を PC の外にも 1 つ控え（USB メモリやパスワード管理ソフトの添付など）、パスワードは別の場所に控える。**鍵をなくすと、もう配った人に更新を届けられず、入れ直してもらうことになる。漏れると偽の更新を入れられる。** 鍵とパスワードは、チャット・ゴールの本文・記録・コミットに書かない

### 版を出すとき

1. `tauri.conf.json` の `version` を上げ、`CHANGELOG.md` に書く
2. 署名なしで組み立てて、できた物を確かめ、そのあとで署名だけを付ける（2026-12-28 から）
   1. `pwsh -File desktop/scripts/release-desktop.ps1 -BuildOnly`（鍵もパスワードも要らない。組み立て・私的な文字列の検索までを行い、`.cache/desktop-build/` に、インストーラーと、版と指紋の `build.json` を置く。検索で 1 件でも見つかれば何もコピーせず止まる）
   2. できたインストーラーを `docs/clean-pc-check.md` のとおり確かめる
   3. `pwsh -File desktop/scripts/release-desktop.ps1 -SignOnly -Notes "変わったこと（1 行）"`（パスワードを聞かれる。指紋が 1 と同じ物にだけ署名し、公開の鍵で確かめてから、`public/downloads/` の 3 ファイルを更新する）
   - なぜ分けるか: 署名の鍵とパスワードが要るのは最後の数秒だけになり、組み立ての間に動く部品のプログラムから鍵が見えない。確かめた物と配る物が同じになり、パスワードの打ち間違いもすぐ分かる
   - 1 回で済ませたいときは、`-BuildOnly`・`-SignOnly` を付けずに動かす（パスワードを先に確かめてから組み立てる。このときも、組み立ての間は鍵とパスワードを渡さない）
   - 更新を確かめる公開の鍵は `desktop/updater.key.pub`（秘密ではない。2026-12-28 に、配っているパソコン版 0.3.8 から取り出して置いた）。**この中身を変えない**。1 字でも違う鍵で組み立てると、その版からは自動更新ができなくなる。台本と `tests/verify-signature.test.ts` が、配る物の署名と合うかを毎回確かめる
   - 受け取り役（`receiver-rs`）も、台本が自動で一緒に組み立てて、パソコン版に同梱する（`desktop/src-tauri/binaries/` に写す・コミットしない）。「このパソコンで受け取る」ボタンが動かすため。同梱する受け取り役は、`--setup` が入った版であること
3. `public/downloads/` の 3 ファイル（`Xandurbolte_x64-setup.exe`・`.exe.sig`・`latest.json`）をコミットする（開発用の `main`）
4. 上の「出し方」のとおり、ウェブの版を出す。インストーラーは公開用にも入る（`latest.json` の住所は相対で、サーバーが自分の住所に書き換えて返す）
5. 入れている人は、次に起動したとき（約 20 秒後）か、6 時間ごとの確かめで、自動で新しくなる。すぐ入れたいときはトレイの「更新を確かめる」

**パソコン版 0.1.1 を入れている人は、更新の仕組みを持っていないので、0.2.0 を 1 回だけ手で入れ直す。** 最初の 1 回だけ、つなぐサーバーの住所を入れる。

## 受け取り役（`receiver-rs`）を配る

はじめての人の AI が、サーバーの `/downloads/` から受け取り役を落として `--setup` で 1 回動かす。落とす物は 3 つ（`public/downloads/` に置いて git に入れる。パソコン版と同じ形）。

- `xandurbolte-receiver-x64.exe` … Windows 用
- `xandurbolte-receiver-macos` … Mac 用（Apple Silicon と Intel の両方入り）
- `receiver.json` … 版と SHA-256（指紋）の表。指示文の指紋はここと合わせる

**3 つともログインなしで落とせる。** 中身はつなぎ先も鍵も入っていない殻で、指示文を受け取った AI がログインのクッキー無しで `curl` するため。

**Windows 用は C ランタイムを中に取り込んで組み立てる**（`-Ctarget-feature=+crt-static`）。まっさらな Windows には Visual C++ のランタイム（`VCRUNTIME140.dll`）が無く、0.2.0 までは「VCRUNTIME140.dll が見つからない」で動かなかった（2026-12-18 に Windows サンドボックスで確かめた）。`receiver-rs/.cargo/config.toml` に書いてあるが、台本は環境変数で組み立ての指定を渡すので（そのときは config.toml が読まれない）、`scripts/release-receiver.ps1` と `desktop/scripts/release-desktop.ps1` も自分で同じ指定を足し、できた物が `vcruntime140.dll`・`msvcp140.dll` を頼っていたら何もコピーせずに止まる。

### 出し方

1. Windows 用: `pwsh -File scripts/release-receiver.ps1`。組み立て（この PC の名前を中に入れない設定）・私的な文字列の検索・`public/downloads/` への配置・`receiver.json` の更新までを行う。`-DryRun` を付けると、組み立てと検査だけで何も写さない。
2. Mac 用: 公開用リポジトリの GitHub の組み立て（`.github/workflows/receiver-macos.yml`）が作る。なぜ: Mac 用は Mac の上でしか組み立てられず、公開用の GitHub の Mac の組み立て機なら（公開のリポジトリは）無料で使えるため。
3. 受け取り役を変えた版は、公開用の `next` に **2 回**出す。
   1. 1 回目はコードだけ。
   2. GitHub の組み立てが終わったら、`gh run download <run-id> -R HachiMitsuki/xandurbolte-app -n receiver-macos -D <フォルダ>` で受け取り、`pwsh -File scripts/release-receiver.ps1 -MacArtifactDir <フォルダ>` で置く（SHA-256 と、Mac の実行ファイルの印を確かめてから写す）。`public/downloads/` をコミットして 2 回目に出す。
   3. `release` で配るのは 2 回目のあと。ほかの人には、Mac 版が入った物だけが届く。
   - 1 回目・2 回目とも「出し方」のとおり、出す係に候補を置く（受け取り役の実行ファイルが変わる版は、持ち主が「出して」と書くまで出ない）。枝の名前は道具が分ける。Mac の組み立ては、`next` が進んだときに動く
   - **`next` に 1 回だけ出すやり方**（2026-12-22 の 1.22.0 から。こちらがおすすめ）: 版のコミットを準備の枝（`publish/vX.Y.Z-mac-build`）に上げ、`gh workflow run receiver-macos.yml -R HachiMitsuki/xandurbolte-app --ref publish/vX.Y.Z-mac-build` で先に Mac 用を組み立てる。できた物を上の 2 と同じ台本で置いてから、`next` へ 1 回で出す。なぜ: 準備の枝は本番につながっていないので、Mac 用が古いままの版が本番に出る時間が無くなる
   - 組み立てが「The job was not acquired by Runner」で失敗したら、GitHub の Mac の機械が空いていないだけ。`gh run rerun <run-id>` でかけ直す
4. `-MacArtifactDir` を付けないときは、今ある Mac 用と `receiver.json` の Mac の行をそのまま残す。
