# ChatGPT から Yuirelay を使う

ChatGPT の会話から、Yuirelay のゴールを読む・作る・直す・完了にすることができます。
鍵（`xbk_…`）を作る必要はありません。ChatGPT の画面で Yuirelay の住所を入れ、ブラウザでログインして「許可する」を押すだけです。

- ChatGPT から見えるのは、ログインした人が見られるゴールだけです（グループは自分の権限の範囲）
- ゴールを**消す**道具は渡していません
- はじめは、パソコンへの依頼（「Claude に頼む」）は**出せません**。出せるようにするかは、下の手順 4 の画面で選びます。ChatGPT は Web のページも読むので、ページに仕込まれた文で勝手に依頼を出されないようにするためです
- 読むだけの道具（ゴールを読む・探す など）はそのまま動きます。書く道具（作る・直す・完了にする・コメント など）は、ChatGPT が実行の前に確認を出します

## 用意するもの

- Yuirelay の住所（例 `https://yuirelay.pages.dev`）。この版（ChatGPT 対応）が出ていること。新しい表はアプリが最初に動いたときに自分で足します
- ChatGPT のアカウント。**ブラウザ（chatgpt.com）で設定します**
  - OpenAI のヘルプでは、自分で作った MCP サーバーをつなぐ機能は「ChatGPT Business・Enterprise・Edu」向けと書かれています（2026-12 時点・<https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt>）。Plus・Pro で出るかは、手順 1 の画面にボタンがあるかで確かめてください
  - Business のワークスペースでは、追加できるのは管理者と持ち主だけです（同じヘルプ）

## つなぐ手順

1. chatgpt.com を開き、左下の自分の名前 →「設定」→「Plugins」（画面によっては「アプリ」「アプリとコネクタ」）を開く
   - 「＋」または「作成」のボタンがあれば、それを押して「Add custom MCP server」（カスタム MCP サーバーを追加）を選ぶ
   - ボタンが無いとき: 同じ画面の「詳細設定」に「開発者モード」があれば入れてから、もう一度見る
2. 次のように入れる
   - 名前: `Yuirelay`
   - 説明: 空でよい（入れるなら「自分のゴールと今日の ToDo」）
   - Server URL（住所）: `https://yuirelay.pages.dev/mcp`（**最後の `/mcp` まで**入れる）
   - 認証（Authentication）: **OAuth**
   - そのほかの欄（Client ID など）は空のまま
3. 警告（自分で作ったサーバーを信頼するか）を読んで確かめ、「Create as a plugin」（作成）を押す
4. 新しい窓（またはタブ）で、Yuirelay の「ChatGPT が Yuirelay につなごうとしています」という画面が開く
   - 「許可したあと chatgpt.com に戻ります」と書いてあることを確かめる（違う住所なら押さない）
   - 見出しが「**確かめられていないアプリ**が Yuirelay につなごうとしています」なら、それは ChatGPT ではありません。「やめる」を押してください（ChatGPT は必ず「ChatGPT が…」と出ます）
   - 「パソコンへの依頼も出せるようにする」は、ChatGPT から自分のパソコンの AI を動かしたいときだけチェックを入れる（はじめは入っていない。あとで変えるときは、下の「つなぐのをやめる」をしてから、つなぎ直す）
   - Yuirelay にまだログインしていなければ、メールとパスワードを入れて「ログインして許可する」
   - ログイン済みなら「許可する」
5. ChatGPT の画面に戻り、つながった印が出る

## 試す（つながったか確かめる）

新しい会話で、入力欄の「＋」（またはツールのボタン）から「Yuirelay」を選んでから、次を順に頼みます。

1. 「Yuirelay で今日の ToDo を見せて」→ 今日の ToDo が出れば、読む道具が動いている（確認は出ない）
2. 「Yuirelay の『（どれか 1 つのゴール名）』を探して、理想と本文を教えて」
3. 「『ChatGPT の試し』というゴールを作って」→ **ChatGPT が実行前に確認を出す**ので「許可」→ Yuirelay の画面に「ChatGPT の試し」ができ、AI が書いた印に「ChatGPT」と出る
4. 「さっきのゴールを完了にして」→ 確認 → 完了になる
5. 試しのゴールは、Yuirelay の画面で自分で消す（ChatGPT からは消せない）

## つなぐのをやめる

- Yuirelay の「AI」の画面の「あなたの鍵」に「ChatGPT」が出ています。ここで「取り消す」を押すと、すぐにつながらなくなります（次に使うと、ChatGPT がもう一度ログインと許可を求めます）
- ChatGPT 側の設定から「Yuirelay」を外してもかまいません

## うまくいかないとき

