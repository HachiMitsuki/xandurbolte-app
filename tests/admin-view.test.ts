import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminGoalCard, AdminUserRow } from '../src/client/AdminScreen';
import { adminHash, isAdminHash, sectionFromHash, sections } from '../src/client/nav-view';
import { createApp } from '../src/server/app';
import { createClaudeRequest, registerMachine, requestComment } from '../src/server/claude-service';
import { createApiKey } from '../src/server/keys';
import { toBase64url } from '../src/server/passkey';
import { hashPassword } from '../src/server/password';
import { createSession } from '../src/server/session';
import { MemoryAccount } from '../src/server/stores/account-memory';
import { createMemoryAdminStores } from '../src/server/stores/admin-memory';
import { createMemoryGoalState } from '../src/server/stores/goals-memory';
import { createMemoryStores } from '../src/server/stores/memory';
import type { Stores } from '../src/server/stores/types';
import type { AdminPage, AdminUser, AdminViewLog } from '../src/shared/admin';
import type { Goal } from '../src/shared/goals';
import { termsVersion } from '../src/shared/terms';
import { sqliteStores } from './today-sqlite';

const origin = 'https://example.com', start = '2027-01-14T15:00:00.000Z', boundary = Date.parse(start);
const password = crypto.randomUUID(), stored = await hashPassword(password);
const target = { id: 'target', email: 'target@example.com' };
const endpoints = ['status', 'unlock', 'unlock/options', 'unlock/passkey', 'users', 'users/target/goals', 'users/target/requests', 'logs'];
const contents = ['users/target/goals', 'users/target/requests'];
const goal = (id: string, parent_id: string | null = null, updated_at = start): Goal => ({
  id, title: id, parent_id, user_id: target.id, ideal: '理想', body: '本文', status: 'none', completed_at: null,
  created_at: start, updated_at, deleted_at: null, due_date: null, sort_order: 0, last_ai_at: null, last_ai_name: null,
  team_id: null, assignee_user_id: null, updated_by_user_id: null,
});

// 登録済みの端末で、その用途の合言葉に署名する。
async function device(stores: Stores, userId: string) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const encode = (text: string) => toBase64url(new TextEncoder().encode(text));
  const id = encode(crypto.randomUUID()), rp = new URL(origin).hostname;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  await stores.passkeys.add({ id, user_id: userId, rp_id: rp, name: '端末', alg: -7,
    public_key: toBase64url(publicKey.export({ type: 'spki', format: 'der' })),
    sign_count: 0, backup_eligible: 0, created_at: start, last_used_at: null });
  return (challenge: string) => {
    const client = JSON.stringify({ type: 'webauthn.get', origin, challenge });
    const auth = new Uint8Array([...digest(rp), 5, 0, 0, 0, 0]);
    const signature = sign('sha256', new Uint8Array([...auth, ...digest(client)]), privateKey);
    return { id, user_handle: encode(userId), client_data: encode(client),
      auth_data: toBase64url(auth), signature: toBase64url(signature) };
  };
}

