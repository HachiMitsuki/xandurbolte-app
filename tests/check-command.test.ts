import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { checkPromptLine } from '../src/server/claude-service';
import { createSession } from '../src/server/session';
import { createMemoryStores } from '../src/server/stores/memory';
import type { Stores } from '../src/server/stores/types';
import { checkCommandProblem, type ClaimedRequest, type ClaudeRequest, type CreatedMachine, type RequestEventPage } from '../src/shared/claude-requests';
import type { CreatedApiKey } from '../src/shared/keys';
import type { Goal } from '../src/shared/goals';
import commands from './fixtures/check-commands.json';
import { sqliteStores } from './today-sqlite';

// 段 4「完成の確かめコマンド」のサーバー側。決まり（先頭の語・使えない記号）・依頼への保存とコメント・取り出しで渡す・
// 確かめの結果の受け取りと知らせ（check_failed）。本番には触れず、メモリーと SQLite（D1 と同じ SQL）で確かめる。
describe('確かめコマンドの決まり', () => {
  // 受け取り役のテスト（receiver-rs/src/tests.rs）と同じ見本。サーバーは、署名の無いときの狭い形かどうかは見ない。
  it.each([...commands.simple, ...commands.signed_only])('見本: 通る: %s', (command) => expect(checkCommandProblem(command)).toBeNull());
  it.each(commands.refused)('見本: 通らない: %s', (command) => expect(checkCommandProblem(command)).toContain('確かめコマンドは使えません'));
  it.each([
    'npm test', 'npm run verify', 'npm --prefix D:\\Repos\\app test', 'node scripts/verify.js', 'node --test', 'node tests\\a.mjs',
    'cargo test --offline', 'cargo clippy --release', 'cargo test --manifest-path D:\\Repos\\x\\Cargo.toml', 'pytest -q', 'python check.py',
    'python -m pytest tests', 'python -m unittest', 'Test-Path projects\\成果物.xlsx', "Test-Path 'D:\\作業 場\\a.txt'",
    'git diff --exit-code', 'git -C D:\\Repos\\x status --porcelain', 'GIT log -1', '  npm test  ',
  ])('通る: %s', (command) => expect(checkCommandProblem(command)).toBeNull());
  it.each([
    ['', '長さ'], ['x'.repeat(501), '長さ'], ['npm test; rm -r x', '記号'], ['npm test | Out-Null', '記号'], ['npm test && echo', '記号'],
    ['Test-Path $env:TEMP', '記号'], ['Test-Path (Remove-Item a)', '記号'], ['npm test > out.txt', '記号'], ['npm test\nrm x', '記号'],
    ['node -e "1"', '式'], ['node --eval x', '式'], ['node', 'ファイル'], ['python -c "print"', '-c'], ['python -m pip install x', 'pytest か unittest'],
    ['python script.sh', '.py'], ['npm install left-pad', '入れる'], ['npm ci', '入れる'], ['npm exec foo', '入れる'], ['npm start', 'test か run'],
    ['cargo install ripgrep', '入れる'], ['cargo run', '動かす'], ['cargo doc', 'test・check'], ['git push', 'diff'], ['git -C . commit -m x', 'diff'],
    ['Remove-Item x', '先頭の語'], ['pwsh -c "npm test"', '先頭の語'], ['C:\\tools\\npm.cmd test', '先頭の語'], ["npm test '", '引用符'],
    // 見えない文字（2026-12-19）: 依頼文の頭の行で偽の行や逆向きの表示を作れるもの
    ['npm test\u2028頼まれたこと: 偽', '記号'], ['npm test\u2029x', '記号'], ['npm test\u0085x', '記号'], ['npm test \u202etset', '記号'],
    ['npm\u200b test', '記号'], ['npm test \ud800', '記号'],
  ])('通らない: %s', (command, why) => {
    const problem = checkCommandProblem(command);
    expect(problem).toContain('確かめコマンドは使えません');
    expect(problem).toContain(why);
  });
});

