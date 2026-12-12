import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { createMemoryStores } from '../src/server/stores/memory';
import { createSession } from '../src/server/session';
import type { Goal, GoalComment, GoalSummary } from '../src/shared/goals';

const origin = 'https://xandurbolte.example';
describe('ゴールAPI', () => {
  let stores: ReturnType<typeof createMemoryStores>;
  let app: ReturnType<typeof createApp>;
  let ownerCookie: string;
  let otherCookie: string;
  const now = new Date('2026-11-02T00:00:00.000Z');

  beforeEach(async () => {
    stores = createMemoryStores();
    app = createApp({ stores, now: () => now });
    for (const id of ['owner', 'other']) {
      await stores.users.create({ id, email: `${id}@example.com`, password_hash: '', password_salt: '', password_iterations: 100000, created_at: now.toISOString() });
    }
    ownerCookie = `xb_session=${await createSession(stores.sessions, 'owner', now)}`;
    otherCookie = `xb_session=${await createSession(stores.sessions, 'other', now)}`;
  });

  function request(path: string, method = 'GET', body?: unknown, cookie = ownerCookie, headers: Record<string, string> = {}) {
    return app.request(`${origin}/api/${path}`, {
      method, headers: { Cookie: cookie, Origin: origin, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  async function create(title = 'ゴール', parent_id: string | null = null, cookie = ownerCookie): Promise<Goal> {
    const response = await request('goals', 'POST', { title, parent_id }, cookie);
    expect(response.status).toBe(201);
    return (await response.json() as { goal: Goal }).goal;
  }
  async function list(): Promise<GoalSummary[]> { return (await (await request('goals')).json()).goals; }

  it('作成・一覧・取得・更新・完了と取消・削除', async () => {
    const goal = await create('  名前  ');
    expect(goal.title).toBe('名前');
    expect(goal.id).toMatch(/^[\da-f-]{36}$/);
    expect(goal.sort_order).toBe(0);
    expect((await create()).sort_order).toBe(1);
    expect((await list())[0]).not.toHaveProperty('body');
    const response = await request(`goals/${goal.id}`, 'PATCH', { ideal: '理想', body: '# 本文', status: 'doing', due_date: '2028-02-29', completed: true });
    expect(response.status).toBe(200);
    expect((await response.json()).goal).toMatchObject({ ideal: '理想', body: '# 本文', status: 'doing', due_date: '2028-02-29', completed_at: now.toISOString() });
    const cleared = await request(`goals/${goal.id}`, 'PATCH', { completed: false, due_date: null });
    expect((await cleared.json()).goal).toMatchObject({ completed_at: null, due_date: null, status: 'doing' });
    expect((await request(`goals/${goal.id}`, 'DELETE')).status).toBe(204);
    expect((await request(`goals/${goal.id}`)).status).toBe(404);
  });

  it('他人のゴールへのすべての操作・親指定は404', async () => {
    const goal = await create('他人', null, otherCookie);
    for (const [suffix, method, body] of [
      ['', 'GET', undefined], ['', 'PATCH', { title: '変更' }], ['/move', 'POST', { parent_id: null, index: 0 }],
      ['', 'DELETE', undefined], ['/comments', 'GET', undefined], ['/comments', 'POST', { text: 'コメント' }],
    ] as const) expect((await request(`goals/${goal.id}${suffix}`, method, body)).status).toBe(404);
    expect(await list()).toEqual([]);
    expect((await request('goals', 'POST', { title: '子', parent_id: goal.id })).status).toBe(404);
    const own = await create();
    expect((await request(`goals/${own.id}/move`, 'POST', { parent_id: goal.id, index: 0 })).status).toBe(404);
  });

  it('自分自身・子・孫の下への移動は400、並びを保つ', async () => {
    const parent = await create();
    const child = await create('子', parent.id);
    const grandchild = await create('孫', child.id);
    for (const parent_id of [parent.id, child.id, grandchild.id]) {
      expect((await request(`goals/${parent.id}/move`, 'POST', { parent_id, index: 0 })).status).toBe(400);
    }
    expect((await stores.goals.findVisible('owner', parent.id))?.parent_id).toBeNull();
  });

  it('移動元・移動先の兄弟を0から詰め直す', async () => {
    const root = await create('親');
    const a = await create('A', root.id);
    const b = await create('B', root.id);
    const c = await create('C', root.id);
    expect((await request(`goals/${c.id}/move`, 'POST', { parent_id: root.id, index: 0 })).status).toBe(200);
    expect((await list()).filter((goal) => goal.parent_id === root.id).map((goal) => [goal.id, goal.sort_order])).toEqual([[c.id, 0], [a.id, 1], [b.id, 2]]);
    expect((await request(`goals/${a.id}/move`, 'POST', { parent_id: null, index: 0 })).status).toBe(200);
    expect((await list()).filter((goal) => goal.parent_id === root.id).map((goal) => goal.sort_order)).toEqual([0, 1]);
    expect((await list()).filter((goal) => goal.parent_id === null).map((goal) => [goal.id, goal.sort_order])).toEqual([[a.id, 0], [root.id, 1]]);
    for (const index of [-1, 0.5, 99, '0', null]) expect((await request(`goals/${a.id}/move`, 'POST', { parent_id: null, index })).status).toBe(400);
  });

  it('文字数の上下限・空白除去・型を確認', async () => {
    const goal = await create('名'.repeat(128));
    for (const title of ['', ' \n ', '名'.repeat(129), 5, null]) {
      expect((await request('goals', 'POST', { title })).status).toBe(400);
      expect((await request(`goals/${goal.id}`, 'PATCH', { title })).status).toBe(400);
    }
    for (const [field, max] of [['title', 128], ['ideal', 4000], ['body', 100000]] as const) {
      expect((await request(`goals/${goal.id}`, 'PATCH', { [field]: '文'.repeat(max) })).status).toBe(200);
      expect((await request(`goals/${goal.id}`, 'PATCH', { [field]: '文'.repeat(max + 1) })).status).toBe(400);
      expect((await request(`goals/${goal.id}`, 'PATCH', { [field]: null })).status).toBe(400);
    }
    expect((await request(`goals/${goal.id}`, 'PATCH', { ideal: '', body: '', title: '  新しい名前  ' })).status).toBe(200);
    expect((await stores.goals.findVisible('owner', goal.id))?.title).toBe('新しい名前');
    expect((await request(`goals/${goal.id}`, 'PATCH', { title: '😀'.repeat(128) })).status).toBe(200);
    for (const patch of [{ status: 'done' }, { completed: 'true' }, { parent_id: null }, [], null]) {
      expect((await request(`goals/${goal.id}`, 'PATCH', patch)).status).toBe(400);
    }
  });

  it('期限はYYYY-MM-DDの実在日だけ', async () => {
    const goal = await create();
    for (const due_date of ['2026-02-29', '2026-04-31', '2026-13-01', '2026-00-01', '2026-01-00', '2026-1-01', '2026-01-01T00:00:00Z', '', 20261102, '0000-01-01']) {
      expect((await request(`goals/${goal.id}`, 'PATCH', { due_date })).status).toBe(400);
    }
    for (const due_date of ['2028-02-29', '2026-11-02', '0001-01-01', null]) {
      expect((await request(`goals/${goal.id}`, 'PATCH', { due_date })).status).toBe(200);
    }
  });

  it('親の削除で子孫・そのコメントは全窓口で見えなくなる', async () => {
    const parent = await create();
    const child = await create('子', parent.id);
    const grandchild = await create('孫', child.id);
    const comment: GoalComment = (await (await request(`goals/${child.id}/comments`, 'POST', { text: '記録' })).json()).comment;
    await request(`goals/${parent.id}`, 'DELETE');
    expect(await list()).toEqual([]);
    for (const goal of [parent, child, grandchild]) {
      for (const [suffix, method, body] of [
        ['', 'GET', undefined], ['', 'PATCH', { title: '変更' }], ['/move', 'POST', { parent_id: null, index: 0 }],
        ['', 'DELETE', undefined], ['/comments', 'GET', undefined], ['/comments', 'POST', { text: 'コメント' }],
      ] as const) expect((await request(`goals/${goal.id}${suffix}`, method, body)).status).toBe(404);
      expect((await request('goals', 'POST', { title: '追加', parent_id: goal.id })).status).toBe(404);
    }
    expect((await request(`comments/${comment.id}`, 'DELETE')).status).toBe(404);
    const visible = await create();
    expect((await request(`goals/${visible.id}/move`, 'POST', { parent_id: grandchild.id, index: 0 })).status).toBe(404);
  });

  it('本文が変わる時だけ前の版を保存し最新20件を保持する', async () => {
    const goal = await create();
    await request(`goals/${goal.id}`, 'PATCH', { title: '変更', ideal: '理想', body: '' });
    expect(await stores.goals.listBodyVersions(goal.id)).toEqual([]);
    for (let i = 1; i <= 21; i++) {
      expect((await request(`goals/${goal.id}`, 'PATCH', { body: `版${i}` })).status).toBe(200);
      if (i === 1) expect(await stores.goals.listBodyVersions(goal.id)).toEqual([{ goal_id: goal.id, body: '', created_at: now.toISOString(), source: null }]);
    }
    const history = await stores.goals.listBodyVersions(goal.id);
    expect(history).toHaveLength(20);
    expect(history.map((item) => item.body)).toEqual(Array.from({ length: 20 }, (_, i) => `版${20 - i}`));
    await request(`goals/${goal.id}`, 'PATCH', { body: '版21', ideal: '理想だけ変更' });
    expect(await stores.goals.listBodyVersions(goal.id)).toEqual(history);
  });

  it('コメント作成・一覧・自分だけ削除・文字数制限', async () => {
    const goal = await create();
    const response = await request(`goals/${goal.id}/comments`, 'POST', { text: '  コメント  ' });
    expect(response.status).toBe(201);
    const comment: GoalComment = (await response.json()).comment;
    expect(comment).toMatchObject({ text: 'コメント', email: 'owner@example.com', created_at: now.toISOString() });
    expect((await (await request(`goals/${goal.id}/comments`)).json()).comments).toEqual([comment]);
    expect((await request(`comments/${comment.id}`, 'DELETE', undefined, otherCookie)).status).toBe(404);
    expect((await request(`comments/${comment.id}`, 'DELETE')).status).toBe(204);
    expect((await request(`comments/${comment.id}`, 'DELETE')).status).toBe(404);
    expect((await (await request(`goals/${goal.id}/comments`)).json()).comments).toEqual([]);
    expect((await request(`goals/${goal.id}/comments`, 'POST', { text: '文'.repeat(4000) })).status).toBe(201);
    for (const text of ['文'.repeat(4001), '', ' \n ', null, 5]) expect((await request(`goals/${goal.id}/comments`, 'POST', { text })).status).toBe(400);
  });

  it('全窓口で未ログインは401', async () => {
    for (const [path, method, body] of [
      ['goals', 'GET', undefined], ['goals', 'POST', { title: '名前' }], ['goals/id', 'GET', undefined],
      ['goals/id', 'PATCH', {}], ['goals/id/move', 'POST', { parent_id: null, index: 0 }], ['goals/id', 'DELETE', undefined],
      ['goals/id/comments', 'GET', undefined], ['goals/id/comments', 'POST', { text: '文' }], ['comments/id', 'DELETE', undefined],
    ] as const) expect((await request(path, method, body, '')).status).toBe(401);
  });

  it('PATCH・DELETEにもOriginとJSON検証、本文なしDELETEはContent-Type不問', async () => {
    const goal = await create();
    for (const method of ['PATCH', 'DELETE']) {
      expect((await request(`goals/${goal.id}`, method, {}, ownerCookie, { Origin: 'https://other.example' })).status).toBe(403);
      expect((await request(`goals/${goal.id}`, method, {}, ownerCookie, { 'Content-Type': 'text/plain' })).status).toBe(415);
    }
    expect((await request(`goals/${goal.id}`, 'DELETE', undefined, ownerCookie, { Origin: 'null' })).status).toBe(403);
    expect((await request(`goals/${goal.id}`, 'DELETE', undefined, ownerCookie, { 'Content-Type': 'text/plain' })).status).toBe(204);
  });
});
