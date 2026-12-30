/**
 * Windows サンドボックスの中で「セットアップを始める」を初めから終わりまで押す（../auto-setup-check.ps1 が動かす）。
 * 本物: サーバーの処理・画面・パソコン版の窓・受け取り役・予定タスク。偽物: claude.exe と Windows Hello の鍵。
 * 結果は C:\xb-out\result.json（1 項目 1 行）と、段ごとの写真。
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { cpSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Page, until } from './page';
import { startServer, userId } from './server';

const [input, out, work] = ['C:\\xb-in', 'C:\\xb-out', 'C:\\xb-work'];
const home = process.env.USERPROFILE!;
const receiverDir = join(process.env.LOCALAPPDATA!, 'xandurbolte-receiver');
const exe = join(receiverDir, 'xandurbolte-receiver.exe');
const bin = join(home, '.local', 'bin');
const key = join(work, 'hello.der');
const task = 'Xandurbolte Receiver';

const rows: { name: string; ok: boolean; detail: string }[] = [];
const save = () => writeFileSync(join(out, 'progress.json'), JSON.stringify(rows, null, 1));
function check(name: string, ok: boolean, detail = '') { rows.push({ name, ok, detail }); save(); if (!ok) throw new Error(`${name}: ${detail}`); }

const text = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
const json = (path: string) => JSON.parse(text(path) || 'null') as Record<string, any> | null;
const config = () => json(join(receiverDir, 'config.json'));
const signers = () => (json(join(receiverDir, 'signers.json'))?.signers ?? []) as Record<string, string>[];
const count = (name: string, word: string) => text(join(bin, name)).split('\n').filter((line) => line.startsWith(word)).length;
/** 受け取り役を 1 回動かして、出た文を返す。サーバーもこのプログラムの中で動くので、待つ間も止めない（止めると返事を待ち合って時間切れになる）。 */
function receiver(args: string[], env: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve) => {
    const child = execFile(exe, args, { encoding: 'utf8', env: { ...process.env, ...env }, timeout: 60_000 }, (cause, stdout) => resolve(stdout || String(cause ?? '')));
    child.stdin?.end();
  });
}
const status = async () => JSON.parse(await receiver(['--setup-status'])) as Record<string, any>;
function taskExists(): boolean { try { execFileSync('schtasks.exe', ['/query', '/tn', task], { stdio: 'pipe' }); return true; } catch { return false; } }

/** 窓につながらないときのために、Windows の画面をまるごと撮る。 */
function screen(file: string) {
  const script = `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b = [Windows.Forms.Screen]::PrimaryScreen.Bounds; $i = New-Object Drawing.Bitmap($b.Width, $b.Height); [Drawing.Graphics]::FromImage($i).CopyFromScreen($b.Location, [Drawing.Point]::Empty, $b.Size); $i.Save('${file}')`;
  execFileSync('powershell.exe', ['-NoProfile', '-Command', script], { stdio: 'pipe', timeout: 30_000 });
}

