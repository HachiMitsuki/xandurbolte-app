# サンダーボルトをはじめて動かす手順

自分の GitHub に写しを作り、自分の Cloudflare でサンダーボルトを使うための手順です。ブラウザで使います。パソコン版はまだこの形では使えません（準備中）。

## 用意する物

- GitHub のアカウント
- Cloudflare のアカウント（無料のプランで動きます）

## 1 写しを作る

[公開用のリポジトリ](https://github.com/HachiMitsuki/xandurbolte-app)を開き、**Fork**（写しを作る）→ **Create fork**（写しを作成）を押します。既定の枝 `release` だけを写す設定のままで構いません。

## 2 データベースを作る

Cloudflare の [**D1 SQL database**（データの保存先）](https://dash.cloudflare.com/?to=/:account/workers/d1) のページを開きます。**Create Database**（データベースを作る）を押し、名前（例: `xandurbolte`）を入れて **Create**（作成）を押します。

## 3 公開の場所を作る

GitHub の写しと Cloudflare をつなぎます。（まだ実機で確かめていません）

Cloudflare で **Workers & Pages**（アプリやページ）→ **Create application**（アプリを作る）→ **Pages**（ページの公開）→ **Import an existing Git repository**（既存のリポジトリを取り込む）へ進みます。自分の写しを選び、**Begin setup**（設定を始める）を押します。

初めて GitHub とつなぐときは、Cloudflare の GitHub アプリに写しへの許可を出す画面が出ます。その写しだけを選べば構いません。

**Set up builds and deployments**（組み立てと公開の設定）で、次のように入れます。

| 設定する欄 | 入れる値 |
| --- | --- |
| **Project name**（プロジェクトの名前） | 好きな名前。`<名前>.pages.dev` という住所になります |
| **Production branch**（公開に使う枝） | `release` |
| **Framework preset**（組み立て方のひな形） | **None**（なし） |
| **Build command**（組み立てのコマンド） | `npm run build` |
| **Build output directory**（できあがりのフォルダ） | `dist` |

**Environment variables (advanced)**（環境変数・詳しい設定）に、名前 `ALLOWED_EMAILS`、値に自分のメールアドレスを入れます。これは最初に登録できる人のメールアドレスです。複数ならカンマで区切ります。招待リンクで入る人はここに入れる必要はありません。

**Save and Deploy**（保存して公開）を押します。公開が済んだら、続けて 4 でデータベースをつなぎます。

## 4 データベースをつなぐ

作った Pages のプロジェクトを開き、**Settings**（設定）→ **Bindings**（つなぎ先）→ **Add**（追加）→ **D1 database bindings**（D1 データベースとのつなぎ）へ進みます。

| 設定する欄 | 入れる値 |
| --- | --- |
| **Variable name**（変数の名前） | `DB`。大文字で、この名前でないと動きません |
| **D1 database**（データベース） | 2 で作った物（例: `xandurbolte`） |

任意で **Workers AI**（AI の処理）も追加できます。**Variable name**（変数の名前）は `AI` にします。議事録の文字起こしに使います。つながなくても、その機能以外は使えます。

つないだら **Deployments**（公開の履歴）で最新の公開の **Retry deployment**（もう一度公開）を押します。つなぎ先の設定は次の公開から効くためです。（まだ実機で確かめていません）

## 5 使い始める

`https://<名前>.pages.dev` を開き、`ALLOWED_EMAILS` に入れたメールアドレスで登録します。表（データの入れ物）は、最初の操作のときにアプリが自分で作ります。手で SQL（データベースへの命令）を流す必要はありません。

## 困ったとき

| 起きていること | 確かめる所 |
| --- | --- |
| 「データベースがつながっていません」と出る | 4 のつなぎ先と名前 `DB` を確かめ、**Retry deployment**（もう一度公開）を押します |
| 登録できない | Pages の **Settings**（設定）→ **Variables and Secrets**（環境変数と秘密の値）で `ALLOWED_EMAILS` を確かめます。変えたら **Retry deployment**（もう一度公開）を押します |
| 組み立てが失敗する | 3 の **Build command**（組み立てのコマンド）と **Build output directory**（できあがりのフォルダ）を確かめます |

## 新しくするとき

更新のしかたと、任意の「1 押しで更新する」設定は [UPDATING.md](UPDATING.md) を読んでください。

写した人の実際のアカウントで、最初から最後まで通して動かす試しはまだ行っていません。
