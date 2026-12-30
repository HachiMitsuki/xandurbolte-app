(function () {
  'use strict';
  if (window.top !== window.self) return;

  function byId(id) { return document.getElementById(id); }
  function invoke(command, args) { return window.__TAURI_INTERNALS__.invoke(command, args); }
  function add(parent, tag, value, style) {
    var el = document.createElement(tag);
    el.textContent = value || '';
    if (style) el.className = style;
    parent.appendChild(el);
    return el;
  }

  var state = {};
  var steps = ['Claude Code の準備', 'ログイン', '署名の鍵', '受け取り役', '署名と照合の設定', '照合の受け口', '照合する側の準備'];
  var info = byId('info');
  var text = byId('text');
  var panel = byId('panel');
  var manage = byId('manage');
  var stage = 0;
  var generation = 0;
  var timer;
  var deadline;
  var skipped = false;
  var plain = false;

  function codex() { return state.runner === 'codex'; }
  function receiving() { return state.window === 'receiving'; }
  function hooked() { return state.hook === 'on'; }
  // 受け取り役は入ったが、鍵の登録がまだ（この間は、どの依頼も動かない）。
  function halfway() { return state.require_signature && !state.signers.length; }
  function button(parent, label, action, secondary) {
    var b = add(parent, 'button', label, secondary ? 'secondary' : '');
    b.type = 'button';
    b.addEventListener('click', action);
    return b;
  }

  function action(label, fn, secondary) {
    return button(byId('buttons'), label, fn, secondary);
  }

  function stop() {
    generation += 1;
    clearTimeout(timer);
    clearTimeout(deadline);
  }

  function drawSteps(current, attention) {
    var list = byId('steps');
    list.textContent = '';
    steps.forEach(function (title, i) {
      var number = i + 1;
      var item = add(list, 'li');
      var head = add(item, 'div', '', 'step-title');
      var label = number < current ? '済み' : 'これから';
      var style = number < current ? 'done' : '';
      if (number === current) {
        item.setAttribute('aria-current', 'step');
        style = attention ? 'attention' : 'here';
        label = attention ? '要対応' : '今ここ';
        item.appendChild(panel);
      } else if (codex() && number >= 6) {
        label = 'Codex では使えません';
      } else if (number === 6 && skipped && !receiving()) {
        label = 'あとで';
      } else if (plain && (number === 3 || number >= 5)) {
        label = '省略';
      } else if (state.installed && number === 4) {
        label = '済み';
        style = 'done';
      }
      if (codex() && number === 1) title = 'Codex の準備';
      if (codex() && number === 5) title = '署名の設定';
      add(head, 'strong', number + '　' + title);
      add(head, 'span', label, style);
    });
  }

  function show(current, message, attention) {
    stop();
    stage = current;
    manage.hidden = true;
    manage.open = false;
    byId('changes').textContent = '';
    byId('buttons').textContent = '';
    info.textContent = '';
    byId('below').appendChild(panel);
    byId('steps').hidden = !current;
    if (current) drawSteps(current, attention);
    text.className = attention ? 'attention' : '';
    text.textContent = message;
    text.focus();
  }

  function back() { action('Yuirelay に戻る', leave, true); }

  function failed(error, retry) {
    show(stage, typeof error === 'string' && error ? error : 'うまくいきませんでした。', true);
    action('もう一度ためす', retry);
    back();
  }

  // 別の段へ進んだ後に、前の確かめの結果で表示を戻さない。
  function call(command, args, next, retry, onError) {
    var turn = generation;
    invoke(command, args).then(function (result) {
      if (turn === generation) next(result);
    }).catch(function (error) {
      if (turn !== generation) return;
      if (onError) onError(error);
      else failed(error, retry);
    });
  }

  function leave() {
    show(0, '戻っています…');
    invoke('owner_cancel').then(function () {
      return invoke('connect_clear');
    }).then(function () {
      return invoke(state.server ? 'return_to_server' : 'sign_leave');
    }).catch(function (error) { failed(error, leave); });
  }

  function read(checkLogin, next, retry) {
    call('setup_status', { checkLogin: checkLogin }, function (result) {
      state = result;
      if (state.old_receiver) return old();
      if (state.guard === 'changed') return changed();
      next();
    }, retry, function (error) {
      failed(error, retry);
      // 入っている受け取り役が落ちつづけても、アプリの中の物で外せる。
      if (String(error).indexOf('入っている受け取り役が、途中で落ちました') >= 0) action('このパソコンを外す', remove, true);
    });
  }

  function load() {
    plain = skipped = false;
    show(0, '今の様子を確かめています…');
    read(false, home, load);
  }

  function home() {
    if (state.installed) {
      if (state.guard === 'unknown') {
        show(0, 'Windows Hello の準備を待っています。少し待ってから、もう一度確かめてください。それまで、新しい依頼は動きません。', true);
        action('もう一度確かめる', load);
        back();
      } else if (state.guard === 'open' && halfway()) {
        show(5, '受け取り役は入りました。署名の設定が終わるまで、依頼は動きません。', true);
        action('続きから始める', hello);
        action('このパソコンを外す', remove, true);
        back();
      } else if (state.guard === 'open') {
        show(0, '前からつながっています。今の設定はそのままです。');
        summary();
        action('署名と照合を入れる', hello);
        back();
        changes();
      } else {
        complete(false);
      }
    } else if (!state.pending) {
      show(0, 'Yuirelay の画面で『セットアップを始める』を押してください');
      back();
    } else {
      show(1, '受け取り役が、サインイン中に 1 分おきに依頼を見に行きます。');
      if (state.server) add(info, 'p', 'つなぎ先　' + state.server);
      action('セットアップを始める', start);
      back();
    }
  }

  function old() {
    show(0, '入っている受け取り役が前の版なので、この画面からは変えられません。新しくするには、このパソコンを外してから、もう一度セットアップします。', true);
    action('このパソコンを外す', remove);
    back();
  }

  function changed() {
    show(5, '本人の確認なしに設定が変わっているので、依頼を止めています。覚えが無ければ、このパソコンを外してください。', true);
    action('確かめて直す', protect);
    action('このパソコンを外す', remove, true);
    back();
  }

  function start() {
    show(1, '依頼を動かす準備を確かめています…');
    read(true, function () {
      if (state.installed || !state.pending) return home();
      if (!codex() && (!state.claude || state.vouch_supported === false)) return needClaude();
      if (!codex() && state.login === 'no') return loginScreen();
      hello();
    }, start);
  }

  function needClaude(message) {
    show(1, message || (state.claude ? 'Claude Code を新しくする必要があります。' : 'Claude Code が見つかりません。'), true);
    add(info, 'p', '公式の方法で Claude Code を入れます。数分かかります。');
    action('Claude Code を入れる', function () {
      show(1, 'Claude Code を入れています…');
      call('connect_install_claude', {}, function (result) {
        if (result.ok) start();
        else failed('Claude Code を入れられませんでした。', start);
      }, start);
    });
    action('もう一度確かめる', start, true);
    back();
  }

  function loginScreen(message) {
    show(2, message || '開いた窓の案内に沿って、Claude にログインしてください。');
    action('ログインを始める', function () {
      show(2, 'ログインを待っています。終わると自動で進みます。');
      call('connect_login', {}, pollLogin, loginScreen);
      action('もう一度確かめる', start, true);
      back();
    });
    action('もう一度確かめる', start, true);
    back();
  }

  function pollLogin() {
    timer = setTimeout(function () {
      read(true, function () {
        if (state.login !== 'no') hello();
        else pollLogin();
      }, start);
    }, 5000);
  }

  function hello() {
    show(3, 'Windows Hello を確かめています…');
    call('signer_status', {}, function (key) {
      if (key) return ready();
      show(3, 'このパソコンに署名の鍵を作ります。依頼に「本人が頼んだ」という印を付ける鍵で、このパソコンから外へは出ません。');
      action('Windows Hello で鍵を作る', function () {
        show(3, 'Windows Hello で本人確認をしてください。');
        call('signer_create', {}, ready, hello);
      });
      back();
    }, hello, unavailable);
  }

  function unavailable(error) {
    show(3, typeof error === 'string' ? error : 'Windows Hello を使えません。', true);
    action('Windows の設定を開く', function () {
      call('open_hello_settings', {}, function () {}, hello);
    });
    action('もう一度確かめる', hello, true);
    if (state.installed) {
      add(info, 'p', 'このパソコンで Windows Hello を使えないときは、別の端末で署名します。やり方は、使い方の「このパソコンで署名できないとき」にあります。');
    } else if (state.pending) {
      add(info, 'p', '署名と照合なしで入れると、今までと同じように確認なしで依頼が動きます。');
      action('署名と照合なしで入れる', function () { install(false); }, true);
    }
    back();
  }

  function ready() {
    if (state.installed) protect();
    else install(true);
  }

  function install(protectRequests) {
    function retry() { install(protectRequests); }
    function refresh() {
      read(false, function () {
        if (!state.installed) return failed('受け取り役を確認できませんでした。', refresh);
        if (protectRequests) protect();
        else complete(true);
      }, refresh);
    }
    plain = !protectRequests;
    show(4, '受け取り役を入れています…');
    call('connect_run', { protect: protectRequests }, function (out) {
      if (out.ok) {
        refresh();
      } else if (out.reason === 'no-claude' || out.reason === 'claude-too-old') {
        needClaude(out.message);
      } else if (out.reason === 'claude-not-logged-in') {
        loginScreen(out.message);
      } else if (out.reason === 'code-unusable' || out.reason === 'no-code') {
        show(4, out.message, true);
        back();
      } else {
        failed(out.message, retry);
      }
    }, retry);
  }

  // 名前は、ほかの端末やサーバーが決めた字。見えない字・向きを変える字・重ねる字・長すぎる名前で、見間違えさせない。
  function plainName(name) {
    var text = Array.from(name.normalize('NFC').replace(/[\p{C}\p{Zl}\p{Zp}\p{M}]/gu, '\ufffd'));
    return text.length > 64 ? text.slice(0, 64).join('') + '…' : text.join('');
  }

  function devices(list, trusted, here) {
    if (!trusted.length) add(list, 'li', '信頼する端末はありません。');
    trusted.forEach(function (device) {
      var row = add(list, 'li', !here ? '信頼する端末　' : device.fingerprint === here ? '信頼する端末（このパソコン）　' : '信頼する端末（ほかの端末）　');
      add(row, 'bdi', plainName(device.name));
      add(row, 'bdi', '　' + device.fingerprint);
    });
  }

  var effects = {
    protect: '信頼する端末と、依頼を動かす条件を確かめてください。知らない端末があれば、やめてください。',
    'vouch-on': '照合を入れます。照合 OK の依頼は署名なしで動きます。',
    'vouch-off': '照合をやめます。依頼を動かすには署名が必要になります。',
    unprotect: '署名必須と照合をやめて、前の状態に戻ります。確認なしで依頼が動きます。',
    uninstall: 'このパソコンを外します。受け取り役を消し、ここでの依頼の受け取りを止めます。'
  };

  function protect() { owner('protect'); }

  // 本人確認の要らない場合は、起動だけで削除が終わる。
  function remove() {
    show(0, effects.uninstall, true);
    action('このパソコンを外す', function () { owner('uninstall'); });
    action('やめる', load, true);
  }

  function owner(op) {
    var setup = op === 'protect';
    function retry() {
      if (op === 'uninstall') remove();
      else owner(op);
    }
    function result(out) {
      if (!out.ok) return failed(out.message, retry);
      if (op === 'uninstall') {
        show(0, 'このパソコンを外しました。');
        back();
      } else if (setup || op === 'vouch-on') {
        afterProtect();
      } else load();
    }
    show(setup ? 5 : 0, '変更する内容を確かめています…');
    call('owner_begin', { op: op }, function (review) {
      if (typeof review.ok === 'boolean') return result(review);
      show(stage, effects[review.op]);
      var list = add(info, 'ul');
      if (op !== 'uninstall') {
        devices(list, review.signers, review.fingerprint);
        add(list, 'li', review.require_signature ? '署名の無い依頼は動かしません。' : '署名を求めません。');
        if (review.vouch) {
          add(list, 'li', '照合できた依頼は、署名なしで動きます。');
          add(list, 'li', '照合を受けるために、Claude のリモート操作を許可します。');
        } else add(list, 'li', codex() ? '照合は Codex では使えません。' : '照合は使いません。');
        if (review.unsigned_box) add(list, 'li', '調べものだけの依頼（箱）は、署名なしでも動きます。');
        if (review.loose_check) add(list, 'li', '署名の無い確かめのコマンドも動きます。');
        if (review.team_goals) add(list, 'li', 'グループのゴールの依頼も受けます。');
        if (review.merge_config_changes) add(list, 'li', '自動で動く設定を変えた作業も、そのまま取り込みます。');
      }
      action(setup ? 'Windows Hello で確かめて入れる' : 'Windows Hello で確かめて変更する', function () {
        show(stage, 'Windows Hello で本人確認をしてください。');
        call('owner_confirm', { id: review.id }, result, retry);
      });
      action('やめる', function () {
        show(stage, '取り消しています…');
        call('owner_cancel', {}, load, load);
      }, true);
    }, retry);
  }

  function afterProtect() {
    read(false, function () {
      if (!state.installed || !state.require_signature || state.guard !== 'ok') {
        return failed('署名の設定を確認できませんでした。', load);
      }
      if (codex() || !state.vouch) complete(true);
      else if (receiving()) checker();
      else waitListener(false);
    }, afterProtect);
  }

  // asked＝許可の窓を開いたあと。答えるまでの「止まっている」は待つ。
  function waitListener(asked) {
    function again() { waitListener(asked); }
    show(6, asked ? '開いた窓で y と打って Enter を押し、つながったら窓を閉じてください。自動で進みます。'
      : '照合の受け口が動き出すのを待っています。1〜2 分かかります。');
    function poll() {
      timer = setTimeout(function () {
        read(false, function () {
          if (receiving()) checker();
          else if (state.window === 'down' && !asked) consent();
          else poll();
        }, again);
      }, 5000);
    }
    deadline = setTimeout(consent, asked ? 600000 : 180000);
    poll();
    action('あとにする', later, true);
  }

  function later() {
    skipped = true;
    checker();
  }

  function consent() {
    show(6, '照合の受け口が動いていません。Claude Code が、リモート操作の許可を待っていることがあります。', true);
    add(info, 'p', '「許可の窓を開く」を押すと、黒い窓が開きます。質問が出たら y と打って Enter を押してください。');
    action('許可の窓を開く', function () {
      call('vouch_consent_window', {}, function () { waitListener(true); }, consent);
    });
    action('もう一度ためす', function () { waitListener(false); }, true);
    action('あとにする', later, true);
  }

  function copy() {
    var turn = generation;
    call('checker_text', {}, function (value) {
      function select() {
        if (turn !== generation) return;
        text.textContent = '選んだ文をコピーして Claude Duet に渡してください。';
        var area = byId('manual') || add(info, 'textarea');
        area.id = 'manual';
        area.readOnly = true;
        area.setAttribute('aria-label', 'Claude Duet に渡す文');
        area.value = value;
        area.focus();
        area.select();
      }
      try {
        if (!navigator.clipboard || !navigator.clipboard.writeText) return select();
        navigator.clipboard.writeText(value).then(function () {
          if (turn === generation) text.textContent = 'コピーしました。Claude Duet に貼り付けてください。';
        }).catch(select);
      } catch (error) {
        select();
      }
    }, copy);
  }

  function hookInfo(on) {
    add(info, 'p', '変更するファイル');
    add(info, 'p', state.hook_file, 'current');
    add(info, 'p', on ? '足す内容' : '外す内容');
    add(info, 'pre', state.hook_entry, 'current');
  }

  function hook(on, initial) {
    var retry = initial ? checker : editHook;
    show(initial ? 7 : 0, 'Claude Code の設定を書き換えています…');
    call('origin_hook', { on: on }, function (out) {
      if (!out.ok) return failed(out.message, retry);
      if (initial) read(false, finish, load);
      else load();
    }, retry);
  }

  function editHook() {
    var on = !hooked();
    show(0, on ? '照合のため、Claude Code の設定にフックを足します。' : 'Claude Code の設定から照合のフックを外します。');
    hookInfo(on);
    action(on ? '足す' : '外す', function () {
      hook(on, false);
    });
    action('やめる', load, true);
  }

  function checker() {
    show(7, 'ここから先は、使う人だけで大丈夫です。Claude Code や Claude Duet との会話から依頼を出すと、会話の記録と照らし合わせて、署名なしで動かせます。');
    if (hooked()) {
      add(info, 'p', 'Claude Code の側の準備（フック）は、もう入っています。');
    } else if (state.hook === 'unreadable') {
      add(info, 'p', 'Claude Code の設定ファイルを読み取れないので、ここからは足せません。');
      add(info, 'p', state.hook_file, 'current');
    } else {
      add(info, 'p', 'Claude Code を使う人は「足す」を押します。依頼を出した直後に、照合の係を動かす設定（フック）です。');
      hookInfo(true);
      action('足す', function () { hook(true, true); });
    }
    action(hooked() ? '完了する' : '足さない', finish, !hooked());
    if (!hooked()) add(info, 'p', 'Claude Duet を使う人は、渡す文をコピーして、Claude Duet に貼ってください。');
    action('Claude Duet に渡す文をコピー', copy, true);
  }

  function summary() {
    var list = add(info, 'ul');
    add(list, 'li', '署名必須　' + (state.require_signature ? 'オン' : 'オフ'));
    add(list, 'li', '照合　' + (codex() ? 'Codex では使えません' : state.vouch ? 'オン' : 'オフ'));
    add(list, 'li', '照合の受け口　' + (codex() ? 'Codex では使えません' : receiving() ? '動いています' : state.running && state.window === 'starting' ? '動き出すのを待っています' : '止まっています'));
    if (!codex()) add(list, 'li', 'Claude Code のフック　' + (hooked() ? 'あり' : 'なし'));
    devices(list, state.signers);
  }

  function changes() {
    var row = byId('changes');
    function change(label, fn) { button(row, label, fn, true); }
    manage.hidden = false;
    if (!codex()) {
      if (state.guard === 'ok') {
        change(state.vouch ? '照合をやめる' : '照合を入れる', function () {
          owner(state.vouch ? 'vouch-off' : 'vouch-on');
        });
      }
      if (state.hook !== 'unreadable') change(hooked() ? 'フックを外す' : 'フックを足す', editHook);
    }
    if (state.guard === 'ok') {
      change('署名必須をやめる', function () { owner('unprotect'); });
    }
    change('このパソコンを外す', remove);
  }

  function finish() { complete(true); }

  function complete(justSetUp) {
    show(justSetUp ? 8 : 0, !justSetUp ? '今の様子' : skipped ? '受け口の準備はあとで続けられます。' : 'セットアップが終わりました。');
    summary();
    if (justSetUp && state.require_signature) {
      add(info, 'p', '確かめの依頼が署名待ちで届きます。Yuirelay の画面で署名すると、1〜2 分で終わります。');
      add(info, 'p', 'ほかのパソコンもつないでいる人は、Yuirelay の設定の「依頼の署名」で「依頼に署名を求める」をオンにしてください。');
    }
    action('Yuirelay に戻る', leave);
    if (state.vouch && !codex()) {
      if (!receiving()) action('受け口の準備を続ける', function () { waitListener(false); }, true);
      action('Claude Duet に渡す文をコピー', copy, true);
    }
    changes();
  }

  window.addEventListener('pagehide', function () {
    stop();
    invoke('owner_cancel').catch(function () {});
  });
  load();
})();
