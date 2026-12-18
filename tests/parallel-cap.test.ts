import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { createSession } from '../src/server/session';
import { createMemoryStores } from '../src/server/stores/memory';
import type { Stores } from '../src/server/stores/types';
import * as shared from '../src/shared/claude-requests';
import { anyMachineValue, type ClaimedRequest, type ClaudeRequest, type CreatedMachine } from '../src/shared/claude-requests';
import type { Goal } from '../src/shared/goals';
import { sqliteStores } from './today-sqlite';

// 段 3「並べて動かす」のサーバー側。アカウント全体で同時に動く依頼の上限（3 件）は 2026-12-18 に外した
// （ゴール faf31a28-231f-4a28-ab19-f122cf821ae2・はちみつきさんの決定「使用量やパソコンの重さは考えなくてよい」）。
// 何件動いていても、名指しの依頼も「どれでも」の依頼も取れることを確かめる。「どれでも」の譲り合いは any-machine.test.ts。
// 本番には触れず、メモリーと SQLite（D1 と同じ SQL）で確かめる。
const origin = 'https://xandurbolte.example';
describe.each(['memory', 'D1 SQL'] as const)('アカウント全体の上限なし (%s)', (kind) => {
  let stores: Stores, app: ReturnType<typeof createApp>, fixture: ReturnType<typeof sqliteStores> | undefined;
  let ownerCookie: string, home: CreatedMachine, office: CreatedMachine;
  let goal: Goal, now: Date;
  const at = (minutes: number) => new Date(Date.parse('2026-12-18T06:00:00.000Z') + minutes * 60000);
  function api(path: string, method = 'GET', body?: unknown, cookie = ownerCookie) {
    return app.request(`${origin}/api/${path}`, { method, headers: { Cookie: cookie, Origin: origin,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  function machine(path: string, body: unknown, secret: string) {
    return app.request(`${origin}/api/machine/${path}`, { method: 'POST', headers: {
      Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  }
  async function create(machineId: string = anyMachineValue): Promise<ClaudeRequest> {
    const response = await api(`goals/${goal.id}/claude-requests`, 'POST', { machine_id: machineId, text: '作業', model: 'sonnet' });
    expect(response.status).toBe(201); return (await response.json()).request;
  }
  async function claim(pc: CreatedMachine, body: unknown = { running: 0, capacity: 3 }): Promise<ClaimedRequest | null> {
    const response = await machine('claim', body, pc.secret);
    if (response.status === 204) return null;
    expect(response.status).toBe(200); return response.json();
  }
  async function stored(id: string) { return (await stores.claudeRequests.findVisible('owner', id))!; }
  beforeEach(async () => {
    now = at(0);
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    app = createApp({ stores, now: () => now });
    await stores.users.create({ id: 'owner', email: 'owner@example.com', password_hash: '', password_salt: '', password_iterations: 100000, created_at: now.toISOString() });
    ownerCookie = `xb_session=${await createSession(stores.sessions, 'owner', now)}`;
    home = await (await api('machines', 'POST', { name: '自宅PC' })).json();
    office = await (await api('machines', 'POST', { name: '事務所PC' })).json();
    goal = (await (await api('goals', 'POST', { title: '並べるゴール', parent_id: null })).json()).goal;
  });
  afterEach(() => fixture?.close());

  it('上限の値はもう無い（段 3 の accountRunningCap・legacyRunningMinutes を消した）', () => {
    expect('accountRunningCap' in shared).toBe(false);
    expect('legacyRunningMinutes' in shared).toBe(false);
    expect(shared.unlimitedCapacity).toBe(3);
  });

  it('1 台で 5 件動いていても、名指しの 6 件目を取る（同じリポジトリでも依頼ごとの作業用フォルダで並べる）', async () => {
    const ids = [];
    for (let i = 0; i < 6; i++) {
      ids.push((await create(office.machine.id)).id);
      expect((await claim(office, { running: i, capacity: 3 }))?.id).toBe(ids[i]);
    }
    for (const id of ids) expect((await stored(id)).status).toBe('running');
  });

  it('2 台あわせて 3 件を超えても取る（ほかのパソコンの件数で止めない）', async () => {
    for (let i = 0; i < 3; i++) {
      await create(office.machine.id);
      expect(await claim(office, { running: i, capacity: 3 })).not.toBeNull();
    }
    const mine = await create(home.machine.id);
    expect((await claim(home))?.id).toBe(mine.id);
    const another = await create(home.machine.id);
    expect((await claim(home, { running: 1, capacity: 3 }))?.id).toBe(another.id);
  });

  it('古い受け取り役（件数を送らない）が取った依頼が残っていても止めない', async () => {
    for (let i = 0; i < 4; i++) {
      await create(office.machine.id);
      expect(await claim(office, {})).not.toBeNull();
    }
    now = at(10);
    const next = await create(home.machine.id);
    expect((await claim(home))?.id).toBe(next.id);
  });

  it('「どれでも」の依頼も、全体で何件動いていても空いたパソコンが取る', async () => {
    for (let i = 0; i < 4; i++) {
      await create(office.machine.id);
      expect(await claim(office, { running: i, capacity: 3 })).not.toBeNull();
    }
    const any = await create();
    expect((await claim(home))?.id).toBe(any.id);
  });
});