describe.each(['memory', 'D1 SQL'] as const)('管理者の画面 (%s)', (kind) => {
  let fixture: ReturnType<typeof sqliteStores> | undefined, stores: Stores, app: ReturnType<typeof createApp>;
  let now: Date, cookie: string, token: string, env: { ADMIN_VIEW_USER_ID?: string };
  const session = async (id: string) => 'xb_session=' + await createSession(stores.sessions, id, now);
  const add = (id: string, created_at = start) => stores.users.create({ id, email: id + '@example.com', password_hash: stored.hash,
    password_salt: stored.salt, password_iterations: stored.iterations, created_at });
  beforeEach(async () => {
    now = new Date(start);
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    app = createApp({ stores, now: () => now });
    env = { ADMIN_VIEW_USER_ID: ' owner ' };
    token = '';
    for (const id of ['owner', 'target', 'other']) await add(id);
    await stores.terms.consent(target.id, termsVersion, new Date(boundary - 1000).toISOString(), 'notice');
    cookie = await session('owner');
  });
  afterEach(() => { fixture?.close(); vi.restoreAllMocks(); });

  const send = (path: string, data?: unknown, headers: Record<string, string> = {}, method = data === undefined ? 'GET' : 'POST') =>
    app.request(origin + (path.startsWith('/') ? path : '/api/admin/' + path), {
      method, headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: cookie,
        ...(token ? { 'X-Admin-View': token } : {}), ...headers }, body: JSON.stringify(data),
    }, env);
  const read = async <T>(path: string, data?: unknown) => {
    const response = await send(path, data);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    return await response.json() as T;
  };
  const open = async () => {
    const response = await send('unlock', { password });
    expect(response.status).toBe(200);
    expect(response.headers.get('Set-Cookie')).toBeNull();
    const result = await response.json() as { token: string; expires_at: string };
    expect(result.expires_at).toBe(new Date(now.getTime() + 900000).toISOString());
    token = result.token;
  };
  const users = (offset = 0) => read<{ terms_date: string; in_effect: boolean; page: AdminPage<AdminUser> }>('users?offset=' + offset);
  const logs = async () => (await read<{ logs: AdminViewLog[] }>('logs')).logs;
  const eachPath = async (status: number, headers: Record<string, string> = {}) => {
    for (const path of [...endpoints, '/api/admin', 'unknown']) {
      const body = path === 'unlock' ? { password } : path.startsWith('unlock/') ? {} : undefined;
      const response = await send(path, body, headers);
      if (status === 404 && path === 'status') {
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ admin: false });
      } else {
        expect(response.status).toBe(status);
        const result = await response.json() as { error: string };
        expect(Object.keys(result)).toEqual(['error']);
        if (status === 404) expect(result.error).toBe('指定された窓口が見つかりません。');
      }
    }
  };

  it('設定なし・空白だけ・ほかの人では、正しい印とパスワードがあっても見えない', async () => {
    expect(await read('status')).toEqual({ admin: true });
    await open();
    for (const id of ['target', 'other']) await eachPath(404, { Cookie: await session(id) });
    env = {};
    await eachPath(404);
    env = { ADMIN_VIEW_USER_ID: '   ' };
    await eachPath(404);
    expect(await stores.adminViews.listLogs(100)).toHaveLength(1);
  });

  it('ログインなし・別の送信元・AI の口やパソコンの鍵では、どの窓口も開かない。MCP に管理者の道具は無い', async () => {
    await open();
    await eachPath(401, { Cookie: '' });
    await eachPath(403, { Origin: 'https://other.example.com' });
    const key = (await createApiKey(stores, 'owner', 'AI', start))!;
    const pc = await registerMachine(stores, 'owner', '端末', start);
    for (const secret of [key.secret, 'xbo_' + toBase64url(crypto.getRandomValues(new Uint8Array(32))), pc.secret]) {
      await eachPath(401, { Authorization: 'Bearer ' + secret });
    }
    const response = await send('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { Authorization: 'Bearer ' + key.secret });
    const list = await response.json() as { result: { tools: { name: string }[] } };
    const names = list.result.tools.map((tool) => tool.name);
    expect(names).toContain('list_claude_requests');
    expect(names.some((name) => /admin|user/i.test(name))).toBe(false);
  });

  it('印は 15 分未満、同じログインでだけ繰り返し使える', async () => {
    const locked = async (headers: Record<string, string> = {}) => {
      for (const path of ['users', ...contents, 'logs']) {
        const response = await send(path, undefined, headers);
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ unlock: true });
      }
    };
    await locked();
    await open();
    await locked({ 'X-Admin-View': 'invalid' });
    await locked({ Cookie: await session('owner') });
    await users();
    now = new Date(boundary + 899999);
    await users();
    now = new Date(boundary + 900000);
    await locked();
  });

  it('ログアウト、パスワード変更で前のログインと印が使えなくなる', async () => {
    await open();
    expect((await send('/api/auth/logout', {})).status).toBe(204);
    expect((await send('users')).status).toBe(401);
    cookie = await session('owner');
    await open();
    const changed = await send('/api/auth/password', { current: password, password: crypto.randomUUID() });
    expect(changed.status).toBe(200);
    expect((await send('users')).status).toBe(401);
    cookie = changed.headers.get('Set-Cookie')!.split(';')[0]!;
    expect((await send('users')).status).toBe(403);
  });

  it('余分な欄と型違いを断り、5 回間違えたら待つ', async () => {
    for (const path of ['unlock', 'unlock/options', 'unlock/passkey']) {
      expect((await send(path, { password, extra: 1 })).status).toBe(400);
    }
    expect((await send('unlock', { password: 1 })).status).toBe(400);
    for (let i = 0; i < 5; i++) expect((await send('unlock', { password: crypto.randomUUID() })).status).toBe(403);
    const response = await send('unlock', { password });
    expect(response.status).toBe(429);
    expect(Number(response.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(await stores.adminViews.listLogs(100)).toEqual([]);
  });

  it('パスキーは本人かつ管理者の画面用の合言葉だけ', async () => {
    const owner = await device(stores, 'owner'), other = await device(stores, 'target');
    const challenge = async (path = 'unlock/options') => (await read<{ challenge: string }>(path, {})).challenge;
    const path = 'unlock/passkey';
    expect((await send(path, other(await challenge()))).status).toBe(403);
    expect((await send(path, owner(await challenge('/api/auth/passkey/options')))).status).toBe(403);
    const assertion = owner(await challenge());
    const result = await read<{ token: string; expires_at: string }>(path, assertion);
    token = result.token;
    expect(result.expires_at).toBe(new Date(boundary + 900000).toISOString());
    expect((await send(path, assertion)).status).toBe(403);
    expect((await logs()).map((row) => row.what)).toEqual(['unlock']);
    await users();
  });

  it('今回の同意と日本時間の改定日の両方がそろうまでは、中身を読まず記録も増やさない', async () => {
    const first = new Date(boundary - 1000).toISOString();
    expect(await stores.terms.consentedAt('target', termsVersion)).toBe(first);
    expect(await stores.terms.consent('target', termsVersion, start, 'signup')).toBe(first);
    await stores.goals.create(goal('visible'));
    await stores.goals.create({ ...goal('private'), user_id: 'other' });
    now = new Date(boundary - 1);
    await open();
    const before = await users();
    expect(before.terms_date).toBe('2027年1月15日');
    expect(before.in_effect).toBe(false);
    expect(before.page.items.map(({ id, state, last_goal_at }) => [id, state, last_goal_at]))
      .toEqual([['other', 'unnotified', null], ['target', 'waiting', null]]);
    const denied = async (id: string) => {
      const count = (await logs()).length;
      const from = fixture?.queries.length;
      for (const what of ['goals', 'requests']) {
        const response = await send(`users/${id}/${what}`);
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ error: 'この人の中身は、規約の知らせに同意し、改定日を過ぎるまで出せません。' });
      }
      expect((await logs()).length).toBe(count);
      if (fixture) expect(fixture.queries.slice(from).some(({ sql }) => /\b(goals|claude_requests)\b/i.test(sql))).toBe(false);
    };
    await denied('target');
    now = new Date(boundary);
    await denied('other');
    await stores.terms.consent('other', '2026-01-15', start, 'signup');
    expect(await stores.terms.consentedAt('other', termsVersion)).toBeNull();
    await denied('other');
    const after = await users();
    expect(after.in_effect).toBe(true);
    expect(after.page.items.map(({ id, state, last_goal_at }) => [id, state, last_goal_at]))
      .toEqual([['target', 'viewable', start], ['other', 'unnotified', null]]);
    for (const path of contents) {
      expect((await send(path)).status).toBe(200);
      for (const id of ['owner', 'missing']) expect((await send(path.replace('target', id))).status).toBe(404);
    }
  });

  const machine = async () => (await registerMachine(stores, 'target', '端末', start)).machine.id;
  const ask = (pc: string, id: string, time = start) =>
    createClaudeRequest(stores, target, id, pc, '依頼-' + id, 'sonnet', { name: '本人', via: 'app' }, time, null);
  const goals = (offset = 0) => read<AdminPage<{ id: string }>>('users/target/goals?offset=' + offset);
  const requests = (offset = 0) => read<AdminPage<{ id: string; text: string }>>('users/target/requests?offset=' + offset);

  it('個人の根と子だけ。移した物、消した親の下、ほかの人、コメント、内部用の欄は出さない', async () => {
    await stores.teams.create({ id: 'team', name: '非公開グループ', created_by: 'target', created_at: start, deleted_at: null },
      { team_id: 'team', user_id: 'target', role: 'admin', display_name: '本人', joined_at: start, invitation_id: null });
    await stores.teamGoals.create({ ...goal('非公開共有'), team_id: 'team', updated_by_user_id: target.id });
    await stores.goals.create({ ...goal('非公開別人'), user_id: 'other' });
    const pc = await machine();
    for (const row of [goal('root'), goal('child', 'root'), goal('非公開削除'), goal('非公開子', '非公開削除'), goal('非公開移動')]) {
      await stores.goals.create(row);
      await ask(pc, row.id);
    }
    await ask(pc, '非公開共有');
    await stores.goalComments.create(requestComment(target, 'root', '非公開コメント', start, null));
    await stores.goals.softDelete('target', '非公開削除', start);
    await open();
    expect((await goals()).items.map((row) => row.id)).toContain('非公開移動');
    expect((await requests()).items.map((row) => row.text)).toContain('依頼-非公開移動');
    expect(await stores.teamGoals.moveFromPersonal('target', '非公開移動', 'team', null, [], start)).toBe(true);
    const from = fixture?.queries.length;
    const visible = await goals(), asks = await requests();
    expect(visible.items.map((row) => row.id)).toEqual(['child', 'root']);
    expect(asks.items.map((row) => row.text).sort()).toEqual(['依頼-child', '依頼-root']);
    // 試しの ID は名前と同じ字なので、移す前に見た分の番号は調べる物から外す（本物の ID は意味の無い番号）。
    const json = JSON.stringify([visible, asks, await users(), (await logs()).map((row) => ({ ...row, item_ids: null }))]);
    expect(json).not.toMatch(/非公開|password_hash|key_hash|signed_request|claude_session_id|consented_at/);
    if (fixture) expect(fixture.queries.slice(from).some(({ sql }) => /\b(goal_comments|teams|team_\w+)\b/i.test(sql.replaceAll('team_id', '')))).toBe(false);
  });

  it('依頼とゴールが本人の物でもパソコンの持ち主が違えば出さない', async () => {
    const pc = await machine(), row = goal('personal');
    await stores.goals.create(row);
    const request = await ask(pc, row.id);
    await open();
    expect((await requests()).items).toHaveLength(1);
    // 通常の登録では作れない組み合わせを保管庫に用意する。
    if (fixture) {
      fixture.sqlite.prepare("UPDATE machines SET user_id = 'other' WHERE id = ?").run(pc);
    } else {
      const state = createMemoryGoalState();
      state.goals.set(row.id, row);
      const machineRow = (await stores.machines.find('target', pc))!;
      const account = new MemoryAccount();
      account.requests.set(request.id, request);
      const isolated = createMemoryAdminStores(new Map(), state, new Map([[pc, { ...machineRow, user_id: 'other' }]]), account);
      stores.adminViews.listRequests = isolated.adminViews.listRequests;
    }
    expect((await requests()).items).toEqual([]);
  });

  it('使用者は 50 人、ゴールと依頼は新しい順に 20 件ずつ。範囲外と整数以外は断る', async () => {
    const pc = await machine();
    for (let i = 0; i < 49; i++) await add('extra' + i, new Date(boundary + i + 1).toISOString());
    for (let i = 0; i < 21; i++) {
      const time = new Date(boundary + i).toISOString();
      await stores.goals.create(goal('g' + i, null, time));
      await ask(pc, 'g' + i, time);
    }
    await open();
    const first = (await users()).page, last = (await users(50)).page;
    expect(first.items).toHaveLength(50);
    expect(first.items.slice(0, 2).map((row) => row.id)).toEqual(['target', 'extra48']);
    expect(first.more).toBe(true);
    expect(last.items.map((row) => row.id)).toEqual(['other']);
    expect(last.more).toBe(false);
    const ids = Array.from({ length: 20 }, (_, i) => 'g' + (20 - i));
    const recentGoals = await goals(), recentRequests = await requests();
    expect(recentGoals.items.map((row) => row.id)).toEqual(ids);
    expect(recentRequests.items.map((row) => row.text)).toEqual(ids.map((id) => '依頼-' + id));
    expect(recentGoals.more && recentRequests.more).toBe(true);
    expect(await goals(20)).toMatchObject({ items: [{ id: 'g0' }], more: false });
    expect(await requests(20)).toMatchObject({ items: [{ text: '依頼-g0' }], more: false });
    for (const path of ['users', ...contents]) {
      for (const bad of ['', '-1', '100001', '0.1', '1e2', 'x', '1&offset=2']) {
        expect((await send(path + '?offset=' + bad)).status).toBe(400);
      }
      expect((await send(path + '?offset=100000')).status).toBe(200);
    }
  });

  it('開く・一覧・ゴール・依頼のたびに 1 件ずつ残す。記録を見るだけなら増えない', async () => {
    const record = vi.spyOn(stores.adminViews, 'log');
    await open();
    await users();
    await stores.goals.create(goal('seen-1'));
    await stores.goals.create(goal('seen-2'));
    // 残すのは画面に出した物の番号だけ。名前・理想・本文は写さない。
    const shown = [(await goals()).items, (await goals(1)).items, (await goals(20)).items, (await requests()).items].map((items) => items.map((item) => item.id));
    expect(shown.map((ids) => ids.length)).toEqual([2, 1, 0, 0]);
    const expected = ['unlock', 'users', 'goals', 'goals', 'goals', 'requests'].map((what, i) => ({
      what, admin_user_id: 'owner', target_user_id: i < 2 ? null : 'target', item_ids: shown[i - 2] ?? [], viewed_at: start,
    }));
    expect(record.mock.calls.map(([entry]) => entry)).toEqual(expected);
    const rows = await logs();
    expect(rows.map((row) => row.what)).toEqual(expected.map((entry) => entry.what).reverse());
    expect(rows.map((row) => row.item_ids)).toEqual(expected.map((entry) => entry.item_ids).reverse());
    expect(rows.map((row) => row.target_email)).toEqual([...Array<string>(4).fill(target.email), null, null]);
    expect(await logs()).toEqual(rows);
    if (fixture) {
      expect(fixture.sqlite.prepare('SELECT admin_user_id, target_user_id, what, item_ids, viewed_at FROM admin_view_logs ORDER BY id').all())
        .toEqual(expected.map((entry) => ({ ...entry, item_ids: JSON.stringify(entry.item_ids) })));
      fixture.sqlite.exec("DELETE FROM users WHERE id = 'target'");
      expect((await logs())[0]).toMatchObject({ target_user_id: 'target', target_email: null });
      expect(await stores.terms.consentedAt('target', termsVersion)).toBeNull();
    }
  });

  it('記録は時刻が同じでも追加した順の逆に 100 件まで', async () => {
    await open();
    for (let i = 0; i < 101; i++) {
      await stores.adminViews.log({ admin_user_id: 'owner', target_user_id: null, what: 'users', item_ids: [], viewed_at: start });
    }
    expect((await logs()).map((row) => row.id)).toEqual(Array.from({ length: 100 }, (_, i) => 102 - i));
  });

  it('記録できないときは印を渡さず、一覧も中身も返さない', async () => {
    await open();
    await stores.goals.create(goal('unlogged'));
    vi.spyOn(stores.adminViews, 'log').mockRejectedValue(new Error('log failed'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const path of ['unlock', 'users', ...contents]) {
      const response = await send(path, path === 'unlock' ? { password } : undefined);
      expect(response.status).toBe(500);
      expect(Object.keys(await response.json() as object)).toEqual(['error']);
    }
  });

  it('書き換え・削除の窓口はない', async () => {
    await stores.goals.create(goal('same'));
    const before = await stores.goals.findVisible('target', 'same');
    await open();
    for (const method of ['POST', 'PATCH', 'DELETE']) {
      expect((await send('users/target/goals', { title: '変更' }, {}, method)).status).toBe(404);
    }
    expect(await stores.goals.findVisible('target', 'same')).toEqual(before);
    expect(await logs()).toHaveLength(1);
  });
});

it('管理者の画面は設定の中だけに置く', () => {
  expect(sectionFromHash('#/admin')).toBe('設定');
  expect(adminHash).toBe('#/admin');
  expect(isAdminHash(adminHash)).toBe(true);
  expect(isAdminHash('#/settings')).toBe(false);
  expect(sections).toHaveLength(5);
});

it('本文の画像やリンクを読み込まず、未通知・改定日前の行は押せない', () => {
  const body = '![x](https://example.com/x.png)';
  const html = renderToStaticMarkup(createElement(AdminGoalCard, { goal: { ...goal('root'), body } }));
  expect(html).toContain(body);
  expect(html).not.toMatch(/<img|<a[ >]/);
  for (const state of ['unnotified', 'waiting', 'viewable'] as const) {
    const row = renderToStaticMarkup(createElement(AdminUserRow, {
      user: { ...target, state, created_at: start, last_goal_at: null }, termsDate: '2027年1月15日', select: () => {},
    }));
    expect(row.includes('<button')).toBe(state === 'viewable');
    if (state === 'unnotified') expect(row).toContain('未通知');
  }
});
