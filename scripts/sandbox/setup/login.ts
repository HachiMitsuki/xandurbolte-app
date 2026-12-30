/**
 * 配るインストーラーそのものを、まっさらな Windows（サンドボックス）で通す（../login-check.ps1 が動かす）。
 * 本物: インストーラー・パソコン版・受け取り役・Claude Code（公式の入れ方）・Claude へのログイン・確かめの依頼。
 * 代わり: サーバー（中身は本物。この中だけの住所とアカウント）。ボタンはこの台本が押し、人がするのは Claude へのログインだけ。
 * サンドボックスでは Windows Hello を使えないので、「署名と照合なしで入れる」の道を通る（署名の道は drive.ts と、実物のパソコンで）。
 * 今どこまで進んだかを C:\xb-out\stage.txt に、結果を result.json に残す。
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Page, until } from './page';
import { startServer, userId } from './server';

const [input, out, work] = ['C:\\xb-in', 'C:\\xb-out', 'C:\\xb-work'];
const home = process.env.USERPROFILE!;
const local = process.env.LOCALAPPDATA!;
const receiverDir = join(local, 'xandurbolte-receiver');
const claude = join(home, '.local', 'bin', 'claude.exe');
const host = 'yuirelay.test';
/** 台本だけを試すとき: Claude Code を偽物にする（fake-claude.cs を置いたとき）。 */
const pretend = existsSync(join(input, 'fake-claude.cs'));

const rows: { name: string; ok: boolean; detail: string }[] = [];
function check(name: string, ok: boolean, detail = '') {
  rows.push({ name, ok, detail });
  writeFileSync(join(out, 'progress.json'), JSON.stringify(rows, null, 1));
  if (!ok) throw new Error(`${name}: ${detail}`);
}
const stage = (name: string) => writeFileSync(join(out, 'stage.txt'), name);
const text = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
const ps = (script: string) => execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', stdio: 'pipe', timeout: 120_000 }).trim();
/** サーバーもこのプログラムの中で動くので、待つ間も止めない。 */
const run = (file: string, args: string[], seconds: number) => new Promise<number>((resolve) => {
  execFile(file, args, { timeout: seconds * 1000 }, (cause) => resolve(cause ? 1 : 0)).stdin?.end();
});

/** この中だけで通じる https の住所を作る。 */
function certificate(): Buffer {
  ps(`$ErrorActionPreference='Stop'
    Add-Content -Path C:\\Windows\\System32\\drivers\\etc\\hosts -Value "\`r\`n127.0.0.1 ${host}"
    $root = New-SelfSignedCertificate -Type Custom -Subject 'CN=Yuirelay sandbox check' -KeyUsage CertSign,CRLSign -KeyExportPolicy Exportable -TextExtension @('2.5.29.19={critical}{text}ca=1') -CertStoreLocation Cert:\\LocalMachine\\My
    $leaf = New-SelfSignedCertificate -DnsName '${host}' -Signer $root -KeyExportPolicy Exportable -CertStoreLocation Cert:\\LocalMachine\\My
    Export-Certificate -Cert $root -FilePath ${work}\\root.cer | Out-Null
    Import-Certificate -FilePath ${work}\\root.cer -CertStoreLocation Cert:\\LocalMachine\\Root | Out-Null
    Export-PfxCertificate -Cert $leaf -FilePath ${work}\\leaf.pfx -Password (ConvertTo-SecureString 'check' -AsPlainText -Force) | Out-Null`);
  return readFileSync(join(work, 'leaf.pfx'));
}

