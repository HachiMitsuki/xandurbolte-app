// この画面には鍵の指紋と識別子だけを渡す。
(function () {
  'use strict';
  if (window.top !== window.self) return;

  var invoke = function (command, args) {
    return window.__TAURI_INTERNALS__.invoke(command, args);
  };
  var byId = function (id) {
    return document.getElementById(id);
  };
  var status = byId('status');
  var create = byId('create');
  var offer = byId('offer');
  var leave = byId('leave');
  var keyId;

  function busy(message) {
    status.className = '';
    status.textContent = message;
    create.disabled = offer.disabled = leave.disabled = true;
  }

  function failed(reason) {
    status.className = 'message error';
    status.textContent = typeof reason === 'string' ? reason : '鍵を確かめられませんでした。';
    create.disabled = offer.disabled = leave.disabled = false;
  }

  function show(info) {
    keyId = info && info.key_id;
    byId('ready').hidden = offer.hidden = !info;
    byId('fingerprint').textContent = info ? info.fingerprint : '';
    create.hidden = !!info;
    create.disabled = offer.disabled = leave.disabled = false;
    status.textContent = info ? 'この端末には署名の鍵があります。' : 'まだ署名の鍵がありません。';
  }

  create.addEventListener('click', function () {
    busy('Windows Hello で本人確認をしてください。');
    invoke('signer_create').then(show).catch(failed);
  });
  offer.addEventListener('click', function () {
    busy('見本を届けています…');
    invoke('signer_offer', { keyIdShown: keyId }).catch(failed);
  });
  leave.addEventListener('click', function () {
    busy('戻っています…');
    invoke('sign_leave').catch(failed);
  });

  invoke('signer_status').then(show).catch(failed);
})();
