# Android に依頼の知らせを届ける

```
パソコンが結果を返す ──→ D1 の知らせ箱（request_events）←── パソコンの応答が途絶える
                              │                            ↑
                    すぐ、または次の見回りで              5 分ごとの Worker
                              ↓                            │
                  送る予定の表（push_outbox）←──── Pages の見回り
                              ↓
                   Google の FCM HTTP v1
                              ↓
                本人の Android アプリが通知を表示
                              ↓
                  開くと知らせ箱に見た印（seen_at）
```

依頼を受け取るとき、パソコンが動いていると知らせたとき、アプリの通知の窓口を使ったときも見回ります。
見回りは全体で 55 秒以上あけます。結果が返ったときの送信はすぐ始めます。
表を作った時点の古い知らせや、端末を登録する前の知らせは送りません。
同じ依頼の通知はスマホで 1 つにまとまります。ゴール名と結果の要約が Google を通り、端末の設定によってはロック画面にも出ます。

## 公開する人の準備

1. Android アプリと同じ Firebase プロジェクトで Firebase Cloud Messaging API（HTTP v1）を有効にします。
2. Google Cloud で送信専用のサービスアカウントを作ります。対象プロジェクトで通知を送る権限（`cloudmessaging.messages.create`）だけを持つカスタムロールを割り当てます。Firebase の最初の管理者の鍵は使いません。
3. このアカウントの JSON 鍵を作り、下の Cloudflare の「変数とシークレット」に暗号化する秘密として登録します。合言葉には十分に長いランダムな文字列を用意します。値はソース、公開変数、チャット、ログに残しません。

| 本番の置き場 | FCM_SERVICE_ACCOUNT_JSON | PUSH_TICK_SECRET |
| --- | --- | --- |
| Pages の xandurbolte-app | JSON 全体 | 共通の合言葉 |
| Pages の xandurbolte | 同じ JSON 全体 | 同じ合言葉 |
| Worker の xandurbolte-push-cron | 入れない | 同じ合言葉 |

4. 両方の Pages に設定を反映し、同じ D1 に更新 0021（0021_push_notify.sql）が適用されたことを確かめます。続いて [見回り Worker の手順](../push-cron/README.md)で公開します。
5. 本人がアプリの設定の「通知」で許可と登録を確かめ、試しの通知を送ります。試しの通知は送り直しません。

[FCM は無料](https://firebase.google.com/pricing)です。Cloudflare は [Workers](https://developers.cloudflare.com/workers/platform/pricing/) と [D1](https://developers.cloudflare.com/d1/platform/pricing/) の無料枠に収まる間は無料です。5 分ごとの呼び出しは 1 日 288 回で、ほかにアプリの利用とデータベースの読み書きも数えます。

## 届かなかったとき

- FCM が受け付けると送信済みです。本人が見たかは別に記録します。使える端末に送り、1 台でも成功したら送信済みにします。
- [FCM のエラー](https://firebase.google.com/docs/cloud-messaging/error-codes)に合わせ、宛先が無効なら端末を止めます。ほかの 400 はその通知だけ失敗にします。401・403 は設定を確かめます。
- 鍵がないときや通信エラーでは、1、2、5、15、30、60、120、240、480、720 分後の順で、時刻を過ぎた次の見回りに送り直します。429 は Google の指定時間以上、指定がなければ 60 秒以上あけます。送信中に止まったら 120 秒後に取り直せます。最初の知らせは作成から 24 時間、リマインドはその回の予定を作ってから 24 時間で打ち切ります。
- 返事待ちのままなら 30 分、2 時間、8 時間後と、その後は知らせから 1 日ごとに知らせます。見た後は見た時刻から 1 日ごとです。知らせから 7 日までで、見回りを休んだ分は最新の 1 回だけです。返事か「済みにする」で止まります。

## Duet の見回り

`get_request_overview` の `push` で使える端末数、24 時間の失敗数、送り待ちの数が分かります。
失敗があれば `attention` を本人に伝え、アプリの設定の「通知」を確かめてもらいます。
`list_request_events` で個別の `push` を読みます。`seen_at` がある内容は短く触れます。
伝えたら `last_seq` を `mark_request_events_read` に渡します。Duet が伝えた印は `read_at` で、本人の見た印とは別です。
