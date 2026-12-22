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
    auto: 'Yuirelay が自動で作った（パソコンとつなぐテストか、前の依頼への返事を元の依頼とまとめた文）',
    unknown: '記録がありません'
  };

  function warningText(kind, via) {
    var subject = kind === 'reply' ? 'この返事' : 'この依頼文';
    if (via === 'ai') {
      return subject + 'は AI が書きました。あなたが書いた文ではありません。最後まで読み、自分の意図と合っているときだけ署名してください。';
    }
    if (via === 'auto') {
      return subject + 'は Yuirelay が自動で作りました。あなたが書いた文ではありません。中身を確かめてから署名してください。';
    }
    return subject + 'を誰がどこで書いたか記録がありません。あなたが書いた文として扱わず、最後まで読んでから署名してください。';
  }

  // 見えない字は、そのまま出さず [U+202E] の形で見せる（Android 版の SigningProtocol.visible と同じ決まり）。
  // 向きを変える字（U+202E など）は「rm」を逆向きに見せるなど、目に見える文と実際の文を食い違わせられるため。
  // 変えるのは画面に出す形だけ。署名する中身はアプリ（Rust）が下書きから組み立てるので、ここでは変わらない。
  // strict（確かめコマンド）は書式の字（幅ゼロの字など）を全部見せる。名前・本文は絵文字のつなぎ（U+200D）などを残す。
  var bidi = /^[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]$/;
  var alwaysHidden = /^[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]$/u;
  var format = /^\p{Cf}$/u;
  var hiddenFound = false;

  function hidden(ch, strict) {
    return ch !== '\n' && ch !== '\t' && (alwaysHidden.test(ch) || bidi.test(ch) || (strict && format.test(ch)));
  }

  // 文を element に入れる。印は色の付いた枠（class="mark"）の部品にして、サーバーの文に元から書かれた
  // 「[U+202E]」という字と見分けられるようにする（サーバーの文は字としてしか入らないので、枠は作れない）。
  // empty: 文が空のときに出す文。
  function put(element, text, strict, empty) {
    element.textContent = '';
    var plain = '';
    var flush = function () {
      if (plain) element.appendChild(document.createTextNode(plain));
      plain = '';
    };
    Array.from(typeof text === 'string' ? text : '').forEach(function (ch) {
      if (!hidden(ch, strict)) {
        plain += ch;
        return;
      }
      flush();
      hiddenFound = true;
      var mark = document.createElement('span');
      mark.className = 'mark';
      mark.textContent = '[U+' + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0') + ']';
      element.appendChild(mark);
    });
    flush();
    if (!element.textContent && empty) element.textContent = empty;
  }

  // サーバー由来の文はすべて文字として表示し、HTML として解釈しない。
  function show(preview) {
    var draft = preview.draft;
    var reply = draft.kind === 'reply';
    var fromApp = draft.written_via === 'app';
    // 依頼文が空なら、受け取り役は決まった文で動く。「空」とだけ出さず、その文を見せる。
    var emptyText = '（空。次の決まった文で動きます）\n' + preview.default_text;
    hiddenFound = false;
    // 見出しの「誰が書いたか」。記録の無い物を AI と言い切らない。
    var whose = draft.written_via === 'unknown' ? '書いた人の記録が無い' : 'AI などが書いた';
    // 「どのパソコンでもよい」のときのパソコン名は、アプリが決まった名前のときだけ通す（protocol.rs の ANY_MACHINE_LABEL）。
    if (draft.target === 'any') {
      byId('device').textContent = 'どのパソコンでもよい（サーバーが乗っ取られると、信頼したパソコンそれぞれで 1 回ずつ動くことがあります）';
    } else {
      put(byId('device'), draft.machine_name);
    }
    // ゴール名・グループは、受け取り役が依頼文に入れる物をアプリが取り出した物（返事なら署名済みの元の依頼の物）。
    put(byId('goal'), preview.goal.title);
    if (preview.goal.team_name !== null) {
      byId('group-label').hidden = byId('group').hidden = false;
      put(byId('group'), preview.goal.team_name);
    }
    // 書いた人は今回署名する文を書いた人（返事なら返事を書いた人。元の依頼を出した人は別に出す）。
    put(byId('author'), draft.written_by);
    byId('via').textContent = vias[draft.written_via] || vias.unknown;
    if (!fromApp) {
      byId('author').className = byId('via').className = 'caution';
      byId('warning').textContent = warningText(draft.kind, draft.written_via);
      byId('warning').hidden = false;
    }
    if (reply) {
      byId('title').textContent = fromApp ? '返事に署名する前に' : whose + '返事に署名する前に';
      byId('origin-author-label').hidden = byId('origin-author').hidden = false;
      put(byId('origin-author'), preview.request_by, false, '（不明）');
      byId('author-label').textContent = '返事を書いた人';
      byId('via-label').textContent = '返事がどこから来たか';
      byId('prompt-label').textContent = '元の依頼文';
      // 元の依頼文は、アプリが署名済みの元の依頼（request_payload）から取り出した物（サーバーの一覧用の文は使わない）。
      put(byId('prompt'), preview.request_text, false, emptyText);
      put(byId('reply'), draft.text, false, '（空）');
      byId('answer').hidden = false;
    } else {
      if (!fromApp) byId('title').textContent = whose + '依頼に署名する前に';
      put(byId('prompt'), draft.text, false, emptyText);
    }
    // 確かめコマンド・モデル・effort は、受け取り役が実際に使う物をアプリが取り出した物。
    // 返事では署名済みの元の依頼の物（返事の署名に入らないので、サーバーの下書きの値は出さない）。
    var settings = preview.settings;
    if (settings.check_command) {
      put(byId('command'), settings.check_command, true);
      byId('check').hidden = false;
    }
    put(byId('model'), settings.model);
    put(byId('effort'), settings.effort, false, '指定なし');
    // 見えない字が 1 つでもあれば、どこにあるかを探せるよう上に知らせる。
    byId('hidden-chars').hidden = !hiddenFound;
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