| 起きたこと | 見るところ |
| --- | --- |
| 手順 2 のあと「サーバーに接続できない」 | 住所の最後に `/mcp` があるか。ブラウザで `https://（住所）/.well-known/oauth-authorization-server` を開き、文字（JSON）が出るか |
| 手順 4 の画面で「この AI アプリを確かめられませんでした」 | ChatGPT の登録情報を読めなかったか、ChatGPT が許可リストにない名乗り方をした。少し待ってもう一度つなぐ。続くときは、その時刻と、画面のアドレス欄の `client_id=` のあとの文字を控えて知らせる（作る人は下の `OAUTH_CIMD_ALLOWED` を見る） |
| 「確かめられていないアプリが Yuirelay につなごうとしています」 | ChatGPT ではないアプリが、名前を名乗ってつなごうとしている。自分で始めた覚えが無ければ「やめる」。ChatGPT からつないでいるのにこれが出たら、押さずに知らせる |
| 「メールアドレスまたはパスワードが正しくありません。」 | Yuirelay のログインと同じメールとパスワードか |
| 「この鍵は読み書きだけの鍵なので、パソコンへの依頼と返事は出せません。…」 | つなぐときに「パソコンへの依頼も出せるようにする」を選んでいない。出したいときは、鍵の一覧で「ChatGPT」を取り消し、もう一度つないでチェックを入れる |
| つながったのに何日かすると使えない | 鍵の一覧で「ChatGPT」を取り消していないか。鍵の一覧から「ChatGPT」が消えていたら、取り替え用の鍵が 2 回使われたので止めた（盗まれた疑い）。どちらも、もう一度つなげば直る |
| 「データベースがつながっていません」 | Yuirelay 側の設定（SETUP.md の 4） |

## しくみ（作る人向け）

- ChatGPT は OAuth 2.1（PKCE・S256）でつなぐ。Yuirelay は次の窓口を持つ
  - `/.well-known/oauth-protected-resource`（`/mcp` 付きも）・`/.well-known/oauth-authorization-server`
  - `/oauth/authorize`（ログインと許可の画面）・`/oauth/token`
  - `/oauth/register`（自動の登録・RFC 7591）は**既定で閉じている**（下の `OAUTH_REGISTRATION`）
- ChatGPT は登録の代わりに、自分の情報の住所 `https://chatgpt.com/oauth/client.json` を client_id として使う（Client ID Metadata Document＝CIMD。OpenAI の説明「When using CIMD, there is no client registration step.」）。だから自動の登録を閉じていてもつながる。Yuirelay はそれを読み、戻り先が `https://chatgpt.com/connector_platform_oauth_redirect` であることを確かめる
- Yuirelay が読みに行く CIMD の住所は、許可リスト（`OAUTH_CIMD_ALLOWED`・既定は ChatGPT の 1 つだけ）にある物だけ。それ以外の https の client_id は、読みに行かずに断る（だれかが渡した住所をサーバーが取りに行くことはない）
- ChatGPT の名前は、Yuirelay が持っている写しの「ChatGPT」を出す（読んだ情報に別の名前が書いてあっても使わない）
- 自動の登録で来たアプリは「確かめられていないアプリ」と出す。名乗った名前は見出しに出さず、警告の枠の中に「〇〇と名乗っていますが、確かめていません」と出し、鍵が送られる住所（戻り先）を大きく出す。許可した場合も、鍵の一覧と AI が書いた印は「〇〇（未確認）」になる
- 許可すると、api_keys 表に「ChatGPT」の行が 1 つでき、それにつながる使う鍵（`xbo_`・1 時間）と取り替え用の鍵（`xbr_`・60 日・使うたびに替わる）を渡す。鍵の一覧で取り消すと両方使えなくなる
- 使い終わった取り替え用の鍵がもう一度出されたら（盗まれた疑い）、その許可の鍵を全部止め、鍵の一覧からも消す（OAuth 2.1 の公開クライアントの決まり）。本物の ChatGPT が止められたときは、もう一度つなぎ直す
- 許可のあとに渡す 1 回きりの番号（認可コード）も同じ。同じアプリ・同じ戻り先・正しい合言葉（PKCE）で 2 回出されたら、1 回目で出した鍵を止める（RFC 6749 4.1.2）。番号だけを拾った人が出しても、合言葉が合わないので止めない
- 道具には `readOnlyHint` などの印（annotations）を付けた。印が無い道具は ChatGPT が書き込み扱いにして確認を出す
- 出典: <https://developers.openai.com/apps-sdk/build/auth> ・ <https://developers.openai.com/api/docs/guides/developer-mode> ・ <https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization>

### 設定（作る人向け・Cloudflare の環境変数）

ChatGPT からつなぐだけなら、どれも入れなくてよい（既定のままで動く）。

| 名前 | 意味 | 既定 |
| --- | --- | --- |
| `OAUTH_REGISTRATION` | `open` にすると、自動の登録（`/oauth/register`）を開く。ChatGPT 以外の、CIMD を使えない AI アプリをつなぐときだけ使う。閉じても、前に登録したアプリは使えるまま（止めるときは鍵の一覧で取り消す） | 未設定（閉じている） |
| `OAUTH_REGISTRATION_IP_HOURLY_LIMIT` | 登録を開いたとき、同じ回線から 1 時間に受け付ける登録の数。IPv6 は /64 ごとにまとめて数える。超えると 429。0 は上限なし | 10 |
| `OAUTH_CIMD_ALLOWED` | CIMD として受ける client_id の住所（カンマか空白で区切る）。入れたときは、ここに書いた物だけになる（ChatGPT も残すなら一緒に書く） | `https://chatgpt.com/oauth/client.json` |

- 登録を開いたときの片付け: 登録のたびに、24 時間より前に登録されて一度も鍵を受け取っていない登録を消す（本人が許可して鍵を受け取ったアプリは消さない）
- 回線は、だれでも登録の上限（README の `SIGNUP_IP_HOURLY_LIMIT`）と同じく、日付を混ぜた印（SHA-256）だけを残し、生の IP は持たない