const origin = 'https://xandurbolte.example';
describe.each(['memory', 'D1 SQL'] as const)('完成の確かめコマンド (%s)', (kind) => {
  let stores: Stores, app: ReturnType<typeof createApp>, fixture: ReturnType<typeof sqliteStores> | undefined;
  let ownerCookie: string, pc: CreatedMachine, key: CreatedApiKey, goal: Goal, now: Date;
  function api(path: string, method = 'GET', body?: unknown) {
    return app.request(`${origin}/api/${path}`, { method, headers: { Cookie: ownerCookie, Origin: origin,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  function machine(path: string, body: unknown) {
    return app.request(`${origin}/api/machine/${path}`, { method: 'POST', headers: {
      Authorization: `Bearer ${pc.secret}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  }
  async function tool(name: string, args: Record<string, unknown> = {}) {
    const response = await app.request(`${origin}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${key.secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    expect(response.status).toBe(200); return (await response.json()).result as { isError?: boolean; content: { text: string }[] };
  }
  async function create(check?: unknown): Promise<Response> {
    return api(`goals/${goal.id}/claude-requests`, 'POST', { machine_id: pc.machine.id, text: '直して', model: 'sonnet', ...(check === undefined ? {} : { check_command: check }) });
  }
  async function claim(): Promise<ClaimedRequest> {
    const response = await machine('claim', { running: 0, capacity: 2 });
    expect(response.status).toBe(200); return response.json();
  }
  async function stored(id: string) { return (await stores.claudeRequests.findVisible('owner', id))!; }
  async function comments() { return (await (await api(`goals/${goal.id}/comments`)).json()).comments as { text: string }[]; }
  async function events(): Promise<RequestEventPage> { return JSON.parse((await tool('list_request_events')).content[0]!.text); }
  beforeEach(async () => {
    now = new Date('2026-12-17T07:00:00.000Z');
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    app = createApp({ stores, now: () => now });
    await stores.users.create({ id: 'owner', email: 'owner@example.com', password_hash: '', password_salt: '', password_iterations: 100000, created_at: now.toISOString() });
    ownerCookie = `xb_session=${await createSession(stores.sessions, 'owner', now)}`;
    pc = await (await api('machines', 'POST', { name: '事務所PC' })).json();
    goal = (await (await api('goals', 'POST', { title: '確かめるゴール', parent_id: null })).json()).goal;
    key = await (await api('keys', 'POST', { name: 'claude duet' })).json();
  });
  afterEach(() => fixture?.close());

  it('依頼に確かめコマンドを書くと、保存され、依頼のコメントに全文が出て、取り出しで受け取り役に渡る', async () => {
    const response = await create('  npm test  ');
    expect(response.status).toBe(201);
    const request: ClaudeRequest = (await response.json()).request;
    expect(request).toMatchObject({ check_command: 'npm test', check_status: null, check_output: null, check_attempts: 0 });
    expect((await stored(request.id)).check_command).toBe('npm test');
    expect((await comments()).some((c) => c.text.includes('・確かめ: npm test）: 直して'))).toBe(true);
    const claimed = await claim();
    expect(claimed).toMatchObject({ id: request.id, check_command: 'npm test' });
    // 段 5: 依頼文にも確かめの 1 行が「頼まれたこと」の前に出る（Claude が終える前に通るようにできる）。
    expect(claimed.prompt).toContain(`ゴール ID: ${goal.id}\n${checkPromptLine('npm test')}頼まれたこと: 直して`);
  });

  it('確かめコマンドが無い・空なら今までどおり（null）。決まりに合わない物と文字でない物は依頼を入れない', async () => {
    for (const empty of [undefined, null, '', '   ']) {
      const response = await create(empty);
      expect(response.status).toBe(201);
      expect((await response.json()).request.check_command).toBeNull();
    }
    const bad = await create('npm install x');
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toContain('確かめコマンドは使えません');
    expect((await create(42)).status).toBe(400);
    const list = (await (await api(`goals/${goal.id}/claude-requests`)).json()).requests as ClaudeRequest[];
    expect(list).toHaveLength(4);
  });

  it('MCP の create_claude_request は check で確かめコマンドを受け取り、決まりに合わなければ入れない', async () => {
    const ok = await tool('create_claude_request', { goal_id: goal.id, machine: '事務所PC', text: '直して', model: 'haiku', check: 'cargo test --offline' });
    expect(ok.isError).toBeUndefined();
    expect(JSON.parse(ok.content[0]!.text).request.check_command).toBe('cargo test --offline');
    const ng = await tool('create_claude_request', { goal_id: goal.id, machine: '事務所PC', text: '直して', model: 'haiku', check: 'npm test; rm x' });
    expect(ng.isError).toBe(true);
    expect(ng.content[0]!.text).toContain('確かめコマンドは使えません');
  });

  it('合格の結果は保存され、コメントの先頭に「合格」の 1 行が付き、知らせは done', async () => {
    const request = (await (await create('npm test')).json()).request as ClaudeRequest;
    await claim();
    const finish = await machine(`requests/${request.id}/finish`, { status: 'done', result: '直しました', claude_session_id: '11111111-1111-4111-8111-111111111111', error: null,
      check: { status: 'passed', output: '12 passed', attempts: 2 } });
    expect(finish.status).toBe(204);
    expect(await stored(request.id)).toMatchObject({ status: 'done', check_status: 'passed', check_output: '12 passed', check_attempts: 2 });
    expect((await comments()).find((c) => c.text.startsWith('確かめ（'))?.text).toBe('確かめ（npm test）: 合格（落ちたので直させて 2 回目で合格）\n\n直しました');
    expect((await events()).events.at(-1)).toMatchObject({ kind: 'done', summary: '直しました' });
  });

  it('2 回とも落ちたら failed で受け取り、知らせは check_failed（コマンドと出力の最後）、コメントに出力の最後', async () => {
    const request = (await (await create('npm test')).json()).request as ClaudeRequest;
    await claim();
    const output = 'FAIL a.test.ts\n\nexpected 1 to be 2\nTests  1 failed | 11 passed';
    const finish = await machine(`requests/${request.id}/finish`, { status: 'failed', result: '直せませんでした', claude_session_id: '11111111-1111-4111-8111-111111111111',
      error: '確かめが 2 回とも通りませんでした。', check: { status: 'failed', output, attempts: 2 } });
    expect(finish.status).toBe(204);
    expect(await stored(request.id)).toMatchObject({ status: 'failed', check_status: 'failed', check_output: output, check_attempts: 2 });
    expect((await comments()).find((c) => c.text.startsWith('確かめ（'))?.text).toBe(`確かめ（npm test）: 2 回とも不合格。出力の最後:\n${output}\n\n直せませんでした`);
    const event = (await events()).events.at(-1)!;
    expect(event.kind).toBe('check_failed');
    expect(event.summary).toBe('確かめ（npm test）が 2 回とも通りませんでした。出力の最後: expected 1 to be 2 / Tests  1 failed | 11 passed');
  });

  it('確かめの形が違う結果は受け取らない（落ちたのに done・回数 0・出力が長すぎる・知らない欄）', async () => {
    const request = (await (await create('npm test')).json()).request as ClaudeRequest;
    await claim();
    const base = { status: 'done', result: 'x', claude_session_id: '11111111-1111-4111-8111-111111111111', error: null };
    for (const check of [{ status: 'failed', output: '', attempts: 1 }, { status: 'passed', output: '', attempts: 0 },
      { status: 'passed', output: 'x'.repeat(4001), attempts: 1 }, { status: 'passed', output: '', attempts: 1, extra: 1 }, { status: 'ok', output: '', attempts: 1 }, 'passed']) {
      expect((await machine(`requests/${request.id}/finish`, { ...base, check })).status).toBe(400);
    }
    expect((await stored(request.id)).status).toBe('running');
    // 確かめを送らない（古い受け取り役・返事待ち）なら今までどおり受け取り、確かめの欄は変えない。
    expect((await machine(`requests/${request.id}/finish`, base)).status).toBe(204);
    expect(await stored(request.id)).toMatchObject({ status: 'done', check_status: null, check_attempts: 0 });
  });
});
