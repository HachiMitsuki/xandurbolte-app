# Yuirelay を新しくする

この手引きは、Yuirelay を自分の GitHub と Cloudflare に用意した人（ふつうは使う人本人）向けです。GitHub に作った写し（fork）を、公開用の元のリポジトリ [HachiMitsuki/xandurbolte-app](https://github.com/HachiMitsuki/xandurbolte-app) の配る版に合わせて新しくします。招待されて使っている人は、更新の帯が出たら Yuirelay を用意した人に知らせてください。

## 初めの準備

写しの作成・Cloudflare との連携・D1（データの保存先）の準備は [SETUP.md](SETUP.md) にまとめています。公開に使う設定は次のとおりです。

| 設定する欄 | 入れる値 |
| --- | --- |
| **Production branch**（公開に使う枝） | `release` |
| **Build command**（組み立てのコマンド） | `npm run build` |
| **Build output directory**（出力のフォルダ） | `dist` |

Cloudflare の環境変数（組み立てるときに渡す設定）の `UPDATE_REPO_URL` に、写しの住所 `https://github.com/あなたの名前/xandurbolte-app` を入れます。入れないと、帯の「更新する」はこの文書を開きます。あとから設定を変えた場合は、Cloudflare でもう一度組み立てて公開してください。

## 1 押しで更新する（任意）

サーバーに GitHub の鍵を設定すると、帯の「今すぐ更新する」1 押しで写しの `release` を元に合わせられます。押せるのは `ALLOWED_EMAILS` に入れた人だけです。一覧が空で、登録を開いていない（`SIGNUP_MODE` が `open` 以外の）場合に限り、ログインした人はだれでも押せます。設定しなくても、下の「更新のしかた」で更新できます。

1. GitHub の **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token** を開きます。
2. Repository access は **Only select repositories** を選び、対象を**自分の写し1つだけ**にします。Permissions の **Contents** を **Read and write** にします。期限は短めに選び、切れたら鍵を作り直してください。
3. Cloudflare Pages の対象プロジェクトの設定で **Variables and Secrets** を開き、公開用（Production）に種類 **Secret**・名前 **UPDATE_GITHUB_TOKEN** でその鍵を入れます。GitHub のファイルや画面用の `VITE_` 変数には入れないでください。
4. 同じ公開用の設定に `UPDATE_REPO_URL` も必要です。値は `https://github.com/あなたの名前/xandurbolte-app`（自分の写しの住所。`/tree/release` は付けない）。画面の組み立て時とサーバーの実行時に、同じ名前・値で読めるようにします。
5. Cloudflare Pages でもう一度組み立てて公開し、アプリを読み直します。新しい版の帯が出たら「今すぐ更新する」を押します。サーバーが GitHub の `merge-upstream` API で写しの `release` を元に合わせます。（まだ実機で確かめていません）
6. Cloudflare が変更を受け取り、自動で組み立てて公開します。（まだ実機で確かめていません） 帯は20秒ごとに最大10分、サーバーの版を確かめます。「新しい版になりました。」と出たら「読み直す」を押してください。写しがすでに最新でも、公開が済むまで同じように待ちます。

10分待っても変わらなければ、Cloudflare の組み立ての様子を確かめてください。ボタンはもう一度押せます。失敗時は帯の案内と「GitHub で確かめる」から確認できます。「あとで」で帯を閉じるかアプリを離れると版の確認を止めますが、開始済みの GitHub の更新や Cloudflare の組み立ては取り消しません。

**鍵が漏れると、写しを書き換えられ、変更がサーバーと（受付役を使っていれば）パソコンにまで届きます。** 対象は写し1つ・権限は必要なものだけ・期限つきにしてください。漏れたと思ったら、GitHub の Fine-grained tokens でその鍵を取り消し、新しい鍵を設定し直してください。
今の配布版には `.github/workflows/receiver-macos.yml` が入っています。写しの `.github/workflows` を変える更新では、GitHub の決まりで fine-grained の鍵に **Workflows の書き込み権限**も要るときがあります。必要のない版では足さなくてかまいません。1 押しが「GitHub の鍵が使えません」で止まったら、権限を足すよりも、GitHub で **Sync fork** を手で押すのがいちばん簡単です。（まだ実機で確かめていません）

## 更新のしかた

1. 画面に「新しい版があります」の帯が出たら、「更新する（GitHub を開く）」を押します。
2. 自分の写しの `release` の画面が開きます。枝の表示が `release` になっていることを確かめます。
3. 「Sync fork」→「Update branch」を押します。写しを元の `release` に合わせる操作です。（まだ実機で確かめていません）
4. Cloudflare が写しの変更を受け取り、自動で組み立てて公開します。（まだ実機で確かめていません） 数分待って、アプリの画面を読み直してください。
5. ログアウトのボタンの下にある「版」の番号が新しくなったことを確かめます。帯の「変わったこと」から、その版の変更と必要な手作業も読めます。

「あとで」を押すと、その版の帯は閉じます。さらに新しい版が出れば、また知らせます。最新の版の確認結果はこの端末に6時間保存するため、公開直後は知らせが届くまで時間がかかることがあります。確認できなかった場合も6時間保存し、画面にはエラーを出しません。