async function main() {
  stage('prepare');
  mkdirSync(work, { recursive: true });
  const server = await startServer(join(input, 'dist'), 443, { host, pfx: certificate(), passphrase: 'check' });
  const { stores, origin } = server;
  // ログインの画面を開く Edge が、はじめの案内で止まらないようにする。
  execFileSync('reg.exe', ['add', 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge', '/v', 'HideFirstRunExperience', '/t', 'REG_DWORD', '/d', '1', '/f'], { stdio: 'pipe' });

  // サンドボックスは管理者の権限で動く。Claude Code は、その権限ではログインのブラウザを自分で開かないので、場所を教える
  // （ふつうの利用者なら、教えなくても開く。2026-12-28 に、同じサンドボックスの中の 2 人の利用者で比べた）。
  const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].map((dir) => join(dir ?? '', 'Microsoft\\Edge\\Application\\msedge.exe')).find((path) => existsSync(path));
  if (edge) execFileSync('setx.exe', ['BROWSER', edge], { stdio: 'pipe' });

  // 1. 配るインストーラーそのものを入れる
  const installer = readdirSync(input).find((name) => name.endsWith('_x64-setup.exe'))!;
  const setup = join(work, 'setup.exe');
  copyFileSync(join(input, installer), setup);
  await run(setup, ['/S'], 120);
  const appDir = join(local, 'Xandurbolte');
  const appExe = readdirSync(appDir).find((name) => name.endsWith('.exe') && !/uninstall|receiver/i.test(name))!;
  const version = ps(`(Get-Item '${join(appDir, appExe)}').VersionInfo.ProductVersion`);
  check('インストーラーが入る', installer.includes(`_${version}_`), `${installer} → ${version}`);

  execFileSync('reg.exe', ['add', 'HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments', '/v', appExe, '/t', 'REG_SZ', '/d', '--remote-debugging-port=9333', '/f'], { stdio: 'pipe' });
  // 人がアイコンから開くのと同じ形で始める。ここから直に始めると、この台本の「出力先なし」がログインの黒い窓まで伝わり、
  // 窓が真っ黒のままで、ブラウザも開かない（2026-12-28）。
  spawn('explorer.exe', [join(appDir, appExe)], { stdio: 'ignore' });
  const page = await Page.open(9333);
  let shot = 0;
  const photo = (name: string) => page.photo(join(out, `${String(++shot).padStart(2, '0')}-${name}.png`));
  try {
    // 2. つなぐ先を入れ、「PCとつなぐ」から始める
    await until(30, '住所の欄', () => page.run<boolean>('!!document.getElementById("url") && !document.getElementById("url").disabled').catch(() => false));
    await page.run(`document.getElementById('url').value = ${JSON.stringify(origin)}; document.getElementById('form').requestSubmit()`);
    await until(40, 'Yuirelay の画面', async () => (await page.run<string>('location.origin').catch(() => '')) === origin);
    await page.run(`localStorage.setItem('xandurbolte.setup.v1:${userId}', 'later'); location.href = '/__check/login'`);
    const goal = await until(30, '「PCとつなぐ」のゴール', async () => (await stores.users.findById(userId))?.connect_goal_id);
    await page.run(`location.hash = '/goals/${goal}'`);
    await page.press('セットアップを始める（パソコン版）');
    await page.sees('1 分おきに依頼を見に行きます', 40);
    await page.press('セットアップを始める');
    await page.sees('Claude Code が見つかりません', 60);

    // 3. 公式の入れ方で Claude Code を入れる
    if (pretend) {
      mkdirSync(join(home, '.local', 'bin'), { recursive: true });
      execFileSync(join(process.env.WINDIR!, 'Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe'), ['/nologo', '/codepage:65001', `/out:${claude}`, join(input, 'fake-claude.cs')], { stdio: 'pipe' });
      await page.press('もう一度確かめる');
    } else {
      stage('claude');
      await page.press('Claude Code を入れる');
    }
    await page.sees('Claude にログインしてください', 660);
    await photo('login');
    check('画面のボタンで Claude Code が入る', existsSync(claude), pretend ? '偽物' : execFileSync(claude, ['--version'], { encoding: 'utf8' }).trim());

    // 4. ここだけ、人がする（30 分まで待つ）
    await page.press('ログインを始める');
    stage('login');
    await page.sees('Windows Hello を使えません', 1800);
    stage('wait');
    check('Claude へのログインが済むと、自動で次に進む', true);
    await photo('hello');

    // 5. 受け取り役が入り、本物の Claude が確かめの依頼に答える
    await page.press('署名と照合なしで入れる');
    await page.sees('セットアップが終わりました', 180);
    await photo('owari');
    await page.press('Yuirelay に戻る');
    await until(30, '「PCとつなぐ」に戻る', async () => (await page.path()) === `/#/goals/${goal}`);
    await page.sees('完了。ゴールの画面から Claude に頼めます。', 420);
    await photo('midori');
    const [answer] = await stores.claudeRequests.listVisible(userId, goal);
    check('確かめの依頼に Claude が答え、緑になる', answer?.status === 'done', String(answer?.result ?? answer?.error).slice(0, 80));
  } catch (cause) {
    await photo('tomatta').catch(() => {});
    writeFileSync(join(out, 'page.txt'), await page.text());
    throw cause;
  } finally {
    writeFileSync(join(out, 'receiver.log'), text(join(receiverDir, 'receiver.log')));
    // このログインは、ここでしか使わない。サンドボックスが消える前に外しておく。
    if (existsSync(claude) && !pretend) await run(claude, ['auth', 'logout'], 30);
    page.close();
    execFile('taskkill.exe', ['/f', '/im', appExe], () => {});
    server.close();
  }
}

if (process.env.USERNAME !== 'WDAGUtilityAccount') { console.error('Windows サンドボックスの中だけで動かします'); process.exit(1); }
main().catch((cause) => { if (rows.every((row) => row.ok)) rows.push({ name: '通し', ok: false, detail: String(cause?.message ?? cause) }); })
  .finally(() => { stage('end'); writeFileSync(join(out, 'result.json'), JSON.stringify(rows, null, 1)); process.exit(0); });
