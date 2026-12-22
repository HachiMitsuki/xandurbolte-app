// 「このパソコンで受け取る」の画面（アプリの中に入っているページ）。
// 鍵はこの画面には渡らない（Rust の側がメモリにだけ持つ）。ここは命令を呼んで結果を出すだけ。
// サーバーのページからは、この命令は呼べない（capabilities は local のみ）。
(function () {
  'use strict';

  var invoke = function (command, args) {
    return window.__TAURI_INTERNALS__.invoke(command, args);
  };
  var byId = function (id) {
    return document.getElementById(id);
  };
  var text = byId('text');
  var buttons = byId('buttons');

  // 画面の状態を描く。actions は [ラベル, 動き, 目立たせない] の並び。
  function render(message, actions) {
    text.textContent = message;
    buttons.textContent = '';
    (actions || []).forEach(function (action) {
      var button = document.createElement('button');
      button.type = 'button';
      button.textContent = action[0];
      if (action[2]) button.className = 'secondary';
      button.addEventListener('click', action[1]);
      buttons.appendChild(button);
    });
    var first = buttons.querySelector('button');
    if (first) first.focus();
  }

  // 「戻る」「やめる」は、鍵を消してからサーバーの画面へ戻る。
  function leave() {
    render('戻っています…', []);
    invoke('connect_clear')
      .catch(function () {})
      .then(function () {
        return invoke('return_to_server');
      })
      .catch(function () {
        render('元の画面に戻れませんでした。', [['もう一度', leave]]);
      });
  }

  function confirmScreen() {
    render(
      'このパソコンで、Yuirelay の依頼を受け取れるようにします。受け取り役（小さな常駐プログラム）を入れ、ログオンしている間 1 分おきに依頼を見に行きます。依頼は確認なしの Claude Code（無ければ Codex）で動きます。',
      [['はい・入れる', run], ['やめる', leave, true]]
    );
  }

  function loginScreen() {
    render(
      'Claude にログインします。［ログインを始める］を押すと黒い窓が開きます。案内に沿ってログインし、終わったら［続ける］を押してください。',
      [['ログインを始める', login], ['続ける', run], ['やめる', leave, true]]
    );
  }

  function login() {
    invoke('connect_login').catch(function () {
      render('ログインの窓を開けませんでした。Claude Code（claude.exe）が見つからないか、動かせませんでした。黒い窓（PowerShell など）を開いて claude auth login と打ち、ログインが終わったら［もう一度］を押してから［続ける］を押してください。', [['もう一度', loginScreen], ['やめる', leave, true]]);
    });
  }

  function run() {
    render('入れています…（1 分ほど）', []);
    invoke('connect_run')
      .then(function (result) {
        if (result.ok) {
          render('このパソコンで依頼を受け取れるようになりました。1〜2 分でテストの依頼が返り、ゴールが緑になります。', [['Yuirelay に戻る', leave]]);
        } else if (result.reason === 'no-claude') {
          render(
            'Claude Code も Codex も見つかりません。Claude Code を公式の入れ方（PowerShell の 1 行）を裏で動かして入れますか？　入れたあと、Claude へのログインを案内します。Codex を使うときは［やめる］を押し、Codex を入れて codex login をしてから、もう一度「このパソコンで受け取る」を押してください（パソコン版を開き直す必要はありません）。',
            [['はい・入れる', installClaude], ['やめる', leave, true]]
          );
        } else if (result.reason === 'claude-not-logged-in') {
          loginScreen();
        } else if (result.reason === 'code-unusable') {
          render('この鍵はもう使えません（期限切れか、使用済み）。Yuirelay に戻って、もう一度ボタンを押してください。', [['Yuirelay に戻る', leave]]);
        } else {
          render(typeof result.message === 'string' && result.message ? result.message : 'うまくいきませんでした。', [['Yuirelay に戻る', leave]]);
        }
      })
      .catch(function () {
        render('うまくいきませんでした。もう一度お試しください。', [['Yuirelay に戻る', leave]]);
      });
  }

  function installClaude() {
    render('Claude Code を入れています…（数分）', []);
    invoke('connect_install_claude')
      .then(function (result) {
        if (result && result.ok) {
          loginScreen();
        } else {
          render('Claude Code を入れられませんでした。', [['Yuirelay に戻る', leave]]);
        }
      })
      .catch(function () {
        render('Claude Code を入れられませんでした。', [['Yuirelay に戻る', leave]]);
      });
  }

  invoke('connect_status')
    .then(function (status) {
      if (status && status.pending) {
        confirmScreen();
      } else {
        render('Yuirelay の「PCとつなぐ」ゴールの画面から、ボタンを押してください。', [['Yuirelay に戻る', leave]]);
      }
    })
    .catch(function () {
      render('状態を読めませんでした。', [['Yuirelay に戻る', leave]]);
    });
})();
