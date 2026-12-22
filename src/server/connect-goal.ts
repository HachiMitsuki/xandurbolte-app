import { Hono } from 'hono';
import type { AppEnv } from './app';
import type { Goal } from '../shared/goals';
import type { Stores } from './stores/types';
import { connectGoalBody, connectGoalIdeal, connectGoalTitle, connectTestRequestedBy, connectTestText, type ConnectStatus } from '../shared/connect-goal';
import { freeGoalLimit, goalLimitMessage, isSignupOpen, isTrusted } from './access';
import { isObject } from './goal-validation';
import { createClaudeRequest } from './claude-service';
import { freeMachineWindowMinutes } from '../shared/claude-requests';
import { logUnexpectedError } from './database-errors';

/** つながったパソコンあての、テストの依頼（Haiku・effort low）。作った依頼の ID を鍵の行に書く。 */
export async function createConnectTest(stores: Stores, user: { id: string; email: string }, goalId: string, machineId: string, codeId: string, timestamp: string) {
  const request = await createClaudeRequest(stores, user, goalId, machineId, connectTestText, 'haiku', { name: connectTestRequestedBy, via: 'auto' }, timestamp, 'Yuirelay', null, 'low');
  await stores.machineConnectCodes.setTestRequest(codeId, request.id);
  return request;
}

/** テストの依頼が done で終わったら、結んだゴールを完了にする。完了済みなら何もしない。失敗しても呼び出し側の返事は変えない。 */
export async function completeConnectGoalIfTest(stores: Stores, requestId: string, timestamp: string) {
  try {
    const link = await stores.machineConnectCodes.findByTestRequest(requestId);
    if (!link) return;
    const goal = await stores.goals.findVisible(link.user_id, link.goal_id);
    if (goal && goal.completed_at === null) await stores.goals.update(link.user_id, link.goal_id, { completed_at: timestamp }, timestamp);
  } catch (error) { logUnexpectedError(error); }
}

export function createConnectGoalRoutes(now: () => Date) {
  const app = new Hono<AppEnv>();
  const noBody = (data: unknown) => data === null || (isObject(data) && Object.keys(data).every((k) => k === 'recreate' && typeof data[k] === 'boolean'));

  // 「PCとつなぐ」ゴールを用意する。何度呼んでも同じ結果（用意した時刻が空のときだけ作る）。
  app.post('/connect-goal', async (c) => {
    const text = await c.req.text();
    const data: unknown = text.trim() === '' ? null : (() => { try { return JSON.parse(text); } catch { return undefined; } })();
    if (data === undefined || !noBody(data)) return c.json({ error: 'recreate だけ指定できます。' }, 400);
    const recreate = isObject(data) && data.recreate === true;
    const stores = c.get('stores'), user = c.get('goalUser')!;
    const record = await stores.users.findById(user.id);
    if (!record) return c.json({ error: 'ログインしてください。' }, 401);
    const limit = isSignupOpen(c.env) && !isTrusted(c.env, user.email) ? freeGoalLimit(c.env) : 0;
    if (!recreate && record.connect_goal_offered_at) return c.json({ goal_id: record.connect_goal_id ?? null, created: false });
    if (recreate && record.connect_goal_id && await stores.goals.findVisible(user.id, record.connect_goal_id)) {
      return c.json({ goal_id: record.connect_goal_id, created: false });
    }
    const timestamp = now().toISOString();
    const goal: Goal = {
      id: crypto.randomUUID(), user_id: user.id, parent_id: null, title: connectGoalTitle, ideal: connectGoalIdeal, body: connectGoalBody,
      status: 'none', due_date: null, completed_at: null, sort_order: 0, created_at: timestamp, updated_at: timestamp, deleted_at: null,
      last_ai_at: null, last_ai_name: null, team_id: null, assignee_user_id: null, updated_by_user_id: null,
    };
    const result = await stores.users.offerConnectGoal(goal, limit, recreate ? 'recreate' : 'offer');
    if (result === 'created') return c.json({ goal_id: goal.id, created: true });
    if (recreate && result === 'limited') return c.json({ error: goalLimitMessage(limit) }, 400);
    const latest = await stores.users.findById(user.id);
    return c.json({ goal_id: latest?.connect_goal_id ?? null, created: false });
  });

  async function readStatus(stores: Stores, userId: string, timestamp: string) {
    const record = await stores.users.findById(userId);
    const goalId = record?.connect_goal_id && await stores.goals.findVisible(userId, record.connect_goal_id) ? record.connect_goal_id : null;
    if (!goalId) return { goalId: null, row: null, test: null, codeId: null };
    const row = await stores.machineConnectCodes.statusForGoal(userId, goalId, timestamp);
    const request = row.test_request_id ? await stores.claudeRequests.findVisible(userId, row.test_request_id) : null;
    return { goalId, row, codeId: row.code_id, test: request ? { id: request.id, status: request.status, error: request.error } : null };
  }

  app.get('/connect-goal/status', async (c) => {
    const { goalId, row, test } = await readStatus(c.get('stores'), c.get('goalUser')!.id, now().toISOString());
    const status: ConnectStatus = {
      goal_id: goalId,
      code: row?.code_expires_at ? { expires_at: row.code_expires_at } : null,
      machine: row?.machine ? { id: row.machine.id, name: row.machine.name, seen: row.machine.last_seen_at !== null, added_at: row.machine.added_at } : null,
      test: row?.machine ? test : null,
    };
    return c.json(status);
  });

  // テストが終わっていて（失敗・取り消し、または作れなかった）、パソコンが生きているときだけ、テストの依頼を作り直す。
  app.post('/connect-goal/retest', async (c) => {
    const stores = c.get('stores'), user = c.get('goalUser')!, timestamp = now().toISOString();
    const { goalId, row, test, codeId } = await readStatus(stores, user.id, timestamp);
    const machine = row?.machine;
    const alive = !!machine && !machine.paused && machine.last_seen_at !== null
      && Date.parse(machine.last_seen_at) > Date.parse(timestamp) - freeMachineWindowMinutes * 60000;
    const ended = test === null || test.status === 'failed' || test.status === 'canceled';
    if (!goalId || !machine || !codeId || !alive || !ended) return c.json({ error: 'いまはテストをやり直せません。パソコンが起きていて、テストが終わっているときだけやり直せます。' }, 409);
    const request = await createConnectTest(stores, user, goalId, machine.id, codeId, timestamp);
    return c.json({ test: { id: request.id, status: request.status, error: request.error } }, 201);
  });
  return app;
}
