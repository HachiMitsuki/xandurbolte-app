// npm run bench:d1 専用。使い捨てのローカルD1で窓口ごとのrows_readを数える。
// 通常のnpm testには含めない。環境変数と上限の説明はREADMEを参照。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getPlatformProxy } from 'wrangler';
import { createApp } from '../src/server/app';
import { createD1Stores } from '../src/server/stores/d1';
import { createSession, SESSION_COOKIE } from '../src/server/session';
import { hashApiKey } from '../src/server/keys';

/** 16kHz・1ch・16bit の無音の WAV（base64）。 */
function wavBase64(seconds: number) {
  const data = seconds * 32000, bytes = new Uint8Array(44 + data), view = new DataView(bytes.buffer);
  const tag = (o: number, t: string) => { for (let i = 0; i < 4; i++) bytes[o + i] = t.charCodeAt(i); };
  tag(0, 'RIFF'); view.setUint32(4, 36 + data, true); tag(8, 'WAVE'); tag(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, 1, true); view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  tag(36, 'data'); view.setUint32(40, data, true);
  return Buffer.from(bytes).toString('base64');
}
type Entry = { sql: string; rows_read: number; rows_written: number };
const N = Number(process.env.BENCH_N ?? 1000);
const OTHER = Number(process.env.BENCH_OTHER ?? 20);
const OUT = process.env.BENCH_OUT;
const SKIP = new Set((process.env.BENCH_SKIP_MIGRATIONS ?? '').split(',').map((name) => name.trim()).filter(Boolean));
if (!Number.isSafeInteger(N) || N < 4) throw new Error('BENCH_N must be an integer of at least 4.');
if (!Number.isSafeInteger(OTHER) || OTHER < 0) throw new Error('BENCH_OTHER must be a non-negative integer.');
const migrationsDir = new URL('../migrations/', import.meta.url);

function counting(raw: any) {
  const log: Entry[] = [];
  const push = (sql: string, meta: any) => log.push({ sql, rows_read: meta?.rows_read ?? -1, rows_written: meta?.rows_written ?? -1 });
  const wrap = (inner: any, sql: string): any => ({
    __inner: inner, __sql: sql,
    bind: (...values: unknown[]) => wrap(inner.bind(...values), sql),
    async first(column?: string) {
      const result = await inner.all(); push(sql, result.meta);
      const row = result.results[0] ?? null;
      return column === undefined ? row : row?.[column] ?? null;
    },
    async all() { const result = await inner.all(); push(sql, result.meta); return result; },
    async run() { const result = await inner.run(); push(sql, result.meta); return result; },
  });
  const db = {
    prepare: (sql: string) => wrap(raw.prepare(sql), sql),
    async batch(statements: any[]) {
      const results = await raw.batch(statements.map((s) => s.__inner));
      results.forEach((r: any, i: number) => push(statements[i].__sql, r.meta));
      return results;
    },
    exec: (sql: string) => raw.exec(sql),
  };
  return { db, log };
}

function rng(seed: number) { return () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; }; }

