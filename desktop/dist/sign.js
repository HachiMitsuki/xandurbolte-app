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
  var confirm = byId('confirm');
  var leave = byId('leave');
  var previewId;

  function busy(message) {
    status.className = '';
    status.textContent = message;
    confirm.disabled = leave.disabled = true;
  }

  function failed(reason) {
    status.className = 'message error';
    status.textContent = typeof reason === 'string' ? reason : 'うまくいきませんでした。もう一度お試しください。';
    confirm.disabled = leave.disabled = false;
  }

  // 今回署名する文がどの口から来たか（サーバーが記録した物。名前は自由に付けられるので、名前でなく口で見分ける）。
  var vias = {
    app: 'アプリの画面（本人がログインして書いた）',
    ai: 'AI の鍵（MCP）から。上の名前は鍵に付けた名前です',
    auto: 'サンダーボルトが決まった文で自動で作った（パソコンとつなぐテスト）',
    unknown: '記録がありません'
  };

  function warningText(kind, via) {
    var subject = kind === 'reply' ? 'この返事' : 'この依頼文';
    if (via === 'ai') {
      return subject + 'は AI が書きました。あなたが書いた文ではありません。最後まで読み、自分の意図と合っているときだけ署名してください。';
    }
    if (via === 'auto') {
      return subject + 'はサンダーボルトが自動で作りました。あなたが書いた文ではありません。中身を確かめてから署名してください。';
    }
    return subject + 'を誰がどこで書いたか記録がありません。あなたが書いた文として扱わず、最後まで読んでから署名してください。';
  }

  // サーバー由来の文はすべて文字として表示し、HTML として解釈しない。
  function show(preview) {
    var draft = preview.draft;
    var reply = draft.kind === 'reply';
    var fromApp = draft.written_via === 'app';
    // 見出しの「誰が書いたか」。記録の無い物を AI と言い切らない。
    var whose = draft.written_via === 'unknown' ? '書いた人の記録が無い' : 'AI などが書いた';
    byId('device').textContent = draft.target === 'any'
      ? 'どのパソコンでもよい（サーバーが乗っ取られると、信頼したパソコンそれぞれで 1 回ずつ動くことがあります）'
      : draft.machine_name;
    byId('goal').textContent = draft.goal_title;
    if (draft.team) {
      byId('group-label').hidden = byId('group').hidden = false;
      byId('group').textContent = draft.team.name;
    }
    // 書いた人は今回署名する文を書いた人（返事なら返事を書いた人。元の依頼を出した人は別に出す）。
    byId('author').textContent = draft.written_by;
    byId('via').textContent = vias[draft.written_via] || vias.unknown;
    if (!fromApp) {
      byId('author').className = byId('via').className = 'caution';
      byId('warning').textContent = warningText(draft.kind, draft.written_via);
      byId('warning').hidden = false;
    }
    if (reply) {
      byId('title').textContent = fromApp ? '返事に署名する前に' : whose + '返事に署名する前に';
      byId('origin-author-label').hidden = byId('origin-author').hidden = false;
      byId('origin-author').textContent = preview.request_by || '（不明）';
      byId('author-label').textContent = '返事を書いた人';
      byId('via-label').textContent = '返事がどこから来たか';
      byId('prompt-label').textContent = '元の依頼文';
      // 元の依頼文は、アプリが署名済みの元の依頼（request_payload）から取り出した物（サーバーの一覧用の文は使わない）。
      byId('prompt').textContent = preview.request_text || '（空）';
      byId('reply').textContent = draft.text || '（空）';
      byId('answer').hidden = false;
    } else {
      if (!fromApp) byId('title').textContent = whose + '依頼に署名する前に';
      byId('prompt').textContent = draft.text || '（空）';
    }
    // 確かめコマンド・モデル・effort は、受け取り役が実際に使う物をアプリが取り出した物。
    // 返事では署名済みの元の依頼の物（返事の署名に入らないので、サーバーの下書きの値は出さない）。
    var settings = preview.settings;
    if (settings.check_command) {
      byId('command').textContent = settings.check_command;
      byId('check').hidden = false;
    }
    byId('model').textContent = settings.model;
    byId('effort').textContent = settings.effort || '指定なし';
    previewId = preview.id;
    status.textContent = '';
    byId('details').hidden = confirm.hidden = false;
  }

  confirm.addEventListener('click', function () {
    busy('Windows Hello で本人確認をしてください。');
    invoke('sign_confirm', { id: previewId }).catch(failed);
  });
  leave.addEventListener('click', function () {
    busy('戻っています…');
    invoke('sign_leave').catch(failed);
  });

  invoke('sign_pending').then(show).catch(failed);
})();
