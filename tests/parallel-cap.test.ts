import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { createSession } from '../src/server/session';
import { createMemoryStores } from '../src/server/stores/memory';
import type { Stores } from '../src/server/stores/types';
import { accountRunningCap, anyMachineValue, legacyRunningMinutes, type ClaimedRequest, type ClaudeRequest, type CreatedMachine } from '../src/shared/claude-requests';
import type { Goal } from '../src/shared/goals';
import { sqliteStores } from './today-sqlite';

// 段 3「並べて動かす」のサーバー側: アカウント全体で同時に動く依頼は 3 件まで。
// 数えるのは期限が生きている依頼と、期限の無い（古い受け取り役が取った）依頼のうち取ってから 60 分以内の物。
// 本番には触れず、メモリーと SQLite（D1 と同じ SQL）で確かめる。
const origin = 'https://xandurbolte.example';
describe.each(['memory', 'D1 SQL'] as const)('アカウント全体の上限 (%s)', (kind) => {
  let stores: Stores, app: ReturnType<typeof createApp>, fixture: ReturnType<typeof sqliteStores> | undefined;
  let ownerCookie: string, otherCookie: string, home: CreatedMachine, office: CreatedMachine, otherPc: CreatedMachine;
  let goal: Goal, otherGoal: Goal, now: Date;
  const at = (minutes: number) => new Date(Date.parse('2026-12-17T06:00:00.000Z') + minutes * 60000);
  function api(path: string, method = 'GET', body?: unknown, cookie = ownerCookie) {
    return app.request(`${origin}/api/${path}`, { method, headers: { Cookie: cookie, Origin: origin,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  function machine(path: string, body: unknown, secret: string) {
    return app.request(`${origin}/api/machine/${path}`, { method: 'POST', headers: {
      Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  }
  async function create(machineId: string = anyMachineValue, cookie = ownerCookie, goalId = goal.id): Promise<ClaudeRequest> {
    const response = await api(`goals/${goalId}/claude-requests`, 'POST', { machine_id: machineId, text: '作業', model: 'sonnet' }, cookie);
    expect(response.status).toBe(201); return (await response.json()).request;
  }
  async function claim(pc: CreatedMachine, body: unknown = { running: 0, capacity: 3 }): Promise<ClaimedRequest | null> {
    const response = await machine('claim', body, pc.secret);
    if (response.status === 204) return null;
    expect(response.status).toBe(200); return response.json();
  }
  async function finish(pc: CreatedMachine, id: string) {
    const response = await machine(`requests/${id}/finish`, { status: 'done', result: '終わり', claude_session_id: 's-1', error: null }, pc.secret);
    expect(response.status).toBe(204);
  }
  async function stored(id: string) { return (await stores.claudeRequests.findVisible('owner', id))!; }
  beforeEach(async () => {
    now = at(0);
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    app = createApp({ stores, now: () => now });
    for (const id of ['owner', 'other']) await stores.users.create({ id, email: `${id}@example.com`, password_hash: '', password_salt: '', password_iterations: 100000, created_at: now.toISOString() });
    ownerCookie = `xb_session=${await createSession(stores.sessions, 'owner', now)}`;
    otherCookie = `xb_session=${await createSession(stores.sessions, 'other', now)}`;
    home = await (await api('machines', 'POST', { name: '自宅PC' })).json();
    office = await (await api('machines', 'POST', { name: '事務所PC' })).json();
    otherPc = await (await api('machines', 'POST', { name: '他人のPC' }, otherCookie)).json();
    goal = (await (await api('goals', 'POST', { title: '並べるゴール', parent_id: null })).json()).goal;
    otherGoal = (await (await api('goals', 'POST', { title: '他人のゴール', parent_id: null }, otherCookie)).json()).goal;
  });
  afterEach(() => fixture?.close());

  it('3 件動いていたら、名指しでも 4 件目は取らない。1 件終われば取る', async () => {
    expect(accountRunningCap).toBe(3);
    const ids = [];
    for (let i = 0; i < 3; i++) {
      ids.push((await create(office.machine.id)).id);
      expect((await claim(office, { running: i, capacity: 3 }))?.id).toBe(ids[i]);
    }
    const fourth = await create(home.machine.id);
    expect(await claim(home)).toBeNull();
    expect((await stored(fourth.id)).status).toBe('queued');
    await finish(office, ids[0]!);
    expect((await claim(home))?.id).toBe(fourth.id);
    expect(await claim(home, { running: 1, capacity: 3 })).toBeNull();
  });

  it('期限が切れた依頼は数えない（落ちたパソコンの件で詰まらない）。生きている知らせが来ていれば数える', async () => {
    const ids = [];
    for (let i = 0; i < 3; i++) {
      ids.push((await create(office.machine.id)).id);
      await claim(office, { running: i, capacity: 3 });
    }
    const next = await create(home.machine.id);
    now = at(10);
    const beat = await machine('heartbeat', { ids, running: 3, capacity: 3 }, office.secret);
    expect(beat.status).toBe(200);
    now = at(20);
    expect(await claim(home)).toBeNull();
    // 最後の知らせ（10 分）から 15 分を過ぎた 26 分には、3 件とも期限切れになり数えない（状態は running のまま）。
    now = at(26);
    expect((await claim(home))?.id).toBe(next.id);
    expect((await stored(ids[0]!)).status).toBe('running');
  });

  it(`期限の無い依頼（古い受け取り役）は取ってから ${legacyRunningMinutes} 分だけ数える`, async () => {
    for (let i = 0; i < 3; i++) {
      await create(office.machine.id);
      expect(await claim(office, {})).not.toBeNull();
    }
    const next = await create(home.machine.id);
    now = at(legacyRunningMinutes - 1);
    expect(await claim(home)).toBeNull();
    now = at(legacyRunningMinutes + 1);
    expect((await claim(home))?.id).toBe(next.id);
  });

  it('ほかの人の動いている依頼は数えない', async () => {
    for (let i = 0; i < 3; i++) {
      await create(otherPc.machine.id, otherCookie, otherGoal.id);
      expect(await claim(otherPc, { running: i, capacity: 3 })).not.toBeNull();
    }
    const mine = await create(office.machine.id);
    expect((await claim(office))?.id).toBe(mine.id);
  });
});
