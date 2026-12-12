import { Hono } from 'hono';
import type { AppEnv } from './app';
import { isObject } from './goal-validation';
import { findGoalAccess } from './goal-access';

const missing = { error: 'ゴールまたは今日のToDoが見つかりません。' };

// 今日のToDoは自分の物。入れられるのは自分の個人のゴールと、メンバー（見るだけの人も）のグループのゴール。
// 抜けた・外された・消したグループのゴールは一覧に出ず、追加・解除・並べ替えも見つからない扱い。
export function createTodayRoutes(now: () => Date) {
  const app = new Hono<AppEnv>();
  app.get('/today', async (c) => c.json({ todos: await c.get('stores').todayTodos.listVisible(c.get('goalUser')!.id) }));

  app.post('/today', async (c) => {
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || typeof data.goal_id !== 'string' || !data.goal_id) {
      return c.json({ error: 'ゴールのIDを指定してください。' }, 400);
    }
    const stores = c.get('stores');
    const userId = c.get('goalUser')!.id;
    if (!await findGoalAccess(stores, userId, data.goal_id)) return c.json(missing, 404);
    const added = await stores.todayTodos.add(userId, data.goal_id, now().toISOString());
    const todo = (await stores.todayTodos.listVisible(userId)).find((row) => row.goal_id === data.goal_id);
    return c.json({ todo }, added ? 201 : 200);
  });

  app.delete('/today/:goal_id', async (c) => {
    const stores = c.get('stores');
    const userId = c.get('goalUser')!.id;
    const goalId = c.req.param('goal_id');
    if (!await findGoalAccess(stores, userId, goalId) || !await stores.todayTodos.remove(userId, goalId)) return c.json(missing, 404);
    return c.body(null, 204);
  });

  app.post('/today/move', async (c) => {
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || typeof data.goal_id !== 'string' || !data.goal_id
      || !Number.isSafeInteger(data.index) || (data.index as number) < 0) {
      return c.json({ error: 'ゴールのIDと、0以上の整数の位置を指定してください。' }, 400);
    }
    const store = c.get('stores').todayTodos;
    const userId = c.get('goalUser')!.id;
    const todos = await store.listVisible(userId);
    const todo = todos.find((row) => row.goal_id === data.goal_id);
    if (!todo) return c.json(missing, 404);
    const remaining = todos.filter((row) => row.goal_id !== data.goal_id);
    if ((data.index as number) > remaining.length) return c.json({ error: '移動位置が今日のToDoの件数を超えています。' }, 400);
    remaining.splice(data.index as number, 0, todo);
    await store.reorder(userId, remaining.map((row, sort_order) => ({ goal_id: row.goal_id, sort_order })));
    return c.json({ todos: remaining.map((row, sort_order) => ({ ...row, sort_order })) });
  });
  return app;
}
