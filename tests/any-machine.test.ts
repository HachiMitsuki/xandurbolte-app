import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { createSession } from '../src/server/session';
import { createMemoryStores } from '../src/server/stores/memory';
import type { Stores } from '../src/server/stores/types';
import { anyMachineLabel, anyMachineValue, type ClaudeRequest, type ClaimedRequest, type CreatedMachine, type RequestEventPage } from '../src/shared/claude-requests';
import type { CreatedApiKey } from '../src/shared/keys';
import type { Goal } from '../src/shared/goals';
import { readLoad } from '../src/server/machine';
import { applyMigration, migrationFiles, sqliteStores } from './today-sqlite';

// 段 2「空いたパソコンが拾う」。どのパソコンでもよい依頼・取り合いの勝ち負け・譲り合い・生きている知らせ・15 分の知らせ。
// 本番には触れず、メモリーと SQLite（D1 と同じ SQL）で確かめる。
const origin = 'https://xandurbolte.example';
describe.each(['memory', 'D1 SQL'] as const)('空いたパソコンが拾う (%s)', (kind) => {
  let stores: Stores, app: ReturnType<typeof createApp>, fixture: ReturnType<typeof sqliteStores> | undefined;
  let ownerCookie: string, home: CreatedMachine, office: CreatedMachine, otherPc: CreatedMachine, key: CreatedApiKey, goal: Goal, now: Date;
  const at = (minutes: number) => new Date(Date.parse('2026-12-17T06:00:00.000Z') + minutes * 60000);
  function api(path: string, method = 'GET', body?: unknown, cookie = ownerCookie) {
    return app.request(`${origin}/api/${path}`, { method, headers: { Cookie: cookie, Origin: origin,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  function machine(path: string, body: unknown, secret: string) {
    return app.request(`${origin}/api/machine/${path}`, { method: 'POST', headers: {
      Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  }
  async function create(machineId: string = anyMachineValue, text = '作業'): Promise<ClaudeRequest> {
    const response = await api(`goals/${goal.id}/claude-requests`, 'POST', { machine_id: machineId, text, model: 'sonnet' });
    expect(response.status).toBe(201); return (await response.json()).request;
  }
  /** 受け取り役の取り出し。body は新しい受け取り役なら { running, capacity }、古い受け取り役なら {}。 */
  async function claim(pc: CreatedMachine, body: unknown = { running: 0, capacity: 2 }): Promise<ClaimedRequest | null> {
    const response = await machine('claim', body, pc.secret);
    if (response.status === 204) return null;
    expect(response.status).toBe(200); return response.json();
  }
  async function done(pc: CreatedMachine, id: string) {
    const response = await machine(`requests/${id}/finish`, { status: 'done', result: '終わり', claude_session_id: '11111111-1111-4111-8111-111111111111', error: null }, pc.secret);
    expect(response.status).toBe(204);
  }
  async function stored(id: string) { return (await stores.claudeRequests.findVisible('owner', id))!; }
  async function listed() { return (await (await api(`goals/${goal.id}/claude-requests`)).json()).requests as (ClaudeRequest & { machine_name: string })[]; }
  async function machines() { return (await (await api('machines')).json()).machines as { id: string; running_count: number; capacity: number; last_seen_at: string | null }[]; }
  async function tool(name: string, args: Record<string, unknown> = {}) {
    const response = await app.request(`${origin}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${key.secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    expect(response.status).toBe(200); return response.json();
  }
  async function value(name: string, args: Record<string, unknown> = {}) {
    const response = await tool(name, args);
    expect(response.result.isError, JSON.stringify(response.result)).toBeUndefined();
    return JSON.parse(response.result.content[0].text);
  }
  const events = (): Promise<RequestEventPage> => value('list_request_events');
  beforeEach(async () => {
    now = at(0);
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    app = createApp({ stores, now: () => now });
    for (const id of ['owner', 'other']) await stores.users.create({ id, email: `${id}@example.com`, password_hash: '', password_salt: '', password_iterations: 100000, created_at: now.toISOString() });
    ownerCookie = `xb_session=${await createSession(stores.sessions, 'owner', now)}`;
    const otherCookie = `xb_session=${await createSession(stores.sessions, 'other', now)}`;
    home = await (await api('machines', 'POST', { name: '自宅PC' })).json();
    office = await (await api('machines', 'POST', { name: '事務所PC' })).json();
    otherPc = await (await api('machines', 'POST', { name: '他人のPC' }, otherCookie)).json();
    goal = (await (await api('goals', 'POST', { title: '速く回すゴール', parent_id: null })).json()).goal;
    key = await (await api('keys', 'POST', { name: 'claude duet' })).json();
  });
  afterEach(() => fixture?.close());

  it('どれでもの依頼は「どれでも」と出て、先に見に来たパソコンが取り、そのパソコンに固定される（2 台目は取れない）', async () => {
    const request = await create();
    expect(request).toMatchObject({ target: 'any', status: 'queued', lease_until: null });
    expect([home.machine.id, office.machine.id]).toContain(request.machine_id);
    expect((await listed())[0]!.machine_name).toBe(anyMachineLabel);
    const claimed = await claim(office);
    expect(claimed).toMatchObject({ id: request.id, machine_name: '事務所PC' });
    expect(claimed!.prompt).toContain('事務所PC');
    expect(await stored(request.id)).toMatchObject({ target: 'machine', machine_id: office.machine.id, status: 'running',
      started_at: now.toISOString(), lease_until: at(15).toISOString(), stale_notified_at: null });
    expect((await listed())[0]!.machine_name).toBe('事務所PC');
    expect(await claim(home)).toBeNull();
    // 結果を返せるのは取ったパソコンだけ（仮の行き先だった家のパソコンからは返せない）。
    const finish = (secret: string) => machine(`requests/${request.id}/finish`, { status: 'done', result: '終わり', claude_session_id: '11111111-1111-4111-8111-111111111111', error: null }, secret);
    expect((await finish(home.secret)).status).toBe(404);
    expect((await finish(office.secret)).status).toBe(204);
    // 返事の続きは最初のパソコン（名指しの依頼として残る）。
    expect((await api(`claude-requests/${request.id}/reply`, 'POST', { text: '続けて' })).status).toBe(200);
    expect(await claim(home)).toBeNull();
    expect(await claim(office)).toMatchObject({ id: request.id, claude_session_id: '11111111-1111-4111-8111-111111111111' });
  });

  it('同時に 2 台が取りに来ても、1 件は 1 台だけが取る', async () => {
    const requests = [await create(), await create()];
    const [a, b] = await Promise.all([claim(home, { running: 0, capacity: 1 }), claim(office, { running: 0, capacity: 1 })]);
    expect(new Set([a!.id, b!.id])).toEqual(new Set(requests.map((r) => r.id)));
    const [c, d] = await Promise.all([claim(home), claim(office)]);
    expect([c, d]).toEqual([null, null]);
  });

  it('名指しの依頼を「どれでも」より先に取る', async () => {
    const any = await create();
    now = at(1);
    const named = await create(home.machine.id);
    expect((await claim(home))!.id).toBe(named.id);
    expect((await claim(home, { running: 1, capacity: 2 }))!.id).toBe(any.id);
  });

  it('動いているパソコンは、ほかに空いているパソコン（3 分以内に見に来た・止めていない）があれば「どれでも」を譲る', async () => {
    expect(await claim(office)).toBeNull(); // 事務所 PC が空いていると知らせる
    const any = await create();
    now = at(1);
    expect(await claim(home, { running: 1, capacity: 2 })).toBeNull(); // 家は動かし中・事務所が空いている → 譲る
    expect(await stored(any.id)).toMatchObject({ status: 'queued', target: 'any' });
    // 名指しは譲らない。
    const named = await create(home.machine.id);
    expect((await claim(home, { running: 1, capacity: 2 }))!.id).toBe(named.id);
    // 事務所が 3 分より前から見に来ていなければ、空いているとは見ない。
    now = at(3.5);
    expect((await claim(home, { running: 1, capacity: 2 }))!.id).toBe(any.id);
    // 事務所を止めていれば空いているとは見ない。事務所が動かし中でも譲らない。
    const second = await create();
    expect(await claim(office, { running: 0, capacity: 2 })).toMatchObject({ id: second.id });
    // アカウント全体の上限（3 件・段 3）に当たらないよう、終わった物から返していく。
    await done(home, named.id);
    const third = await create();
    expect((await machines()).find((m) => m.id === office.machine.id)).toMatchObject({ running_count: 1, capacity: 2 });
    expect((await claim(home, { running: 2, capacity: 2 }))!.id).toBe(third.id);
    await done(home, any.id);
    const fourth = await create();
    expect(await claim(office, { running: 0, capacity: 2 })).toMatchObject({ id: fourth.id });
    await done(office, second.id);
    const fifth = await create();
    expect((await api(`machines/${office.machine.id}`, 'PATCH', { paused: true })).status).toBe(204);
    expect((await claim(home, { running: 1, capacity: 2 }))!.id).toBe(fifth.id);
    // 自分が何も動かしていなければ、ほかが空いていても取る。
    expect((await api(`machines/${office.machine.id}`, 'PATCH', { paused: false })).status).toBe(204);
    expect(await claim(office)).toBeNull();
    await done(home, third.id);
    const sixth = await create();
    expect((await claim(home, { running: 0, capacity: 2 }))!.id).toBe(sixth.id);
  });

  it('古い受け取り役（空の体）は今までどおり取れ、期限は付かず、件数も書かない', async () => {
    const request = await create();
    expect((await claim(office, {}))!.id).toBe(request.id);
    expect(await stored(request.id)).toMatchObject({ target: 'machine', machine_id: office.machine.id, lease_until: null });
    expect((await machines()).find((m) => m.id === office.machine.id)).toMatchObject({ running_count: 0, capacity: 1, last_seen_at: now.toISOString() });
    // 期限が無いので、何分たっても「知らせが無い」は入らない。
    now = at(120);
    expect((await events()).events).toEqual([]);
  });

  it('生きている知らせは、そのパソコンの動いている依頼の期限だけを 15 分先へ延ばし、件数と上限を書く', async () => {
    const mine = await create(), queued = await create(home.machine.id);
    await claim(office);
    now = at(10);
    const heartbeat = (body: unknown, secret = office.secret) => machine('heartbeat', body, secret);
    let response = await heartbeat({ ids: [mine.id, queued.id, crypto.randomUUID()], running: 1, capacity: 3 });
    expect(response.status).toBe(200); expect(await response.json()).toEqual({ extended: 1 });
    expect(await stored(mine.id)).toMatchObject({ lease_until: at(25).toISOString() });
    expect(await stored(queued.id)).toMatchObject({ status: 'queued', lease_until: null });
    expect((await machines()).find((m) => m.id === office.machine.id)).toMatchObject({ running_count: 1, capacity: 3, last_seen_at: at(10).toISOString() });
    // ほかのパソコン・他人のパソコンからは延ばせない。
    now = at(11);
    response = await heartbeat({ ids: [mine.id], running: 0, capacity: 1 }, home.secret);
    expect(await response.json()).toEqual({ extended: 0 });
    response = await heartbeat({ ids: [mine.id], running: 0, capacity: 1 }, otherPc.secret);
    expect(await response.json()).toEqual({ extended: 0 });
    expect(await stored(mine.id)).toMatchObject({ lease_until: at(25).toISOString() });
    // 体の形が違えば 400。空の並びはよい（動かしているものが無い知らせ）。
    for (const body of [{}, { ids: [mine.id] }, { ids: mine.id, running: 1 }, { ids: ['x'], running: 1 }, { ids: [mine.id], running: -1 },
      { ids: [mine.id], running: 1.5 }, { ids: Array.from({ length: 21 }, () => crypto.randomUUID()), running: 1 }, null]) {
      expect((await heartbeat(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await (await heartbeat({ ids: [], running: 0 })).json()).toEqual({ extended: 0 });
    // 鍵が無ければ 401。
    expect((await machine('heartbeat', { ids: [], running: 0 }, 'xbm_' + 'a'.repeat(43))).status).toBe(401);
  });

  it('期限（15 分）が過ぎた動いている依頼は、知らせ箱を読むときに「知らせが無い」が 1 件だけ入る。自動では回し直さない', async () => {
    const request = await create();
    await claim(office);
    now = at(14);
    expect((await events()).events).toEqual([]);
    now = at(16);
    const page = await events();
    expect(page.events).toHaveLength(1);
    expect(page.events[0]).toMatchObject({ request_id: request.id, goal_id: goal.id, goal_title: '速く回すゴール', machine_name: '事務所PC', kind: 'stale',
      created_at: at(16).toISOString(), read_at: null });
    expect(page.events[0]!.summary).toContain('パソコン「事務所PC」から 15 分以上知らせがありません');
    expect(page.events[0]!.summary).toContain('自動で回し直してはいません');
    // 2 回目は増えない。依頼は動いているまま（回し直していない）。
    now = at(30);
    expect((await events()).events).toHaveLength(1);
    expect(await stored(request.id)).toMatchObject({ status: 'running', machine_id: office.machine.id });
    // また知らせが来たら印が外れ、また途切れたらもう 1 件入る。
    await machine('heartbeat', { ids: [request.id], running: 1, capacity: 2 }, office.secret);
    expect(await stored(request.id)).toMatchObject({ stale_notified_at: null, lease_until: at(45).toISOString() });
    now = at(46);
    expect((await events()).events.map((e) => e.kind)).toEqual(['stale', 'stale']);
    // 終わった依頼は入らない。
    await machine(`requests/${request.id}/finish`, { status: 'done', result: '終わり', claude_session_id: '22222222-2222-4222-8222-222222222222', error: null }, office.secret);
    now = at(90);
    expect((await events()).events.map((e) => e.kind)).toEqual(['stale', 'stale', 'done']);
  });

  it('MCP: machine を省くと「どれでも」、名前か ID なら名指し。動かせるパソコンが無ければ断る', async () => {
    const any = (await value('create_claude_request', { goal_id: goal.id, text: 'どれでも', model: 'sonnet' })).request;
    expect(any).toMatchObject({ target: 'any', status: 'queued' });
    const named = (await value('create_claude_request', { goal_id: goal.id, machine: '事務所PC', text: '名指し', model: 'sonnet' })).request;
    expect(named).toMatchObject({ target: 'machine', machine_id: office.machine.id });
    const listedTool = await value('list_claude_requests', { goal_id: goal.id });
    expect(listedTool.requests.map((r: { machine_name: string }) => r.machine_name).sort()).toEqual(['事務所PC', anyMachineLabel].sort());
    const pcs = (await value('list_machines')).machines;
    expect(pcs[0]).toMatchObject({ running_count: 0, capacity: 1 });
    expect((await tool('create_claude_request', { goal_id: goal.id, machine: 'ない PC', text: '', model: 'sonnet' })).result.isError).toBe(true);
    for (const pc of [home, office]) expect((await api(`machines/${pc.machine.id}`, 'PATCH', { paused: true })).status).toBe(204);
    const refused = await tool('create_claude_request', { goal_id: goal.id, text: '', model: 'sonnet' });
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0].text).toContain('動かせるパソコンがありません');
    expect((await api(`goals/${goal.id}/claude-requests`, 'POST', { machine_id: anyMachineValue, text: '', model: 'sonnet' })).status).toBe(400);
  });

  it('止めたパソコンは「どれでも」を取らない。止めていないパソコンが取る', async () => {
    expect((await api(`machines/${home.machine.id}`, 'PATCH', { paused: true })).status).toBe(204);
    const request = await create();
    expect(request.machine_id).toBe(office.machine.id);
    expect(await claim(home)).toBeNull();
    expect((await claim(office))!.id).toBe(request.id);
  });
});

describe('受け取り役が送る件数と上限の読み方', () => {
  it('running が 0〜99 の整数のときだけ読み、capacity は 1〜3 の整数でなければ 1', () => {
    expect(readLoad({})).toBeNull();
    expect(readLoad(null)).toBeNull();
    expect(readLoad({ running: '1' })).toBeNull();
    expect(readLoad({ running: -1 })).toBeNull();
    expect(readLoad({ running: 100 })).toBeNull();
    expect(readLoad({ running: 0 })).toEqual({ running: 0, capacity: 1 });
    expect(readLoad({ running: 2, capacity: 3 })).toEqual({ running: 2, capacity: 3 });
    expect(readLoad({ running: 2, capacity: 4 })).toEqual({ running: 2, capacity: 1 });
    expect(readLoad({ running: 2, capacity: 1.5 })).toEqual({ running: 2, capacity: 1 });
  });
});

describe('0016 は今ある依頼とパソコンをそのまま残して、列と索引を足す', () => {
  it('今ある依頼は名指し（machine）・期限なし、パソコンは件数 0・上限 1。決まりの外の値は断る', () => {
    const fixture = sqliteStores(migrationFiles.filter((name) => name < '0016'));
    try {
      const run = (sql: string, ...values: (string | number | null)[]) => fixture.sqlite.prepare(sql).run(...values);
      const now = '2026-12-17T00:00:00.000Z';
      run("INSERT INTO users (id, email, password_hash, password_salt, password_iterations, created_at) VALUES ('owner', 'o@example.com', '', '', 100000, ?)", now);
      run("INSERT INTO goals (id, user_id, parent_id, title, created_at, updated_at) VALUES ('goal', 'owner', NULL, 'ゴール', ?, ?)", now, now);
      run("INSERT INTO machines (id, user_id, name, key_hash, created_at) VALUES ('pc', 'owner', 'PC', ?, ?)", 'a'.repeat(64), now);
      run("INSERT INTO claude_requests (id, user_id, goal_id, machine_id, requested_by, status, created_at, updated_at) VALUES ('r', 'owner', 'goal', 'pc', '本人', 'running', ?, ?)", now, now);
      applyMigration(fixture.sqlite, '0016_any_machine.sql');
      expect(fixture.sqlite.prepare("SELECT target, lease_until, stale_notified_at, status FROM claude_requests WHERE id = 'r'").get())
        .toEqual({ target: 'machine', lease_until: null, stale_notified_at: null, status: 'running' });
      expect(fixture.sqlite.prepare("SELECT running_count, capacity FROM machines WHERE id = 'pc'").get()).toEqual({ running_count: 0, capacity: 1 });
      expect(() => run("UPDATE claude_requests SET target = 'other' WHERE id = 'r'")).toThrow('CHECK');
      for (const [column, bad] of [['capacity', 0], ['capacity', 4], ['running_count', -1], ['running_count', 100]] as const) {
        expect(() => run(`UPDATE machines SET ${column} = ? WHERE id = 'pc'`, bad), `${column}=${bad}`).toThrow('CHECK');
      }
      expect(fixture.sqlite.prepare('PRAGMA index_info(idx_claude_requests_user_status_created)').all().map((r) => r.name)).toEqual(['user_id', 'status', 'created_at']);
    } finally { fixture.close(); }
  });
});
