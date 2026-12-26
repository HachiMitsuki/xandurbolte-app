import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { createSession } from '../src/server/session';
import { createMemoryStores } from '../src/server/stores/memory';
import type { Stores } from '../src/server/stores/types';
import { anyMachineLabel, type CreatedMachine, type ClaudeRequest, type FinishRequest, type RequestOverview } from '../src/shared/claude-requests';
import type { CreatedApiKey } from '../src/shared/keys';
import type { Goal } from '../src/shared/goals';
import { sqliteStores } from './today-sqlite';

// 段 6「Duet の見回り」: get_request_overview は、知らせ箱のまだ読んでいない物の数・待っている依頼・動いている依頼・パソコンの様子を
// 1 回で返し、人に伝えることを attention の短い文にする。読んだ印は付けない。本番には触れず、メモリーと SQLite（D1 と同じ SQL）で確かめる。
const origin = 'https://xandurbolte.example';
describe.each(['memory', 'D1 SQL'] as const)('見回り get_request_overview (%s)', (kind) => {
  let stores: Stores, app: ReturnType<typeof createApp>, fixture: ReturnType<typeof sqliteStores> | undefined;
  let ownerCookie: string, otherCookie: string, office: CreatedMachine, home: CreatedMachine, key: CreatedApiKey, otherKey: CreatedApiKey;
  let goal: Goal, now: Date;
  const at = (iso: string) => { now = new Date(iso); };
  function api(path: string, method = 'GET', body?: unknown, cookie = ownerCookie) {
    return app.request(`${origin}/api/${path}`, { method, headers: { Cookie: cookie, Origin: origin,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  function machine(path: string, body: unknown, secret: string) {
    return app.request(`${origin}/api/machine/${path}`, { method: 'POST', headers: {
      Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  }
  async function create(text: string, machineId: string, cookie = ownerCookie, goalId = goal.id): Promise<ClaudeRequest> {
    const response = await api(`goals/${goalId}/claude-requests`, 'POST', { machine_id: machineId, text, model: 'sonnet', effort: 'low' }, cookie);
    expect(response.status).toBe(201); return (await response.json()).request;
  }
  async function claim(secret: string, load: unknown = { running: 0, capacity: 2 }) {
    const response = await machine('claim', load, secret); expect(response.status).toBe(200); return response.json();
  }
  async function finish(id: string, secret: string, data: Partial<FinishRequest> = {}) {
    expect((await machine(`requests/${id}/finish`, { status: 'done', result: '終えました。', claude_session_id: '44444444-4444-4444-8444-444444444444', error: null, ...data }, secret)).status).toBe(204);
  }
  async function call(name: string, args: Record<string, unknown> = {}, secret = key.secret) {
    const response = await app.request(`${origin}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    expect(response.status).toBe(200); return (await response.json()).result as { isError?: boolean; content: { text: string }[] };
  }
  async function rpc(name: string, args: Record<string, unknown>) {
    const response = await app.request(`${origin}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${key.secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    expect(response.status).toBe(200); return response.json() as Promise<{ error?: { code: number } }>;
  }
  async function overview(args: Record<string, unknown> = {}, secret = key.secret): Promise<RequestOverview> {
    const result = await call('get_request_overview', args, secret);
    expect(result.isError).toBeUndefined(); return JSON.parse(result.content[0]!.text);
  }
  beforeEach(async () => {
    at('2026-12-17T08:00:00.000Z');
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    app = createApp({ stores, now: () => now });
    for (const id of ['owner', 'other']) await stores.users.create({ id, email: `${id}@example.com`, password_hash: '', password_salt: '', password_iterations: 100000, created_at: now.toISOString() });
    ownerCookie = `xb_session=${await createSession(stores.sessions, 'owner', now)}`;
    otherCookie = `xb_session=${await createSession(stores.sessions, 'other', now)}`;
    // パソコンは作った順に並ぶので、時刻をずらして作る（同じ時刻だと ID の順になる）。
    at('2026-12-17T07:59:58.000Z'); office = await (await api('machines', 'POST', { name: '事務所PC' })).json();
    at('2026-12-17T07:59:59.000Z'); home = await (await api('machines', 'POST', { name: '自宅PC' })).json();
    at('2026-12-17T08:00:00.000Z');
    goal = (await (await api('goals', 'POST', { title: '見回りのゴール', parent_id: null })).json()).goal;
    key = await (await api('keys', 'POST', { name: 'claude duet' })).json();
    otherKey = await (await api('keys', 'POST', { name: '他人の AI' }, otherCookie)).json();
  });
  afterEach(() => fixture?.close());

  it('何も無ければ attention は空。パソコンは止めているか・最近見に来たかを返す', async () => {
    const result = await overview();
    expect(result).toEqual({ checked_at: now.toISOString(), attention: [], unread: { count: 0, more: false, by_kind: {} }, signing: [], running: [], queued: [],
      push: { devices: 0, failed_24h: 0, pending: 0 },
      machines: [
        { name: '事務所PC', paused: false, online: false, last_seen_minutes: null, running_count: 0, capacity: 1 },
        { name: '自宅PC', paused: false, online: false, last_seen_minutes: null, running_count: 0, capacity: 1 },
      ] });
  });

  it('まだ読んでいない知らせを種類ごとに数えて伝える。読んだ印は付けず、既読にすると消える', async () => {
    const a = await create('A', office.machine.id); await claim(office.secret); await finish(a.id, office.secret);
    const b = await create('B', office.machine.id); await claim(office.secret); await finish(b.id, office.secret, { result: 'どちら？\n【返事待ち】' });
    const c = await create('C', office.machine.id); await claim(office.secret); await finish(c.id, office.secret, { status: 'failed', result: '', error: '落ちた' });
    const first = await overview();
    expect(first.unread).toEqual({ count: 3, more: false, by_kind: { done: 1, waiting: 1, failed: 1 } });
    expect(first.attention).toEqual(['まだ伝えていない知らせ: 返事待ち 1 件・失敗 1 件・終わった 1 件。list_request_events で読んで伝え、last_seq を mark_request_events_read に渡す']);
    // 見回りは読んだ印を付けない（2 回呼んでも同じ）。
    expect((await overview()).unread.count).toBe(3);
    const page = JSON.parse((await call('list_request_events')).content[0]!.text);
    await call('mark_request_events_read', { up_to_seq: page.last_seq });
    expect(await overview()).toMatchObject({ attention: [], unread: { count: 0, by_kind: {} } });
  });

  it('待っている依頼が長く取られていなければ、行き先と理由を添えて伝える（止めている・見に来ていない・いっぱい）', async () => {
    await machine('heartbeat', { ids: [], running: 0, capacity: 1 }, office.secret);
    at('2026-12-17T07:59:30.000Z'); // 同じ時刻だと ID の順になるので、先に作る方を 30 秒前に
    const paused = await create('止めたPCへ', home.machine.id);
    expect((await api(`machines/${home.machine.id}`, 'PATCH', { paused: true })).status).toBeLessThan(300);
    at('2026-12-17T08:00:00.000Z');
    const busy = await create('いっぱいのPCへ', office.machine.id);
    at('2026-12-17T08:10:00.000Z');
    // 10 分では短い（既定 15 分）。queued_minutes で変えられる。
    expect((await overview()).attention).toEqual([]);
    expect((await overview({ queued_minutes: 5 })).queued.map((q) => [q.request_id, q.minutes, q.long])).toEqual([[paused.id, 10, true], [busy.id, 10, true]]);
    at('2026-12-17T08:20:00.000Z');
    await claim(office.secret, { running: 0, capacity: 1 }); // 事務所PC が「いっぱいのPCへ」を取る
    const waitingForOffice = await create('事務所PCへ 2 件目', office.machine.id);
    at('2026-12-17T08:40:00.000Z');
    await machine('heartbeat', { ids: [busy.id], running: 1, capacity: 1 }, office.secret);
    const result = await overview();
    expect(result.attention).toEqual([
      '「見回りのゴール」の依頼（自宅PC）が 40 分取られていません。自宅PCを止めています',
      '「見回りのゴール」の依頼（事務所PC）が 20 分取られていません。事務所PCは動かせる数がいっぱいです',
    ]);
    expect(result.queued).toEqual([
      { request_id: paused.id, goal_id: goal.id, goal_title: '見回りのゴール', machine_name: '自宅PC', is_reply: false, minutes: 40, long: true },
      { request_id: waitingForOffice.id, goal_id: goal.id, goal_title: '見回りのゴール', machine_name: '事務所PC', is_reply: false, minutes: 20, long: true },
    ]);
    expect(result.running).toEqual([{ request_id: busy.id, goal_id: goal.id, goal_title: '見回りのゴール', machine_name: '事務所PC', model: 'sonnet', effort: 'low', minutes: 20, alive: true }]);
    expect(result.machines).toEqual([
      { name: '事務所PC', paused: false, online: true, last_seen_minutes: 0, running_count: 1, capacity: 1 },
      { name: '自宅PC', paused: true, online: false, last_seen_minutes: null, running_count: 0, capacity: 1 },
    ]);
    // 上限を書いていない受け取り役（capacity 3＝3 件以上・上限なし。0.3.0 から）は、何件動かしていても「いっぱい」と言わない（2026-12-18）。
    await machine('heartbeat', { ids: [busy.id], running: 5, capacity: 3 }, office.secret);
    const unlimited = await overview();
    expect(unlimited.attention).toContain('「見回りのゴール」の依頼（事務所PC）が 20 分取られていません');
    expect(unlimited.attention.join('\n')).not.toContain('いっぱい');
    await machine('heartbeat', { ids: [busy.id], running: 1, capacity: 1 }, office.secret);
    // パソコンが見に来なくなったら、その理由になる。
    at('2026-12-17T09:00:00.000Z');
    // 動いている依頼の期限（08:40 の知らせから 15 分）も切れるので、知らせ箱に stale が入り、先頭はその知らせになる。
    const later = await overview();
    expect(later.attention[0]).toContain('パソコンから知らせが無い 1 件');
    expect(later.attention).toContain('「見回りのゴール」の依頼（事務所PC）が 40 分取られていません。事務所PCが 20 分見に来ていません（電源・受け取り役を確かめる）');
  });

  it('期限が切れた動いている依頼は stale として知らせ箱に入れ（1 回だけ）、alive が false になる', async () => {
    const request = await create('長い作業', office.machine.id); await claim(office.secret, { running: 0, capacity: 2 });
    at('2026-12-17T08:16:00.000Z');
    const result = await overview();
    expect(result.running).toMatchObject([{ request_id: request.id, minutes: 16, alive: false }]);
    expect(result.unread.by_kind).toEqual({ stale: 1 });
    expect(result.attention[0]).toContain('パソコンから知らせが無い 1 件');
    expect((await overview()).unread.by_kind).toEqual({ stale: 1 });
  });

  it('「どれでも」の依頼は「どれでも」と出し、動いているパソコンが無ければそう伝える。返事の待ちは「返事」', async () => {
    const response = await api(`goals/${goal.id}/claude-requests`, 'POST', { machine_id: 'any', text: 'どこでも', model: 'haiku' });
    expect(response.status).toBe(201);
    const any: ClaudeRequest = (await response.json()).request;
    at('2026-12-17T08:01:00.000Z');
    const reply = await create('返事の元', home.machine.id); await claim(home.secret); await finish(reply.id, home.secret);
    expect((await api(`claude-requests/${reply.id}/reply`, 'POST', { text: '続けて' })).status).toBe(200);
    at('2026-12-17T08:31:00.000Z');
    const result = await overview();
    expect(result.queued.map((q) => [q.request_id, q.machine_name, q.is_reply])).toEqual([[any.id, anyMachineLabel, false], [reply.id, '自宅PC', true]]);
    expect(result.attention.slice(1)).toEqual([
      '「見回りのゴール」の依頼（どのパソコンでもよい）が 31 分取られていません。動いているパソコンがありません',
      '「見回りのゴール」の返事（自宅PC）が 30 分取られていません。自宅PCが 30 分見に来ていません（電源・受け取り役を確かめる）',
    ]);
  });

  it('他人の依頼・パソコン・知らせは見えない。形の違う引数は断る', async () => {
    const otherPc: CreatedMachine = await (await api('machines', 'POST', { name: '他人のPC' }, otherCookie)).json();
    const otherGoal: Goal = (await (await api('goals', 'POST', { title: '他人のゴール', parent_id: null }, otherCookie)).json()).goal;
    await create('他人の依頼', otherPc.machine.id, otherCookie, otherGoal.id);
    at('2026-12-17T09:00:00.000Z');
    const mine = await overview();
    expect(mine.queued).toEqual([]);
    expect(mine.machines.map((m) => m.name)).toEqual(['事務所PC', '自宅PC']);
    expect((await overview({}, otherKey.secret)).queued.map((q) => q.goal_title)).toEqual(['他人のゴール']);
    for (const bad of [{ queued_minutes: 0 }, { queued_minutes: 1441 }, { queued_minutes: '15' }, { extra: true }]) {
      expect((await rpc('get_request_overview', bad)).error, JSON.stringify(bad)).toMatchObject({ code: -32602 });
    }
  });
});