describe(`D1 rows_read bench (N=${N})`, () => {
  let mf: { dispose: () => Promise<void> }, raw: any, counter: ReturnType<typeof counting>, app: ReturnType<typeof createApp>;
  let cookie = '', mcpSecret = '', machineSecret = '', deepId = '', otherGoalId = '';
  const ids: string[] = [];
  let todoCount = 0;
  const openCount = 12;
  const results: { name: string; status: number; queries: number; rows_read: number; rows_written: number; limit: number; top: string }[] = [];
  const now = new Date('2026-11-06T03:00:00.000Z');

  beforeAll(async () => {
    // 手元専用のD1。remote bindingを明示的に無効化し、保存せず使い捨てる。
    const configPath = fileURLToPath(new URL('../wrangler.toml', import.meta.url));
    const proxy = await getPlatformProxy<{ DB: unknown }>({ configPath, persist: false, remoteBindings: false });
    mf = proxy; raw = proxy.env.DB;
    const files = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
    for (const name of SKIP) if (!files.includes(name)) throw new Error(`Unknown migration in BENCH_SKIP_MIGRATIONS: ${name}`);
    for (const file of files.filter((name) => !SKIP.has(name))) {
      const text = readFileSync(new URL(file, migrationsDir), 'utf8').split(/\r?\n/).filter((l) => !l.trim().startsWith('--')).join('\n');
      for (const statement of text.split(/;\s*(?:\r?\n|$)/).map((s) => s.trim()).filter((s) => s && !/^PRAGMA/i.test(s))) await raw.prepare(statement).run();
    }
    counter = counting(raw);
    const stores = createD1Stores(counter.db as any);
    app = createApp({ stores, now: () => now });
    const ts = now.toISOString();
    for (const id of ['owner', 'other']) {
      await raw.prepare('INSERT INTO users (id, email, password_hash, password_salt, password_iterations, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(id, `${id}@example.com`, '0'.repeat(64), '0'.repeat(32), 100000, ts).run();
    }
    cookie = `${SESSION_COOKIE}=${await createSession(stores.sessions, 'owner', now)}`;
    mcpSecret = 'xbk_' + 'a'.repeat(43);
    await stores.apiKeys.create({ id: 'key', user_id: 'owner', name: 'bench', key_hash: await hashApiKey(mcpSecret), created_at: ts, last_used_at: null, can_request: 1 as const, expires_at: null, revoked_at: null } as any);
    machineSecret = 'xbm_' + 'b'.repeat(43);
    await stores.machines.create({ id: 'machine', user_id: 'owner', name: 'PC', key_hash: await hashApiKey(machineSecret), created_at: ts, last_seen_at: null, paused: 0, revoked_at: null });

    // 自分の木をN件、他人の木をOTHER件。消した枝も混ぜる。
    const random = rng(42);
    // 根 4 本から、段ごとに約 2.2 倍（Addness の木に近い形・N=115 で深さ 5）。
    const levels = Array.from({ length: 30 }, (_, i) => Math.round(4 * 2.2 ** i));
    const byLevel: string[][] = [];
    const hidden = new Set<string>();
    const insert = raw.prepare(`INSERT INTO goals (id, user_id, parent_id, title, ideal, body, status, due_date, completed_at, sort_order, created_at, updated_at, deleted_at)
      VALUES (?, ?, ?, ?, '', ?, 'none', NULL, ?, ?, ?, ?, ?)`);
    let made = 0, batch: any[] = [];
    const flush = async () => { if (batch.length) { await raw.batch(batch); batch = []; } };
    for (let level = 0; made < N; level++) {
      const count = Math.min(levels[level]!, N - made);
      byLevel[level] = [];
      for (let i = 0; i < count; i++) {
        const id = `g${level}-${i}`;
        const parent = level === 0 ? null : byLevel[level - 1]![Math.floor(random() * byLevel[level - 1]!.length)]!;
        const deleted = level === 2 && i % 7 === 3 ? ts : null;
        if (deleted || (parent !== null && hidden.has(parent))) hidden.add(id);
        const completed = i % 4 === 0 ? ts : null;
        batch.push(insert.bind(id, 'owner', parent, `ゴール ${level}-${i}`, i % 97 === 0 ? 'ベンチ用の言葉を含む本文' : '本文', completed, i, ts, ts, deleted));
        byLevel[level]!.push(id); ids.push(id); made++;
        if (batch.length >= 500) await flush();
      }
    }
    for (let i = 0; i < OTHER; i++) {
      batch.push(insert.bind(`o-${i}`, 'other', i === 0 ? null : 'o-0', `他人 ${i}`, '本文', null, i, ts, ts, null));
      if (batch.length >= 500) await flush();
    }
    await flush();
    otherGoalId = 'o-0';
    const shown = ids.filter((id) => !hidden.has(id));
    deepId = byLevel[byLevel.length - 1]!.find((id) => !hidden.has(id)) ?? shown.at(-1)!;
    const step = Math.max(1, Math.floor(shown.length / 15));
    for (let i = 0; i < 15 && i * step < shown.length; i++) {
      await raw.prepare('INSERT INTO today_todos (user_id, goal_id, sort_order, added_at) VALUES (?, ?, ?, ?)').bind('owner', shown[i * step]!, i, ts).run();
      todoCount++;
    }
    for (let i = 0; i < 30; i++) await raw.prepare('INSERT INTO goal_comments (id, goal_id, user_id, text, created_at, deleted_at) VALUES (?, ?, ?, ?, ?, NULL)').bind(`c${i}`, deepId, 'owner', `コメント ${i}`, ts).run();
  });
  afterAll(async () => {
    try {
      if (OUT) writeFileSync(OUT, JSON.stringify({ N, OTHER, skipped_migrations: [...SKIP], results }, null, 2));
      console.table(results.map(({ top, ...r }) => r));
    } finally { await mf?.dispose(); }
  });

  async function measure(name: string, request: () => Promise<Response>, kind: 'single' | 'list' | 'today' | 'open' = 'single', status = 200) {
    counter.log.length = 0;
    const response = await request();
    const body = await response.text();
    const entries = [...counter.log];
    const sum = (k: 'rows_read' | 'rows_written') => entries.reduce((s, e) => s + e[k], 0);
    const worst = entries.reduce((a, b) => (b.rows_read > (a?.rows_read ?? -1) ? b : a), entries[0]);
    const limit = kind === 'open' ? openCount * 30 : kind === 'today' ? todoCount * 30 : kind === 'list' ? N * 1.1 + 50 : 200;
    results.push({ name, status: response.status, queries: entries.length, rows_read: sum('rows_read'), rows_written: sum('rows_written'), limit,
      top: worst ? `${worst.rows_read} :: ${worst.sql.replace(/\s+/g, ' ').slice(0, 160)}` : '' });
    // softで全窓口を測り切り、失敗時もJSONを残す。認証失敗やMCP内のエラーを成功と数えない。
    expect.soft(response.status, name).toBe(status);
    expect.soft(entries.length, name).toBeGreaterThan(0);
    expect.soft(entries.every((entry) => Number.isFinite(entry.rows_read) && entry.rows_read >= 0), `${name}: missing rows_read`).toBe(true);
    expect.soft(sum('rows_read'), `${name}: rows_read <= ${limit}`).toBeLessThanOrEqual(limit);
    if (name.startsWith('MCP ')) {
      const result = JSON.parse(body);
      expect.soft(result.error, name).toBeUndefined();
      expect.soft(result.result?.isError, name).not.toBe(true);
      expect.soft(result.result?.content?.[0]?.type, name).toBe('text');
    }
    return { response, body };
  }
  const web = (method: string, path: string, json?: unknown) => app.request(`https://x.example${path}`, {
    method, headers: { Cookie: cookie, Origin: 'https://x.example', ...(json === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: json === undefined ? undefined : JSON.stringify(json),
  });
  const machine = (path: string, json: unknown = {}) => app.request(`https://x.example/api/machine${path}`, {
    method: 'POST', headers: { Authorization: `Bearer ${machineSecret}`, 'Content-Type': 'application/json' }, body: JSON.stringify(json),
  });
  let rpc = 0;
  const tool = (name: string, args: Record<string, unknown>) => app.request('https://x.example/mcp', {
    method: 'POST', headers: { Authorization: `Bearer ${mcpSecret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpc, method: 'tools/call', params: { name, arguments: args } }),
  });

  it('measures each endpoint', async () => {
    let requestId = '';
    await measure('GET /goals (木の一覧)', () => web('GET', '/api/goals'), 'list');
    await measure('GET /goals/:id', () => web('GET', `/api/goals/${deepId}`));
    await measure('GET /goals/:id/comments', () => web('GET', `/api/goals/${deepId}/comments`));
    await measure('GET /goals/:id/claude-requests (60秒ごと・依頼0件)', () => web('GET', `/api/goals/${deepId}/claude-requests`));
    await measure('GET /claude-requests/open (60秒ごと・依頼0件)', () => web('GET', '/api/claude-requests/open'));
    await measure('GET /machines (60秒ごと)', () => web('GET', '/api/machines'));
    await measure('GET /today', () => web('GET', '/api/today'), 'today');
    await measure('POST /machine/claim (依頼なし・60秒ごと)', () => machine('/claim'), 'single', 204);
    const created = await measure('POST /goals/:id/claude-requests (依頼を作る)', () => web('POST', `/api/goals/${deepId}/claude-requests`, { machine_id: 'machine', text: '作業', model: 'sonnet' }), 'single', 201);
    requestId = JSON.parse(created.body).request?.id ?? '';
    expect.soft(requestId).not.toBe('');
    await measure('GET /goals/:id/claude-requests (15秒ごと・依頼1件)', () => web('GET', `/api/goals/${deepId}/claude-requests`));
    await measure('GET /claude-requests/open (30秒ごと・依頼1件)', () => web('GET', '/api/claude-requests/open'));
    const claimed = await measure('POST /machine/claim (依頼あり)', () => machine('/claim'));
    expect.soft(JSON.parse(claimed.body).id).toBe(requestId);
    await measure('POST /machine/requests/:id/finish', () => machine(`/requests/${requestId}/finish`, { status: 'done', result: '結果', claude_session_id: '77777777-7777-4777-8777-777777777777' }), 'single', 204);
    await measure('PATCH /goals/:id (状態を変える)', () => web('PATCH', `/api/goals/${deepId}`, { status: 'doing' }));
    await measure('POST /goals/:id/comments', () => web('POST', `/api/goals/${deepId}/comments`, { text: 'こんにちは' }), 'single', 201);
    await measure('MCP get_goal', () => tool('get_goal', { goal_id: deepId }));
    await measure('MCP search_goals', () => tool('search_goals', { query: 'ベンチ用' }), 'list');
    await measure('MCP get_goal_tree (全体)', () => tool('get_goal_tree', {}), 'list');
    await measure('MCP list_today_todos', () => tool('list_today_todos', {}), 'today');
    await measure('MCP get_goal_tree (goal_id 指定・深さ2)', () => tool('get_goal_tree', { goal_id: ids[1], max_depth: 2 }));
    await measure('MCP list_claude_requests (全体)', () => tool('list_claude_requests', {}));
    await measure('MCP update_goal', () => tool('update_goal', { goal_id: deepId, status: 'none' }));
    await measure('MCP add_comment', () => tool('add_comment', { goal_id: deepId, text: 'AI から' }));
    const parent = await raw.prepare('SELECT parent_id FROM goals WHERE id = ?').bind(deepId).first();
    await measure('POST /goals/:id/move (一覧を使う移動)', () => web('POST', `/api/goals/${deepId}/move`, { parent_id: parent.parent_id, index: 0 }), 'list');
    // グループのチャット。発言 200 件・メンバー 3 人のグループで測る（ゴールの数とは関係しない）。
    const ts = now.toISOString();
    await raw.prepare('INSERT INTO teams (id, name, created_by, created_at) VALUES (?, ?, ?, ?)').bind('team', '家族', 'owner', ts).run();
    for (const [user, role] of [['owner', 'admin'], ['other', 'editor']]) {
      await raw.prepare('INSERT INTO team_members (team_id, user_id, role, display_name, joined_at) VALUES (?, ?, ?, ?, ?)').bind('team', user, role, `${user}さん`, ts).run();
    }
    const say = raw.prepare('INSERT INTO team_messages (id, team_id, seq, user_id, text, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    const said = Array.from({ length: 200 }, (_, i) => say.bind(`m${i + 1}`, 'team', i + 1, i % 2 ? 'owner' : 'other', `発言 ${i + 1}`, ts));
    await raw.batch(said);
    await raw.prepare('UPDATE teams SET last_message_seq = 200 WHERE id = ?').bind('team').run();
    await measure('GET /teams (一覧・未読の番号)', () => web('GET', '/api/teams'));
    await measure('GET /teams/:id/messages (開いたとき・最新50件)', () => web('GET', '/api/teams/team/messages'));
    await measure('GET /teams/:id/messages?after (60秒ごと・新しい分なし)', () => web('GET', '/api/teams/team/messages?after=200'));
    await measure('POST /teams/:id/messages (送る)', () => web('POST', '/api/teams/team/messages', { text: 'こんにちは' }), 'single', 201);
    await measure('GET /teams/:id/messages?after (60秒ごと・新しい分1件)', () => web('GET', '/api/teams/team/messages?after=200'));
    await measure('GET /teams/:id/messages?before (前の50件)', () => web('GET', '/api/teams/team/messages?before=151'));
    await measure('PUT /teams/:id/messages/read (読んだ所)', () => web('PUT', '/api/teams/team/messages/read', { seq: 150 }), 'single', 204);
    await measure('DELETE /teams/:id/messages/:id (自分の発言を消す)', () => web('DELETE', '/api/teams/team/messages/m2'), 'single', 204);
    await measure('MCP list_team_messages (after_seq・新しい分なし)', () => tool('list_team_messages', { team_id: 'team', after_seq: 201 }));
    // 議事録。60 件ある所で測る（本文は 1 件を開いたときだけ読む）。
    const note = raw.prepare(`INSERT INTO team_minutes (id, team_id, title, held_on, body, created_by, updated_by, created_at, updated_at)
      VALUES (?, 'team', ?, ?, ?, 'owner', 'owner', ?, ?)`);
    await raw.batch(Array.from({ length: 60 }, (_, i) => note.bind(`min${i}`, `定例 ${i}`, `2026-${String(1 + Math.floor(i / 28)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`, '本文'.repeat(500), ts, ts)));
    const listed = await measure('GET /teams/:id/minutes (一覧・新しい50件)', () => web('GET', '/api/teams/team/minutes'));
    const lastRow = JSON.parse(listed.body).minutes?.at(-1);
    await measure('GET /teams/:id/minutes (続き)', () => web('GET', `/api/teams/team/minutes?before_held_on=${lastRow?.held_on}&before_id=${lastRow?.id}`));
    await measure('GET /teams/:id/minutes/:id (1件)', () => web('GET', '/api/teams/team/minutes/min5'));
    await measure('POST /teams/:id/minutes (作る)', () => web('POST', '/api/teams/team/minutes', { title: '新しい定例', held_on: '2026-11-27' }), 'single', 201);
    await measure('PATCH /teams/:id/minutes/:id (本文を直す)', () => web('PATCH', '/api/teams/team/minutes/min5', { version: 1, body: '直した本文' }));
    await measure('MCP write_team_minutes (append)', () => tool('write_team_minutes', { team_id: 'team', minutes_id: 'min5', body_mode: 'append', body: 'AI のまとめ' }));
    await measure('POST /teams/:id/minutes/:id/transcribe (設定なし・503)', () => web('POST', '/api/teams/team/minutes/min5/transcribe', { audio: wavBase64(1) }), 'single', 503);
    // 上の枠（依頼の状態）。終わった依頼が増えても読む行は増えず、残っている依頼の数だけで決まること。
    const old = raw.prepare(`INSERT INTO claude_requests (id, user_id, goal_id, machine_id, requested_by, status, text, created_at, updated_at)
      VALUES (?, 'owner', ?, 'machine', '本人', ?, '作業', ?, ?)`);
    const shownIds = JSON.parse((await measure('GET /goals (上の枠の前)', () => web('GET', '/api/goals'), 'list')).body).goals.map((g: { id: string }) => g.id) as string[];
    const fill = (prefix: string, count: number, status: (i: number) => string) =>
      raw.batch(Array.from({ length: count }, (_, i) => old.bind(prefix + i, shownIds[i % shownIds.length]!, status(i), ts, ts)));
    await fill('open', openCount, (i) => ['signing', 'waiting', 'running', 'queued'][i % 4]!);
    const few = await measure('GET /claude-requests/open (残り12件・終わった依頼1件)', () => web('GET', '/api/claude-requests/open'), 'open');
    const before = results.at(-1)!.rows_read;
    await fill('done', 300, () => 'done');
    const many = await measure('GET /claude-requests/open (残り12件・終わった依頼301件)', () => web('GET', '/api/claude-requests/open'), 'open');
    expect.soft(JSON.parse(many.body).requests).toEqual(JSON.parse(few.body).requests);
    expect.soft(JSON.parse(many.body).requests.length).toBeGreaterThan(0);
    expect.soft(results.at(-1)!.rows_read, '終わった依頼が増えても読む行は増えない').toBe(before);
    // 権限: 他人のゴールは見えない
    for (const suffix of ['', '/comments', '/claude-requests']) {
      await measure(`GET /goals/:他人のid${suffix} (見えないこと)`, () => web('GET', `/api/goals/${otherGoalId}${suffix}`), 'single', 404);
    }
  });
});

