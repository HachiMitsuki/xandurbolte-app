import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { createSession } from '../src/server/session';
import { hashApiKey } from '../src/server/keys';
import { connectCodeMinutes, invalidConnectCode } from '../src/server/machine-connect';
import { createMemoryStores } from '../src/server/stores/memory';
import type { Stores } from '../src/server/stores/types';
import type { Goal } from '../src/shared/goals';
import { sqliteStores } from './today-sqlite';

const origin = 'https://xandurbolte.example';
describe.each(['memory', 'D1 SQL'] as const)('つなぐ鍵（%s）', (kind) => {
  let stores: Stores, app: ReturnType<typeof createApp>, fixture: ReturnType<typeof sqliteStores> | undefined;
  let ownerCookie: string, otherCookie: string, goal: Goal, otherGoal: Goal, teamGoal: Goal, now: Date;
  function api(path: string, method = 'GET', body?: unknown, cookie: string | null = ownerCookie) {
    return app.request(`${origin}/api/${path}`, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), Origin: origin,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  // ログインも鍵も付けない（Origin も付けない。受け取り役は画面ではない）。
  const connect = (body: unknown) => app.request(`${origin}/api/machine-connect`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const claim = (secret: string) => app.request(`${origin}/api/machine/claim`, { method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: '{}' });
  async function issue(body: unknown = {}, cookie = ownerCookie) { const r = await api('machine-connect-codes', 'POST', body, cookie); expect(r.status).toBe(201); return r.json() as Promise<{ code: string; expires_at: string }>; }
  async function newGoal(title: string, cookie: string): Promise<Goal> {
    const r = await api('goals', 'POST', { title }, cookie); expect(r.status).toBe(201); return (await r.json()).goal;
  }
  // 「つながりました」のコメントだけを数える（つながったあと、テストの依頼のコメントも付く）。
  const comments = async (goalId: string) => ((await (await api(`goals/${goalId}/comments`, 'GET', undefined, ownerCookie)).json()).comments as { text: string; ai_name: string | null }[])
    .filter((comment) => comment.text.startsWith('つながりました'));
  beforeEach(async () => {
    now = new Date('2026-12-17T00:00:00.000Z');
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    app = createApp({ stores, now: () => now });
    for (const id of ['owner', 'other']) await stores.users.create({ id, email: `${id}@example.com`, password_hash: '', password_salt: '', password_iterations: 100000, created_at: now.toISOString() });
    ownerCookie = `xb_session=${await createSession(stores.sessions, 'owner', now)}`;
    otherCookie = `xb_session=${await createSession(stores.sessions, 'other', now)}`;
    goal = await newGoal('つなぐゴール', ownerCookie); otherGoal = await newGoal('他人のゴール', otherCookie);
    const team = (await (await api('teams', 'POST', { name: '家族', display_name: '管理' })).json()).team;
    const created = await api(`teams/${team.id}/goals`, 'POST', { title: 'グループのゴール' }); expect(created.status).toBe(201);
    teamGoal = (await created.json()).goal;
  });
  afterEach(() => fixture?.close());

  it('発行はログインが要り、形は xbc_＋43 字で、2 本目で 1 本目が使えなくなる', async () => {
    expect((await api('machine-connect-codes', 'POST', {}, null)).status).toBe(401);
    const response = await api('machine-connect-codes', 'POST', {});
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const first = await response.json() as { code: string; expires_at: string };
    expect(first.code).toMatch(/^xbc_[A-Za-z0-9_-]{43}$/);
    expect(first.expires_at).toBe('2026-12-17T00:30:00.000Z');
    const second = await issue();
    expect(second.code).not.toBe(first.code);
    expect((await connect({ code: first.code, name: 'PC' })).status).toBe(404);
    expect((await connect({ code: second.code, name: 'PC' })).status).toBe(201);
    // 本体の形
    for (const body of [{ goal_id: 3 }, { goal_id: '' }, { goal_id: null }, { name: 'x' }, []]) expect((await api('machine-connect-codes', 'POST', body)).status).toBe(400);
    // 保存されるのはハッシュだけ
    if (fixture) expect(JSON.stringify(fixture.sqlite.prepare('SELECT * FROM machine_connect_codes').all())).not.toContain(second.code);
  });

  it('他人のゴール・グループのゴール・無いゴールの goal_id は 404', async () => {
    for (const id of [otherGoal.id, teamGoal.id, 'missing']) expect((await api('machine-connect-codes', 'POST', { goal_id: id })).status).toBe(404);
    expect((await api('machine-connect-codes', 'POST', { goal_id: goal.id })).status).toBe(201);
  });

  it('引き換えで作ったパソコンの鍵で claim が通り、同じ鍵の 2 回目は 404', async () => {
    const { code } = await issue();
    expect((await claim('xbm_' + 'A'.repeat(43))).status).toBe(401);
    const response = await connect({ code, name: ' 家のパソコン ' });
    expect(response.status).toBe(201); expect(response.headers.get('Cache-Control')).toBe('no-store');
    const body = await response.json();
    expect(Object.keys(body).sort()).toEqual(['machine', 'secret']);
    expect(body.machine.name).toBe('家のパソコン'); expect(body.secret).toMatch(/^xbm_[A-Za-z0-9_-]{43}$/);
    expect((await claim(body.secret)).status).toBe(204);
    expect((await stores.machines.listActive('owner')).map((m) => m.id)).toEqual([body.machine.id]);
    const again = await connect({ code, name: '別のパソコン' });
    expect(again.status).toBe(404); expect(await again.json()).toEqual(invalidConnectCode);
    expect(await stores.machines.listActive('owner')).toHaveLength(1);
  });

  it('同時に 2 回引き換えても、パソコンは 1 台だけ', async () => {
    const { code } = await issue();
    const results = await Promise.all([connect({ code, name: 'A' }), connect({ code, name: 'B' })]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 404]);
    expect(await stores.machines.listActive('owner')).toHaveLength(1);
  });

  it('形の違う鍵・知らない鍵・期限切れ・取り消し済みはどれも同じ 404、本体の誤りは 400', async () => {
    const { code } = await issue();
    for (const bad of ['', 'xbc_short', code.slice(1), 'xbm_' + code.slice(4), code + 'a', 3, null]) {
      const r = await connect({ code: bad, name: 'PC' }); expect(r.status).toBe(404); expect(await r.json()).toEqual(invalidConnectCode);
    }
    expect((await connect({ code: 'xbc_' + 'A'.repeat(43), name: 'PC' })).status).toBe(404);
    for (const body of [{ code }, { code, name: '' }, { code, name: ' ' }, { code, name: '字'.repeat(65) }, { code, name: 3 }, { code, name: 'PC', extra: 1 }, []]) expect((await connect(body)).status).toBe(400);
    now = new Date('2026-12-17T00:30:00.000Z');
    expect((await connect({ code, name: 'PC' })).status).toBe(404);
    now = new Date('2026-12-17T00:29:59.000Z');
    expect((await connect({ code, name: 'PC' })).status).toBe(201);
  });

  it('名前の重複は 409 で鍵は残り、別の名前でなら引き換えられる', async () => {
    const first = await issue(); expect((await connect({ code: first.code, name: '家' })).status).toBe(201);
    const second = await issue();
    const duplicate = await connect({ code: second.code, name: '家' });
    expect(duplicate.status).toBe(409); expect(await duplicate.json()).toEqual({ error: '同じ名前のパソコンがあります。別の名前にしてください。' });
    expect(await stores.machines.listActive('owner')).toHaveLength(1);
    expect((await connect({ code: second.code, name: '職場' })).status).toBe(201);
    expect(await stores.machines.listActive('owner')).toHaveLength(2);
  });

  it('期限の分数は環境変数で決まり、おかしい値は 30', () => {
    for (const [value, minutes] of [[undefined, 30], ['5', 5], ['1440', 1440], ['1', 1], ['0', 30], ['1441', 30], ['abc', 30], ['1.5', 30], ['-3', 30], ['', 30]] as const) {
      expect(connectCodeMinutes({ MACHINE_CONNECT_CODE_MINUTES: value })).toBe(minutes);
    }
    expect(connectCodeMinutes(undefined)).toBe(30);
  });

  it('最初の claim でコメントが 1 件・2 回目では増えない。コメントに鍵の文字は出ない', async () => {
    const { code } = await issue({ goal_id: goal.id });
    const { secret } = await (await connect({ code, name: '家のパソコン' })).json();
    expect(await comments(goal.id)).toHaveLength(0);
    // 初めての受け取りで、テストの依頼ができて、そのまま受け取る
    expect((await claim(secret)).status).toBe(200);
    const written = await comments(goal.id);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ text: 'つながりました（家のパソコン）。このパソコンで「Claude に頼む」の依頼を受け取れます。', ai_name: 'Claude（家のパソコン）' });
    expect(JSON.stringify(written)).not.toMatch(/xb[mc]_/);
    expect((await claim(secret)).status).toBe(204);
    expect(await comments(goal.id)).toHaveLength(1);
  });

  it('生きている知らせ（heartbeat）が先に来ても「つながりました」は 1 回だけ', async () => {
    const { code } = await issue({ goal_id: goal.id });
    const { secret } = await (await connect({ code, name: '家のパソコン' })).json();
    const heartbeat = () => app.request(`${origin}/api/machine/heartbeat`, { method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [], running: 0, capacity: 2 }) });
    expect((await heartbeat()).status).toBe(200);
    expect(await comments(goal.id)).toHaveLength(1);
    expect((await claim(secret)).status).toBe(200); // heartbeat で作ったテストの依頼
    expect((await heartbeat()).status).toBe(200);
    expect(await comments(goal.id)).toHaveLength(1);
  });

  it('goal_id なしならコメントは付かない', async () => {
    const { code } = await issue();
    const { secret } = await (await connect({ code, name: 'PC' })).json();
    await claim(secret);
    expect(await comments(goal.id)).toHaveLength(0);
  });

  it('他人のパソコンの claim で、自分のゴールには書かれない', async () => {
    const { code } = await issue({ goal_id: goal.id });
    const { secret } = await (await connect({ code, name: 'PC' })).json();
    const otherPc = await (await api('machines', 'POST', { name: '他人のPC' }, otherCookie)).json();
    expect((await claim(otherPc.secret)).status).toBe(204);
    expect(await comments(goal.id)).toHaveLength(0);
    expect((await claim(secret)).status).toBe(200);
    expect(await comments(goal.id)).toHaveLength(1);
    expect((await (await api(`goals/${otherGoal.id}/comments`, 'GET', undefined, otherCookie)).json()).comments).toHaveLength(0);
  });

  it('お知らせの書き込みに失敗しても claim は成功する', async () => {
    const { code } = await issue({ goal_id: goal.id });
    const { secret } = await (await connect({ code, name: 'PC' })).json();
    const original = stores.goalComments.create;
    stores.goalComments.create = async () => { throw new Error('boom'); };
    const spy = console.error; console.error = () => {};
    try { expect((await claim(secret)).status).toBe(204); } finally { console.error = spy; stores.goalComments.create = original; }
  });

  it('お知らせを確かめるのは、そのパソコンが初めて来たときだけ（1 分ごとの claim で読みを増やさない）', async () => {
    const { code } = await issue({ goal_id: goal.id });
    const { secret } = await (await connect({ code, name: 'PC' })).json();
    const original = stores.machineConnectCodes.takeAnnouncement;
    let calls = 0;
    stores.machineConnectCodes.takeAnnouncement = async (...args) => { calls += 1; return original(...args); };
    try {
      expect((await claim(secret)).status).toBe(200); // テストの依頼
      for (let i = 0; i < 2; i += 1) expect((await claim(secret)).status).toBe(204);
      expect(calls).toBe(1);
      expect(await comments(goal.id)).toHaveLength(1);
      // つなぐ鍵を使わずに足した、前からあるパソコンも、2 回目からは読まない
      const old = await (await api('machines', 'POST', { name: '前からのPC' })).json();
      for (let i = 0; i < 2; i += 1) expect((await claim(old.secret)).status).toBe(204);
      expect(calls).toBe(2);
    } finally { stores.machineConnectCodes.takeAnnouncement = original; }
  });

  it('保存されるのはハッシュだけで、鍵と同じ SHA-256 になっている', async () => {
    if (!fixture) return;
    const { code } = await issue();
    const row = fixture.sqlite.prepare('SELECT token_hash FROM machine_connect_codes').get() as { token_hash: string };
    expect(row.token_hash).toBe(await hashApiKey(code));
    expect(() => fixture!.sqlite.prepare('UPDATE machine_connect_codes SET token_hash = ?').run('bad')).toThrow('CHECK');
  });
});
