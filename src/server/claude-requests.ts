import { freeMachineLimit, freeRequestHourlyLimit, isTrusted, machineLimitMessage } from './access';
import { backgroundPush, type PushRuntime } from './push-routes';
import { Hono } from 'hono';
import type { AppEnv } from './app';
import { isObject, validText } from './goal-validation';
import { checkRequestLimit, closeClaudeRequest, createClaudeRequest, findRequest, registerMachine, replyClaudeRequest, RequestFailure, requestBoxInvalidMessage, requestEffortInvalidMessage, requestModelRequiredMessage } from './claude-service';
import { anyMachineValue, appAuthor, checkCommandGuide, isRequestEffort, isRequestModel } from '../shared/claude-requests';
import { findGoalAccess } from './goal-access';
import { connectCodeMinutes, newConnectCode } from './machine-connect';
import { dailyLimitMessage, logUnexpectedError } from './database-errors';

export function createClaudeRoutes(now: () => Date, runtime: PushRuntime = {}) {
  const app = new Hono<AppEnv>();
  app.onError((error, c) => {
    if (error instanceof RequestFailure) return c.json({ error: error.message }, error.status);
    logUnexpectedError(error);
    const limit = dailyLimitMessage(error);
    return c.json({ error: limit ?? '処理に失敗しました。もう一度お試しください。' }, limit ? 503 : 500);
  });
  app.get('/machines', async (c) => c.json({ machines: await c.get('stores').machines.listActive(c.get('goalUser')!.id) }));
  app.post('/machines', async (c) => {
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || Object.keys(data).some((k) => k !== 'name') || typeof data.name !== 'string' || !validText(data.name.trim(), 1, 64)) {
      return c.json({ error: 'パソコンの名前を1〜64文字で入力してください。' }, 400);
    }
    const user = c.get('goalUser')!;
    const limit = isTrusted(c.env, user.email) ? 0 : freeMachineLimit(c.env);
    return c.json(await registerMachine(c.get('stores'), user.id, data.name, now().toISOString(), null, limit), 201);
  });
  // パソコンをつなぐ鍵（xbc_）を作る。短い時間だけ・1 回だけ使える。作ったときだけ返す。生きている鍵は 1 人 1 本。
  app.post('/machine-connect-codes', async (c) => {
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || Object.keys(data).some((k) => k !== 'goal_id') || (data.goal_id !== undefined && (typeof data.goal_id !== 'string' || !data.goal_id))) {
      return c.json({ error: 'goal_id は、ゴールの ID だけ指定できます。' }, 400);
    }
    const stores = c.get('stores'), userId = c.get('goalUser')!.id;
    const goalId = data.goal_id as string | undefined;
    // 知らせを書けるのは自分の個人のゴールだけ。グループのゴール・他人のゴールは見つからない扱い。
    if (goalId !== undefined && (await findGoalAccess(stores, userId, goalId))?.kind !== 'personal') return c.json({ error: 'ゴールが見つかりません。' }, 404);
    const limit = isTrusted(c.env, c.get('goalUser')!.email) ? 0 : freeMachineLimit(c.env);
    if (limit && (await stores.machines.listActive(userId)).length >= limit) return c.json({ error: machineLimitMessage(limit) }, 403);
    const created = now(), expires = new Date(created.getTime() + connectCodeMinutes(c.env) * 60000);
    const issued = await newConnectCode();
    await stores.machineConnectCodes.issue({ id: crypto.randomUUID(), user_id: userId, token_hash: issued.hash, goal_id: goalId ?? null,
      created_at: created.toISOString(), expires_at: expires.toISOString() }, created.toISOString());
    return c.json({ code: issued.code, expires_at: expires.toISOString() }, 201);
  });
  app.patch('/machines/:id', async (c) => {
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || Object.keys(data).some((k) => k !== 'paused') || typeof data.paused !== 'boolean') return c.json({ error: '止めるか再開するかを指定してください。' }, 400);
    const saved = await c.get('stores').machines.pause(c.get('goalUser')!.id, c.req.param('id'), data.paused ? 1 : 0);
    return saved ? c.body(null, 204) : c.json({ error: 'パソコンが見つかりません。' }, 404);
  });
  app.delete('/machines/:id', async (c) => {
    const saved = await c.get('stores').machines.revoke(c.get('goalUser')!.id, c.req.param('id'), now().toISOString());
    return saved ? c.body(null, 204) : c.json({ error: 'パソコンが見つかりません。' }, 404);
  });
  app.get('/claude-requests/open', async (c) => {
    const board = await c.get('stores').claudeRequests.listBoard(c.get('goalUser')!.id);
    return c.json({ checked_at: now().toISOString(), ...board });
  });
  app.get('/goals/:id/claude-requests', async (c) => {
    const stores = c.get('stores'), userId = c.get('goalUser')!.id, id = c.req.param('id');
    if (!await stores.goals.findVisible(userId, id)) return c.json({ error: 'ゴールが見つかりません。' }, 404);
    return c.json({ requests: await stores.claudeRequests.listVisible(userId, id) });
  });
  app.post('/goals/:id/claude-requests', async (c) => {
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || Object.keys(data).some((k) => !['machine_id', 'text', 'model', 'effort', 'check_command', 'box'].includes(k))
      || !validText(data.machine_id, 1, 200) || !validText(data.text, 0, 4000)) return c.json({ error: 'パソコンと4000文字以内の本文を指定してください。' }, 400);
    // 完成の確かめコマンド（段 4）は決めなくてよい（無い・null・空は確かめなし）。中身の決まりは createClaudeRequest が確かめる。
    if (data.check_command !== undefined && data.check_command !== null && typeof data.check_command !== 'string') return c.json({ error: checkCommandGuide }, 400);
    if (data.box !== undefined && typeof data.box !== 'boolean') return c.json({ error: requestBoxInvalidMessage }, 400);
    if (!isRequestModel(data.model)) return c.json({ error: requestModelRequiredMessage }, 400);
    // effort は決めなくてよい（無い・null は指定なし）。入っていて決まった値でないときは依頼を入れない。
    if (data.effort !== undefined && data.effort !== null && !isRequestEffort(data.effort)) return c.json({ error: requestEffortInvalidMessage }, 400);
    // 個人の窓口なので、グループのゴールは自分が作った物でも見つからない扱い（グループは /api/teams/:id/goals/:goalId/claude-requests）。
    // machine_id が 'any' なら「どのパソコンでもよい」（パソコンの ID は UUID なので重ならない）。
    const stores = c.get('stores'), user = c.get('goalUser')!, timestamp = now().toISOString();
    const quota = await checkRequestLimit(stores, user.id, timestamp, isTrusted(c.env, user.email) ? 0 : freeRequestHourlyLimit(c.env));
    const request = await createClaudeRequest(stores, user, c.req.param('id'), data.machine_id === anyMachineValue ? null : data.machine_id, data.text, data.model, appAuthor, timestamp, null, null, isRequestEffort(data.effort) ? data.effort : null,
      typeof data.check_command === 'string' && data.check_command.trim() !== '' ? data.check_command : null, data.box === true, quota);
    if (request.status === 'signing') backgroundPush(c, request.updated_at, runtime, true);
    return c.json({ request }, 201);
  });
  app.post('/claude-requests/:id/reply', async (c) => {
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || Object.keys(data).some((k) => k !== 'text') || !validText(data.text, 0, 4000)) return c.json({ error: '返事は4000文字以内で入力してください。' }, 400);
    const request = await replyClaudeRequest(c.get('stores'), c.get('goalUser')!, c.req.param('id'), data.text, appAuthor, now().toISOString(), null);
    if (request.status === 'signing') backgroundPush(c, request.updated_at, runtime, true);
    return c.json({ request });
  });
  app.post('/claude-requests/:id/close', async (c) => {
    await closeClaudeRequest(c.get('stores'), c.get('goalUser')!, c.req.param('id'), now().toISOString());
    return c.body(null, 204);
  });
  app.post('/claude-requests/:id/cancel', async (c) => {
    const stores = c.get('stores'), userId = c.get('goalUser')!.id, id = c.req.param('id');
    await findRequest(stores, userId, id);
    return await stores.claudeRequests.cancel(userId, id, now().toISOString()) ? c.body(null, 204)
      : c.json({ error: '待ちか署名待ちの依頼だけ取り消せます。' }, 400);
  });
  return app;
}
