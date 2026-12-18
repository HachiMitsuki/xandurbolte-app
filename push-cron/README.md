# 5 分ごとの見回り

パソコンが眠っている間も、Cloudflare の小さな Worker が 5 分ごとにアプリのサーバーを呼びます。
このフォルダを置いただけでは動きません。公開する人が次の作業を行います。

1. [通知の準備](../docs/push-notifications.md)を済ませ、Pages の両方に同じ `PUSH_TICK_SECRET` を保存します。
2. Wrangler を使える環境で、公開先の Cloudflare アカウントを `wrangler whoami` で確かめます。
3. この `push-cron` フォルダで `wrangler secret put PUSH_TICK_SECRET` を実行します。初回に Worker の作成を聞かれたら名前が `xandurbolte-push-cron` であることを確かめます。入力欄に Pages と同じ合言葉を入れます。コマンドの引数やファイルには書きません。Google の鍵は不要です。
4. 同じフォルダで `wrangler deploy` を実行します。送り先は `wrangler.toml` の `PUSH_TICK_URL` です。両方の Pages が同じ D1 を使っている場合は 1 か所だけ呼びます。
5. Cloudflare の Workers で実行履歴を確認します。反映には数分かかることがあります。失敗が続くときは送り先、Pages の公開状況、合言葉の一致を確かめます。10 秒で呼び出しを打ち切り、応答本文は記録しません。
