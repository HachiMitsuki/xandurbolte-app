import { Hono } from 'hono';
import type { AppEnv } from './app';
import type { Goal, GoalComment, GoalUpdate } from '../shared/goals';
import { sessionAuthentication } from './session-auth';
import { isObject, readGoalPatch, validText } from './goal-validation';
import { createTodayRoutes } from './today';
import { createKeyRoutes } from './keys';
import type { PushRuntime } from './push-routes';
import { createClaudeRoutes } from './claude-requests';
import { createConnectGoalRoutes } from './connect-goal';
import { createTeamRoutes } from './teams';
import { freeGoalLimit, goalLimitMessage, isSignupOpen, isTrusted } from './access';

const missing = { error: 'ゴールまたはコメントが見つかりません。' };

export function createGoalRoutes(now: () => Date, runtime: PushRuntime = {}) {
  const app = new Hono<AppEnv>();
  const authenticate = sessionAuthentication(now);
  app.use('/goals', authenticate);
  app.use('/goals/*', authenticate);
  app.use('/comments/*', authenticate);
  app.use('/today', authenticate);
  app.use('/today/*', authenticate);
  app.use('/keys', authenticate);
  app.use('/keys/*', authenticate);
  app.use('/machines', authenticate);
  app.use('/machines/*', authenticate);
  app.use('/machine-connect-codes', authenticate);
  app.use('/claude-requests/*', authenticate);
  app.use('/connect-goal', authenticate);
  app.use('/connect-goal/*', authenticate);
  // グループの窓口はすべてログイン必須。招待リンクの中身を読む /invitations/peek だけはログイン不要。
  app.use('/teams', authenticate);
  app.use('/teams/*', authenticate);
  app.use('/invitations/accept', authenticate);
  app.route('/', createTodayRoutes(now));
  app.route('/', createKeyRoutes(now));
  app.route('/', createClaudeRoutes(now, runtime));
  app.route('/', createConnectGoalRoutes(now));
  app.route('/', createTeamRoutes(now, runtime));

  app.get('/goals', async (c) => c.json({ goals: await c.get('stores').goals.listVisible(c.get('goalUser')!.id) }));

  app.post('/goals', async (c) => {
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || typeof data.title !== 'string' || !validText(data.title.trim(), 1, 128)
      || (data.parent_id !== undefined && data.parent_id !== null && typeof data.parent_id !== 'string')) {
      return c.json({ error: '名前は前後の空白を除いて1〜128文字で入力してください。親はゴールのIDかnullを指定してください。' }, 400);
    }
    const userId = c.get('goalUser')!.id;
    const store = c.get('stores').goals;
    const parentId = data.parent_id as string | null | undefined ?? null;
    if (parentId !== null && !await store.findVisible(userId, parentId)) return c.json(missing, 404);
    // 登録を開いたサーバーで、持ち主が許可していない人だけ、作れるゴールの数に上限がある（0 は上限なし）。
    // 数えることと作ることは store.create の 1 回の書き込み（同時に作っても超えない）。
    const goalLimit = isSignupOpen(c.env) && !isTrusted(c.env, c.get('goalUser')!.email) ? freeGoalLimit(c.env) : 0;
    const timestamp = now().toISOString();
    const goal: Goal = {
      id: crypto.randomUUID(), user_id: userId, parent_id: parentId, title: data.title.trim(),
      ideal: '', body: '', status: 'none', due_date: null, completed_at: null, sort_order: 0,
      created_at: timestamp, updated_at: timestamp, deleted_at: null,
      last_ai_at: null, last_ai_name: null, team_id: null, assignee_user_id: null, updated_by_user_id: null,
    };
    if (!await store.create(goal, goalLimit)) return c.json({ error: goalLimitMessage(goalLimit) }, 400);
    return c.json({ goal: await store.findVisible(userId, goal.id) }, 201);
  });

  app.get('/goals/:id', async (c) => {
    const goal = await c.get('stores').goals.findVisible(c.get('goalUser')!.id, c.req.param('id'));
    return goal ? c.json({ goal }) : c.json(missing, 404);
  });

  app.patch('/goals/:id', async (c) => {
    const store = c.get('stores').goals;
    const userId = c.get('goalUser')!.id;
    const id = c.req.param('id');
    const goal = await store.findVisible(userId, id);
    if (!goal) return c.json(missing, 404);
    const data = readGoalPatch(await c.req.json().catch(() => null));
    if (!data) return c.json({ error: '名前は1〜128文字、理想は4000文字、本文は100000文字以内で入力してください。状態・完了・期限の指定も確認してください。期限は実在する日付（YYYY-MM-DD）です。' }, 400);
    const { completed, ...fields } = data;
    const patch: GoalUpdate = fields;
    const timestamp = now().toISOString();
    if (completed !== undefined) patch.completed_at = completed ? goal.completed_at ?? timestamp : null;
    await store.update(userId, id, patch, timestamp);
    return c.json({ goal: await store.findVisible(userId, id) });
  });

  app.post('/goals/:id/move', async (c) => {
    const store = c.get('stores').goals;
    const userId = c.get('goalUser')!.id;
    const id = c.req.param('id');
    const goal = await store.findVisible(userId, id);
    if (!goal) return c.json(missing, 404);
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || !(data.parent_id === null || typeof data.parent_id === 'string')
      || !Number.isSafeInteger(data.index) || (data.index as number) < 0) {
      return c.json({ error: '移動先の親と、0以上の整数の位置を指定してください。' }, 400);
    }
    const goals = await store.listVisible(userId);
    const byId = new Map(goals.map((item) => [item.id, item]));
    if (data.parent_id !== null && !byId.has(data.parent_id)) return c.json(missing, 404);
    let ancestor = data.parent_id;
    while (ancestor !== null) {
      if (ancestor === id) return c.json({ error: '自分自身や自分の子孫の下へは移せません。' }, 400);
      ancestor = byId.get(ancestor)!.parent_id;
    }
    const siblings = goals.filter((item) => item.parent_id === data.parent_id && item.id !== id);
    if ((data.index as number) > siblings.length) return c.json({ error: '移動位置が兄弟の数を超えています。' }, 400);
    siblings.splice(data.index as number, 0, goal);
    const orders = siblings.map((item, sort_order) => ({ id: item.id, sort_order }));
    if (goal.parent_id !== data.parent_id) {
      orders.push(...goals.filter((item) => item.parent_id === goal.parent_id && item.id !== id)
        .map((item, sort_order) => ({ id: item.id, sort_order })));
    }
    await store.move(userId, id, data.parent_id, orders, now().toISOString());
    return c.json({ goal: await store.findVisible(userId, id) });
  });

  app.delete('/goals/:id', async (c) => {
    const store = c.get('stores').goals;
    const userId = c.get('goalUser')!.id;
    const id = c.req.param('id');
    if (!await store.findVisible(userId, id)) return c.json(missing, 404);
    await store.softDelete(userId, id, now().toISOString());
    return c.body(null, 204);
  });

  app.get('/goals/:id/comments', async (c) => {
    const stores = c.get('stores');
    const id = c.req.param('id');
    if (!await stores.goals.findVisible(c.get('goalUser')!.id, id)) return c.json(missing, 404);
    return c.json({ comments: await stores.goalComments.list(id) });
  });

  app.post('/goals/:id/comments', async (c) => {
    const stores = c.get('stores');
    const user = c.get('goalUser')!;
    const id = c.req.param('id');
    if (!await stores.goals.findVisible(user.id, id)) return c.json(missing, 404);
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || typeof data.text !== 'string' || !validText(data.text.trim(), 1, 4000)) {
      return c.json({ error: 'コメントは前後の空白を除いて1〜4000文字で入力してください。' }, 400);
    }
    const comment: GoalComment = {
      id: crypto.randomUUID(), goal_id: id, user_id: user.id, email: user.email,
      text: data.text.trim(), created_at: now().toISOString(), deleted_at: null,
      ai_name: null,
    };
    await stores.goalComments.create(comment);
    return c.json({ comment }, 201);
  });

  app.delete('/comments/:id', async (c) => {
    const stores = c.get('stores');
    const userId = c.get('goalUser')!.id;
    const comment = await stores.goalComments.find(c.req.param('id'));
    if (!comment || comment.user_id !== userId || !await stores.goals.findVisible(userId, comment.goal_id)) return c.json(missing, 404);
    await stores.goalComments.softDelete(userId, comment.id, now().toISOString());
    return c.body(null, 204);
  });
  return app;
}