async function main() {
  mkdirSync(work, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  writeFileSync(key, pair.privateKey.export({ type: 'pkcs8', format: 'der' }));
  // 予定タスクで動く受け取り役にも渡るように、利用者の環境変数にも入れる。
  process.env.XB_TEST_HELLO_KEY = key;
  execFileSync('setx.exe', ['XB_TEST_HELLO_KEY', key], { stdio: 'pipe' });
  // 見回りの間隔（試し用の組み立てだけが読む）。空なら、配る物と同じ 1 分おき。
  const pace = text(join(input, 'pace.txt')).trim();
  if (pace) { process.env.XB_TEST_PACE_SECONDS = pace; execFileSync('setx.exe', ['XB_TEST_PACE_SECONDS', pace], { stdio: 'pipe' }); }
  const fake = join(work, 'claude.exe');
  execFileSync(join(process.env.WINDIR!, 'Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'), ['/nologo', '/codepage:65001', `/out:${fake}`, join(input, 'fake-claude.cs')], { stdio: 'pipe' });
  // 前からある Claude Code の設定（利用者が自分で書いた物）が、入れて外したあとも残ることを見る。
  mkdirSync(join(home, '.claude'), { recursive: true });
  const ownHook = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo mine' }] };
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus', hooks: { PostToolUse: [ownHook] } }));

  const server = await startServer(join(input, 'dist'), 8799);
  const { stores, origin } = server;
  cpSync(join(input, 'app'), join(work, 'app'), { recursive: true });
  // サンドボックスは管理者の権限でログインする。その権限で動く WebView2 は、環境変数と利用者の登録簿の指定を読まない
  // （2026-12-27 に確かめた）。管理者だけが書ける登録簿に、窓を操作する口を書く。
  execFileSync('reg.exe', ['add', 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments', '/v', 'Xandurbolte.exe', '/t', 'REG_SZ', '/d', '--remote-debugging-port=9333', '/f'], { stdio: 'pipe' });
  const launch = () => spawn(join(work, 'app', 'Xandurbolte.exe'), { stdio: 'ignore' });
  // 止まったときに、窓がどのページのままだったかと、Windows の画面を残す。
  const evidence = async () => {
    writeFileSync(join(out, 'targets.json'), await fetch('http://127.0.0.1:9333/json/list').then((r) => r.text()).catch(String));
    screen(join(out, 'screen.png'));
  };
  const open = () => Page.open(9333).catch(async (cause) => { await evidence().catch(() => {}); throw cause; });
  let app = launch();
  let page = await open();
  let shot = 0;
  const photo = (name: string) => page.photo(join(out, `${String(++shot).padStart(2, '0')}-${name}.png`));
  const local = (path: string) => page.run(`location.href = ${JSON.stringify(`http://tauri.localhost/${path}`)}`);

  try {
    // 1. つなぐ先を入れ、ログインして「PCとつなぐ」を開く
    await until(30, '住所の欄', () => page.run<boolean>('!!document.getElementById("url") && !document.getElementById("url").disabled').catch(() => false));
    await page.run(`document.getElementById('url').value = ${JSON.stringify(origin)}; document.getElementById('form').requestSubmit()`);
    await until(30, 'Yuirelay の画面', async () => (await page.run<string>('location.origin').catch(() => '')) === origin);
    await page.run(`localStorage.setItem('xandurbolte.setup.v1:${userId}', 'later'); location.href = '/__check/login'`);
    const goal = await until(30, '「PCとつなぐ」のゴール', async () => (await stores.users.findById(userId))?.connect_goal_id);
    const openGoal = () => page.run(`location.hash = '/goals/${goal}'`);
    await openGoal();
    await page.sees('セットアップを始める（パソコン版）');
    await photo('yuirelay');
    check('Yuirelay の画面にボタンが出る', true);

    // 2. 押しただけでは何も始まらない
    await page.press('セットアップを始める（パソコン版）');
    await page.sees('1 分おきに依頼を見に行きます', 40);
    await photo('hajime');
    check('ボタンだけでは何も入らない', !existsSync(receiverDir) && !taskExists());

    // 3. Claude Code が無い → 入れたあと「もう一度確かめる」。未ログイン → ログイン
    await page.press('セットアップを始める');
    await page.sees('Claude Code が見つかりません', 40);
    await photo('claude-nashi');
    copyFileSync(fake, join(bin, 'claude.exe'));
    await page.press('もう一度確かめる');
    await page.sees('Claude にログインしてください', 60);
    await photo('login');
    check('Claude Code とログインを順に案内する', true);
    await page.press('ログインを始める');

    // 4. 署名の鍵。取り消すと止まり、もう一度で作れる
    await page.sees('このパソコンに署名の鍵を作ります', 60);
    check('ログインが済むと自動で進む', existsSync(join(bin, 'logged-in')));
    await photo('kagi');
    writeFileSync(`${key}.cancel`, '');
    await page.press('Windows Hello で鍵を作る');
    await page.sees('もう一度ためす');
    check('本人確認を取り消すと鍵は作られない', !existsSync(`${key}.created`) && !existsSync(receiverDir));
    rmSync(`${key}.cancel`);
    await page.press('もう一度ためす');
    await page.press('Windows Hello で鍵を作る');

    // 5. 受け取り役が入り、守りの中身が出る。ここで閉じても、署名なしでは動かない
    await page.sees('信頼する端末と、依頼を動かす条件', 90);
    await photo('mamori');
    const first = config();
    check('入れた時から署名必須', first?.require_signature === true && first?.vouch !== true && signers().length === 0, JSON.stringify((await status())));
    check('サーバーも署名を求める設定になる', await stores.signing.required(userId));
    // アプリごと終わらせて、開き直す（パソコンの再起動と同じく、アプリの覚えていたことは消える）。
    page.close();
    app.kill();
    await until(20, '前の窓が消える', () => fetch('http://127.0.0.1:9333/json/version').then(() => false, () => true));
    app = launch();
    page = await open();
    // 開き直すと「PCとつなぐ」に戻り、続きの始め方が出る。続きはトレイの「セットアップ」（connect.html を開くだけ）から。
    await until(30, '開き直すと「PCとつなぐ」が開く', async () => (await page.path()) === `/#/goals/${goal}`);
    await page.sees('セットアップを途中で閉じたときは', 120);
    await photo('hirakinaoshi');
    await local('connect.html');
    await page.sees('署名の設定が終わるまで、依頼は動きません', 30);
    check('アプリを終わらせても、続きから始まる', config()?.require_signature === true && signers().length === 0);
    await photo('tochu');
    await page.press('続きから始める');
    await page.sees('信頼する端末と、依頼を動かす条件', 30);
    writeFileSync(`${key}.cancel`, '');
    await page.press('Windows Hello で確かめて入れる');
    await page.sees('もう一度ためす');
    check('守りの本人確認を取り消すと何も変わらない', JSON.stringify(config()) === JSON.stringify(first) && signers().length === 0 && !text(join(home, '.claude.json')).includes('remoteDialogSeen'));
    rmSync(`${key}.cancel`);
    await page.press('もう一度ためす');
    await page.press('Windows Hello で確かめて入れる');

    // 6. 照合の受け口（受け取り役が 1 分おきに見て、見えない窓で開く）
    await page.sees('照合の受け口が動き出すのを待っています', 30);
    await photo('ukeguchi');
    check('鍵の登録・照合・本人の印が入る', config()?.vouch === true && signers().length === 1 && (await status()).guard === 'ok' && (await status()).key_registered === true, JSON.stringify((await status())));
    await page.sees('ここから先は、使う人だけ', 170);
    check('照合の受け口が動く', count('window.log', 'open ') >= 1 && (await status()).window === 'receiving', text(join(bin, 'window.log')).trim());

    // 7. 照合する側（フック）
    await photo('shogo');
    await page.press('足す');
    await page.sees('セットアップが終わりました', 30);
    await photo('owari');
    const hooks = json(join(home, '.claude', 'settings.json'));
    check('フックだけを足し、前からの設定は残る', hooks?.model === 'opus' && JSON.stringify(hooks.hooks.PostToolUse[0]) === JSON.stringify(ownHook) && hooks.hooks.PostToolUse.length === 2 && (await status()).hook === 'on');

    // 8. 戻って、確かめの依頼に署名すると動く
    await page.press('Yuirelay に戻る');
    // トレイから続きをしたので、戻ると「今日のToDo」。いちばん上に署名待ちが出る。
    await page.sees('署名待ち', 90);
    await openGoal();
    await page.sees('確かめの依頼は署名待ちです', 90);
    await photo('shomei-machi');
    check('署名するまで AI は動かない', count('runs.log', 'run') === 0);
    await page.press('署名する');
    await page.sees('宛先と内容を最後まで確かめて', 40);
    await photo('shomei');
    await page.press('署名する');
    await until(30, '署名のあとに「PCとつなぐ」へ戻る', async () => (await page.path()) === `/#/goals/${goal}`);
    // 「つながりました」はコメントにも出るので、緑になった欄だけに出る文で待つ。
    await page.sees('完了。ゴールの画面から Claude に頼めます。', 180);
    await photo('midori');
    check('署名した依頼だけが動き、緑になる', count('runs.log', 'run') === 1, `run=${count('runs.log', 'run')}`);

    // 9. 設定のファイルを書き換えられても、依頼は動かない
    const kept = ['config.json', 'signers.json', 'owner.json'].map((file) => [join(receiverDir, file), text(join(receiverDir, file))] as const);
    const restore = () => kept.forEach(([path, data]) => writeFileSync(path, data));
    const ask = async () => {
      // サーバーが乗っ取られて、署名の無い依頼を渡してきた形。
      await stores.signing.setRequired(userId, false);
      const send = (path: string, body: object) => page.run<any>(`fetch(${JSON.stringify(path)}, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: ${JSON.stringify(JSON.stringify(body))} }).then((r) => r.json())`);
      const { goal: made } = await send('/api/goals', { title: 'ためし' });
      const { request } = await send(`/api/goals/${made.id}/claude-requests`, { machine_id: 'any', text: 'ためし', model: 'sonnet' });
      return until(150, '依頼の結果', async () => {
        const row = await stores.claudeRequests.findVisible(userId, request.id);
        return row && ['done', 'failed'].includes(row.status) ? row : null;
      });
    };
    writeFileSync(join(receiverDir, 'config.json'), JSON.stringify({ ...config(), require_signature: false }));
    const loose = await ask();
    check('署名必須を切られても動かさない', loose.status === 'failed' && String(loose.error).includes('本人の確認なしに変わっています') && count('runs.log', 'run') === 1, String(loose.error));
    restore();
    // 本人の印を全部消して、守りを入れたことのないパソコンに見せかけた形。サーバーの覚えた印で気づく。
    const { owner_check: _mark, ...bare } = config()!;
    writeFileSync(join(receiverDir, 'config.json'), JSON.stringify({ ...bare, require_signature: false, vouch: false }));
    rmSync(join(receiverDir, 'owner.json'));
    check('印を全部消されると、手元だけでは見分けられない', (await status()).guard === 'open');
    const wiped = await ask();
    check('それでも依頼は動かさない', wiped.status === 'failed' && String(wiped.error).includes('本人の確認なしに変わっています') && count('runs.log', 'run') === 1, String(wiped.error));
    restore();
    check('戻せば元どおり', (await status()).guard === 'ok');
    const stranger = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'jwk' });
    const added = JSON.parse(kept[1]![1]) as { signers: object[] };
    added.signers.push({ ...added.signers[0], n: stranger.n, name: 'まぎれた端末' });
    writeFileSync(join(receiverDir, 'signers.json'), JSON.stringify(added));
    check('端末を足されると気づく', (await status()).guard === 'changed');
    await local('connect.html');
    await page.sees('本人の確認なしに設定が変わっている', 30);
    await photo('kakikae');
    await page.press('確かめて直す');
    await page.sees('信頼する端末と、依頼を動かす条件', 30);
    check('直す前に、残る端末だけを見せる', !(await page.text()).includes('まぎれた端末'));
    await page.press('Windows Hello で確かめて入れる');
    await until(30, '直る', async () => (await status()).guard === 'ok');
    check('足された端末は外れる', signers().length === 1);

    // 10. 受け取り役が動かした AI と、画面を通さない取り外しは断る
    const ai = { YUIRELAY_RECEIVER: '1' };
    const refused: string[] = [];
    for (const args of [['--owner', 'unprotect'], ['--uninstall', '--remove-config'], ['--origin-hook', 'off'], ['--vouch', 'off'], ['--protect']]) refused.push(await receiver(args, ai));
    check('依頼で動く AI からは変えられない', refused.every((line) => line.includes('RESULT=NG from-ai')) && (await status()).guard === 'ok', refused.join(' / ').replace(/\s+/g, ' ').slice(0, 300));
    check('画面を通さない取り外しは断る', (await receiver(['--uninstall', '--remove-config'])).includes('owner-needed') && existsSync(exe) && taskExists());
    const wrong = await receiver(['--owner', 'unprotect']);
    check('署名が来なければ変わらない', wrong.includes('RESULT=NG canceled') && config()?.require_signature === true, wrong.slice(-80));

    // 11. 受け取り役が落ちつづけるとき（2026-12-30 に事務所PC で起きた形）、理由が画面と記録に出て、元に戻れば続けられる
    const crash = join(work, 'crash.cs');
    writeFileSync(crash, 'class P { static int Main() { return unchecked((int)0xC0000005); } }');
    renameSync(exe, `${exe}.kept`);
    execFileSync(join(process.env.WINDIR!, 'Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'), ['/nologo', `/out:${exe}`, crash], { stdio: 'pipe' });
    await local('connect.html');
    await page.sees('入っている受け取り役が、途中で落ちました（0xC0000005）', 40);
    await photo('ochita');
    const setupLog = text(join(process.env.LOCALAPPDATA!, 'com.hachimitsuki.xandurbolte', 'logs', 'setup.log'));
    check('受け取り役が落ちたら、理由が画面と記録に出る', setupLog.includes('0xC0000005') && (await page.text()).includes('このパソコンを外す') && !(await page.text()).includes('前の版'), setupLog.trim().split('\n').slice(-1)[0]);
    rmSync(exe);
    renameSync(`${exe}.kept`, exe);
    await page.press('もう一度ためす');
    await page.sees('今の様子', 40);
    check('受け取り役が元に戻れば、「もう一度ためす」で続けられる', (await status()).guard === 'ok');

    // 12. 照合をやめる → このパソコンを外す
    await local('connect.html');
    await page.sees('今の様子', 40);
    await photo('ima');
    check('直した直後の受け口を「止まっています」と言わない', !(await page.text()).includes('照合の受け口 止まっています'));
    await page.press('変える・外す');
    await photo('kaeru');
    await page.press('照合をやめる');
    await page.press('Windows Hello で確かめて変更する', 30);
    await until(40, '照合が止まる', async () => config()?.vouch !== true && (await status()).guard === 'ok');
    await page.sees('今の様子', 40);
    check('照合だけをやめられる', config()?.require_signature === true);
    await page.press('変える・外す');
    await page.press('このパソコンを外す');
    await page.press('このパソコンを外す');
    await page.sees('受け取り役を消し', 30);
    await photo('hazusu');
    await page.press('Windows Hello で確かめて変更する', 30);
    await page.sees('このパソコンを外しました', 60);
    await photo('hazushita');
    const after = json(join(home, '.claude', 'settings.json'));
    check('外すと、受け取り役・予定・鍵・フックが残らない', !taskExists() && !existsSync(exe) && !config() && signers().length === 0
      && JSON.stringify(after) === JSON.stringify({ model: 'opus', hooks: { PostToolUse: [ownHook] } }) && (await stores.machines.listActive(userId)).length === 0, JSON.stringify(after));
  } catch (cause) {
    await photo('tomatta').catch(() => {});
    await evidence().catch(() => {});
    writeFileSync(join(out, 'page.txt'), await page.text());
    throw cause;
  } finally {
    writeFileSync(join(out, 'receiver.log'), text(join(receiverDir, 'receiver.log')));
    page.close();
    app.kill();
    server.close();
  }
}

// 設定を書き換え、受け取り役を外すところまで動かすので、使い捨ての Windows の外では何もしない。
if (process.env.USERNAME !== 'WDAGUtilityAccount') { console.error('Windows サンドボックスの中だけで動かします'); process.exit(1); }
main().catch((cause) => { if (rows.every((row) => row.ok)) rows.push({ name: '通し', ok: false, detail: String(cause?.message ?? cause) }); })
  .finally(() => { writeFileSync(join(out, 'result.json'), JSON.stringify(rows, null, 1)); process.exit(0); });
