import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/app';
import { createMemoryStores } from '../src/server/stores/memory';
import { createSession } from '../src/server/session';
import type { Stores } from '../src/server/stores/types';
import type { Goal } from '../src/shared/goals';
import type { TodayTodo } from '../src/shared/today';
import { sqliteStores } from './today-sqlite';

const origin = 'https://xandurbolte.example';
describe.each(['memory', 'D1 SQL'] as const)('今日のToDo API (%s)', (kind) => {
  let stores: Stores;
  let app: ReturnType<typeof createApp>;
  let ownerCookie: string;
  let otherCookie: string;
  let now: Date;
  let close: (() => void) | undefined;
  beforeEach(async () => {
    now = new Date('2026-11-02T00:00:00.000Z');
    if (kind === 'memory') stores = createMemoryStores();
    else { const fixture = sqliteStores(); stores = fixture.stores; close = fixture.close; }
    app = createApp({ stores, now: () => now });
    for (const id of ['owner', 'other']) await stores.users.create({
      id, email: `${id}@example.com`, password_hash: '', password_salt: '', password_iterations: 100000, created_at: now.toISOString(),
    });
    ownerCookie = `xb_session=${await createSession(stores.sessions, 'owner', now)}`;
    otherCookie = `xb_session=${await createSession(stores.sessions, 'other', now)}`;
  });
  afterEach(() => { vi.restoreAllMocks(); close?.(); });
  function request(path: string, method = 'GET', body?: unknown, cookie = ownerCookie, headers: Record<string, string> = {}) {
    return app.request(`${origin}/api/${path}`, {
      method, headers: { Cookie: cookie, Origin: origin, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  async function create(title = 'ゴール', parent_id: string | null = null, cookie = ownerCookie): Promise<Goal> {
    const response = await request('goals', 'POST', { title, parent_id }, cookie);
    expect(response.status).toBe(201);
    return (await response.json()).goal;
  }
  const add = (goal_id: string, cookie = ownerCookie) => request('today', 'POST', { goal_id }, cookie);
  async function list(cookie = ownerCookie): Promise<TodayTodo[]> {
    const response = await request('today', 'GET', undefined, cookie);
    expect(response.status).toBe(200);
    return (await response.json()).todos;
  }

  it('追加は201、重複は200で日時・並びを変えず、日をまたいでも1行', async () => {
    const goal = await create('一歩');
    await request(`goals/${goal.id}`, 'PATCH', { status: 'doing', due_date: '2026-11-10' });
    expect((await add(goal.id)).status).toBe(201);
    const rows = await list();
    expect(rows).toEqual([{ goal_id: goal.id, sort_order: 0, added_at: now.toISOString(), title: '一歩', parent_id: null, status: 'doing', due_date: '2026-11-10', completed_at: null,
      team_id: null, team_name: null }]);
    now = new Date('2026-11-03T12:00:00.000Z');
    app = createApp({ stores, now: () => now });
    expect((await add(goal.id)).status).toBe(200);
    expect(await list()).toEqual(rows);
  });

  it('他人のゴールは追加・解除・並べ替えが404、他人のToDoは見えない', async () => {
    const own = await create('自分');
    const other = await create('他人', null, otherCookie);
    await add(own.id);
    await add(other.id, otherCookie);
    expect((await add(other.id)).status).toBe(404);
    expect((await request(`today/${other.id}`, 'DELETE')).status).toBe(404);
    expect((await request('today/move', 'POST', { goal_id: other.id, index: 0 })).status).toBe(404);
    expect((await list()).map((row) => row.goal_id)).toEqual([own.id]);
    expect((await list(otherCookie)).map((row) => row.goal_id)).toEqual([other.id]);
  });

  it('解除は204、未登録・2回目は404、ゴールは残り再追加は最後', async () => {
    const first = await create();
    const last = await create();
    expect((await request(`today/${first.id}`, 'DELETE')).status).toBe(404);
    await add(first.id); await add(last.id);
    expect((await request(`today/${first.id}`, 'DELETE')).status).toBe(204);
    expect((await request(`today/${first.id}`, 'DELETE')).status).toBe(404);
    expect((await request(`goals/${first.id}`)).status).toBe(200);
    expect((await add(first.id)).status).toBe(201);
    expect((await list()).map((row) => row.goal_id)).toEqual([last.id, first.id]);
  });

  it('削除したゴール・先祖の下は一覧から消え、全操作が404', async () => {
    const root = await create('親');
    const child = await create('子', root.id);
    const grandchild = await create('孫', child.id);
    for (const goal of [root, child, grandchild]) await add(goal.id);
    await request(`goals/${root.id}`, 'DELETE');
    expect(await list()).toEqual([]);
    for (const goal of [root, child, grandchild]) {
      expect((await add(goal.id)).status).toBe(404);
      expect((await request(`today/${goal.id}`, 'DELETE')).status).toBe(404);
      expect((await request('today/move', 'POST', { goal_id: goal.id, index: 0 })).status).toBe(404);
    }
  });

  it('見える行だけで並べ替え、完了行を含めて位置を数え、ユーザー間で並びを混ぜない', async () => {
    const a = await create('A'); const hidden = await create('消す'); const b = await create('B'); const c = await create('C');
    for (const goal of [a, hidden, b, c]) await add(goal.id);
    await request(`goals/${hidden.id}`, 'DELETE');
    await request(`goals/${b.id}`, 'PATCH', { completed: true });
    const other = await create('他人', null, otherCookie); await add(other.id, otherCookie);
    const beforeOther = await list(otherCookie);
    expect((await request('today/move', 'POST', { goal_id: c.id, index: 0 })).status).toBe(200);
    expect((await list()).map((row) => [row.title, row.sort_order])).toEqual([['C', 0], ['A', 1], ['B', 2]]);
    expect((await request('today/move', 'POST', { goal_id: c.id, index: 2 })).status).toBe(200);
    expect((await list()).map((row) => row.title)).toEqual(['A', 'B', 'C']);
    expect(await list(otherCookie)).toEqual(beforeOther);
    expect((await request('today/move', 'POST', { goal_id: a.id, index: 3 })).status).toBe(400);
  });

  it('ToDoの親の下で作った子だけを最後に追加し、既存の子は追加しない', async () => {
    const parent = await create('親'); const existing = await create('既存の子', parent.id);
    const plain = await create('登録なし'); const last = await create('最後');
    await add(parent.id); await add(last.id);
    const child = await create('新しい子', parent.id);
    const excluded = await create('登録なしの子', plain.id);
    expect((await list()).map((row) => row.goal_id)).toEqual([parent.id, last.id, child.id]);
    expect((await list()).some((row) => [existing.id, excluded.id].includes(row.goal_id))).toBe(false);
    expect((await list())[2]).toMatchObject({ parent_id: parent.id, sort_order: 2, added_at: now.toISOString() });
    const grandchild = await create('孫', child.id);
    expect((await list()).at(-1)?.goal_id).toBe(grandchild.id);
    await request(`today/${parent.id}`, 'DELETE');
    const afterRemoval = await create('解除後の子', parent.id);
    expect((await list()).some((row) => row.goal_id === afterRemoval.id)).toBe(false);
  });

  it('並べ替えで一覧を1回だけ読み、保存した並びを全項目付きで返す', async () => {
    const first = await create('先頭'); const second = await create('末尾');
    await add(first.id); await add(second.id);
    const before = await list();
    const read = vi.spyOn(stores.todayTodos, 'listVisible');
    const response = await request('today/move', 'POST', { goal_id: second.id, index: 0 });
    expect(response.status).toBe(200);
    const returned = (await response.json()).todos;
    expect(read).toHaveBeenCalledTimes(1);
    expect(returned).toEqual([{ ...before[1], sort_order: 0 }, { ...before[0], sort_order: 1 }]);
    expect(await list()).toEqual(returned);
  });

  it('完了で登録を消さず、取消で並びと追加日時を維持', async () => {
    const goal = await create(); await add(goal.id);
    const original = (await list())[0]!;
    await request(`goals/${goal.id}`, 'PATCH', { completed: true });
    expect((await list())[0]).toEqual({ ...original, completed_at: now.toISOString() });
    await request(`goals/${goal.id}`, 'PATCH', { completed: false });
    expect((await list())[0]).toEqual(original);
  });

  it('すべての窓口で未ログイン・期限切れは401', async () => {
    const expired = `xb_session=${await createSession(stores.sessions, 'owner', new Date('2026-09-01T00:00:00Z'))}`;
    for (const cookie of ['', expired]) for (const [path, method, body] of [
      ['today', 'GET', undefined], ['today', 'POST', { goal_id: 'id' }],
      ['today/id', 'DELETE', undefined], ['today/move', 'POST', { goal_id: 'id', index: 0 }],
    ] as const) expect((await request(path, method, body, cookie)).status).toBe(401);
  });

  it('よそのページからのPOST・DELETEは403、JSON以外は415', async () => {
    const goal = await create(); await add(goal.id);
    for (const [path, method, body] of [
      ['today', 'POST', { goal_id: goal.id }], ['today/move', 'POST', { goal_id: goal.id, index: 0 }],
      [`today/${goal.id}`, 'DELETE', undefined],
    ] as const) for (const Origin of ['https://other.example', 'null']) {
      expect((await request(path, method, body, ownerCookie, { Origin })).status).toBe(403);
    }
    for (const [path, method] of [['today', 'POST'], ['today/move', 'POST'], [`today/${goal.id}`, 'DELETE']] as const) {
      expect((await request(path, method, {}, ownerCookie, { 'Content-Type': 'text/plain' })).status).toBe(415);
    }
    expect((await request(`today/${goal.id}`, 'DELETE', undefined, ownerCookie, { 'Content-Type': 'text/plain' })).status).toBe(204);
  });

  it('不正な入力は400、未登録・存在しないゴールは404', async () => {
    for (const body of [null, {}, { goal_id: '' }, { goal_id: 1 }]) expect((await request('today', 'POST', body)).status).toBe(400);
    const goal = await create();
    expect((await add('missing')).status).toBe(404);
    expect((await request('today/move', 'POST', { goal_id: goal.id, index: 0 })).status).toBe(404);
    await add(goal.id);
    for (const index of [-1, 0.5, '0', null, Number.MAX_SAFE_INTEGER + 1]) {
      expect((await request('today/move', 'POST', { goal_id: goal.id, index })).status).toBe(400);
    }
    const malformed = await app.request(`${origin}/api/today`, { method: 'POST', headers: { Cookie: ownerCookie, 'Content-Type': 'application/json' }, body: '{' });
    expect(malformed.status).toBe(400);
  });
});
