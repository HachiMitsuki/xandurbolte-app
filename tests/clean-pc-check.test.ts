import { it } from 'vitest';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const list = (folder: string) => readdirSync(new URL(folder, root), { encoding: 'utf8' }).map((name) => folder + name);
const powershell = list('scripts/sandbox/').filter((file) => /\/auto-.*\.ps1$/i.test(file));
const files = [...powershell, ...list('scripts/mac/')];
const read = (file: string) => readFileSync(new URL(file, root), 'utf8');

it('点検の台本は ASCII だけで、この PC の中（127.0.0.1）のほかへ通信しない', () => {
  for (const required of ['scripts/sandbox/auto-check.ps1', 'scripts/sandbox/auto-inside.ps1', 'scripts/mac/clean-check.sh', 'scripts/mac/fake-server.pl']) {
    assert.ok(files.includes(required), required);
  }
  for (const file of files) {
    const source = read(file);
    // まっさらな Windows の PowerShell 5.1 は、日本語の入った台本を読み違える。
    assert.equal([...source].every((char) => char.charCodeAt(0) < 128), true, file);
    assert.equal(/pages\.dev|https?:\/\/(?!127\.0\.0\.1[:/])/i.test(source), false, file);
    assert.equal(/\b(?:Invoke-WebRequest|Invoke-RestMethod|curl(?:\.exe)?|iwr|irm|wget)\b/i.test(source), false, file);
  }
});

const pwsh = spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0;
it.skipIf(!pwsh)('PowerShell の台本 2 つの文法（動かさずに読むだけ）', () => {
  for (const file of powershell) {
    const target = fileURLToPath(new URL(file, root)).replaceAll("'", "''");
    const result = spawnSync('pwsh', ['-NoProfile', '-Command',
      `$found = $null; $null = [Management.Automation.Language.Parser]::ParseFile('${target}', [ref]$null, [ref]$found); if ($found.Count) { exit 1 }`]);
    assert.equal(result.status, 0, file);
  }
}, 20000);

const perl = ['perl', 'C:\\Program Files\\Git\\usr\\bin\\perl.exe'].find((exe) => spawnSync(exe, ['-v']).status === 0);
it.skipIf(!perl)('Mac の偽サーバーは依頼を 1 件だけ渡し、道と返事の合否だけを書く', async () => {
  const server = spawn(perl!, [fileURLToPath(new URL('scripts/mac/fake-server.pl', root))]);
  let output = '';
  server.stdout.on('data', (chunk) => { output += String(chunk); });
  const lines = () => output.split(/\r?\n/).filter(Boolean);
  const until = async (count: number) => {
    for (let i = 0; i < 200 && lines().length < count; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  };
  try {
    await until(1);
    const port = lines()[0] ?? '';
    assert.match(port, /^\d+$/);
    const post = (path: string, body = {}) => fetch(`http://127.0.0.1:${port}/api/machine${path}`, {
      method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(2000),
    });
    const connect = await post('-connect');
    assert.equal(connect.status, 201);
    const keys = await connect.json() as { secret: string; ai_key: string };
    assert.match(keys.secret, /^xbm_[A-Za-z0-9_-]{43}$/);
    assert.match(keys.ai_key, /^xbk_[A-Za-z0-9_-]{43}$/);
    const beat = await post('/heartbeat');
    assert.equal(beat.status, 200);
    assert.deepEqual(await beat.json(), { extended: 0 });
    const claim = await post('/claim');
    assert.equal(claim.status, 200);
    const request = await claim.json() as { id: string };
    assert.deepEqual(request, {
      id: '10000000-0000-4000-8000-000000000001',
      goal: { id: '20000000-0000-4000-8000-000000000002', title: 'Check' },
      machine_name: 'Check', model: null, effort: null, prompt: 'Reply once',
      signed_request: null, signed_reply: null, claude_session_id: null, check_command: null,
    });
    // Windows の点検も、同じ依頼を渡す。
    assert.ok(read('scripts/sandbox/auto-inside.ps1').includes(JSON.stringify(request)));
    assert.equal((await post('/claim')).status, 204);
    const finish = `/requests/${request.id}/finish`;
    assert.equal((await post(finish, { status: 'failed', result: 'CLEAN_PC_REPLY' })).status, 204);
    assert.equal((await post(finish, { status: 'done', result: 'CLEAN_PC_REPLY' })).status, 204);
    assert.equal((await post('/unregister')).status, 204);
    await until(8);
    assert.equal(/xb[cmk]_|CLEAN_PC_REPLY/.test(output), false);
    assert.deepEqual(lines().slice(1).map((line) => line.replace(/^\d+ \/api\/machine/, '')),
      ['-connect', '/heartbeat', '/claim', '/claim', finish + ' mismatch', finish + ' match', '/unregister']);
  } finally { server.kill(); }
}, 10000);

it.skipIf(!perl)('Mac の偽サーバーは、合図のファイルがあるときだけ依頼を渡す', async () => {
  const file = fileURLToPath(new URL('scripts/mac/fake-server.pl', root));
  for (const [gate, expected] of [[file + '.none', [204, 204]], [file, [200, 204]]] as const) {
    const server = spawn(perl!, [file, gate]);
    try {
      const port = await new Promise<string>((resolve) => server.stdout.on('data', (chunk) => resolve(String(chunk).trim())));
      const claim = async () => (await fetch(`http://127.0.0.1:${port}/api/machine/claim`, {
        method: 'POST', body: '{}', signal: AbortSignal.timeout(2000),
      })).status;
      assert.deepEqual([await claim(), await claim()], expected);
    } finally { server.kill(); }
  }
}, 10000);

it('Mac の点検は、依頼を渡す前に、使っている人の Claude アプリを開かない設定にする', () => {
  const source = read('scripts/mac/clean-check.sh');
  const off = source.indexOf('{open_in_desktop} = JSON::PP::false'), open = source.indexOf('touch "$gate"');
  assert.ok(off > 0 && open > off);
  assert.ok(source.includes('fake-server.pl" "$gate"'));
});

it('Mac の自動組み立ては、外の部品をコミット番号で固定し、点検が落ちてもできた物は取り出せる', () => {
  const workflow = read('.github/workflows/receiver-macos.yml');
  const uses = [...workflow.matchAll(/^\s*- uses: (\S+)/gm)].map(([, name]) => name ?? '');
  assert.ok(uses.length > 0);
  for (const name of uses) assert.match(name, /^[\w./-]+@[0-9a-f]{40}$/);
  assert.ok(workflow.indexOf('actions/upload-artifact@') < workflow.indexOf('scripts/mac/clean-check.sh'));
});
