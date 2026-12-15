// 最初に住所を入れる画面（アプリの中に入っているページ）。
// 住所の整え・サーバーかどうかの確かめ・保存は Rust の側で行う（src-tauri/src/server.rs）。
// この画面は命令を呼ぶだけ。サーバーのページからは、この命令は呼べない（capabilities は local のみ）。
(function () {
  'use strict';

  var invoke = function (command, args) {
    return window.__TAURI_INTERNALS__.invoke(command, args);
  };
  var byId = function (id) {
    return document.getElementById(id);
  };

  var form = byId('form');
  var input = byId('url');
  var submit = byId('submit');
  var cancel = byId('cancel');
  var message = byId('message');

  function show(text, kind) {
    message.textContent = text;
    message.className = 'message' + (kind ? ' ' + kind : '');
  }

  function setBusy(busy) {
    input.disabled = busy;
    submit.disabled = busy;
    cancel.disabled = busy;
  }

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    setBusy(true);
    show('サーバーに確かめています…', '');
    invoke('save_server_url', { url: input.value })
      .then(function () {
        show('つながりました。開いています…', 'ok');
      })
      .catch(function (error) {
        show(typeof error === 'string' ? error : 'うまくいきませんでした。もう一度お試しください。', 'error');
        setBusy(false);
        input.focus();
      });
  });

  cancel.addEventListener('click', function () {
    setBusy(true);
    invoke('return_to_server').catch(function () {
      show('元の画面に戻れませんでした。', 'error');
      setBusy(false);
    });
  });

  // 保存してある住所があれば「つなぐ先を変える」の画面にする。
  invoke('get_server_url')
    .then(function (current) {
      if (current) {
        byId('title').textContent = 'つなぐ先を変える';
        byId('lead').textContent = '新しい住所を入れてください。';
        byId('current-url').textContent = current;
        byId('current').hidden = false;
        byId('hint').hidden = true;
        cancel.hidden = false;
      }
    })
    .catch(function () {
      // 読めなくても、住所を入れる画面としてそのまま使える。
    })
    .then(function () {
      input.focus();
    });
})();
