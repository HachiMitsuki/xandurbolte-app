import { Hono } from 'hono';
import type { AppEnv } from './app';
import type { MachineRecord } from './stores/types';
import { hashApiKey } from './keys';
import { buildRequestPrompt, readFinish, requestComment, requestEventSummary } from './claude-service';
import { findGoalAccess } from './goal-access';

type MachineEnv = AppEnv & { Variables: AppEnv['Variables'] & { machine: MachineRecord } };
export function createMachineRoutes(now: () => Date) {
  const app = new Hono<MachineEnv>();
  app.use('*', async (c, next) => {
    const secret = /^Bearer (xbm_[a-zA-Z0-9_-]{43})$/i.exec(c.req.header('Authorization') ?? '')?.[1];
    const machine = secret ? await c.get('stores').machines.findActiveByHash(await hashApiKey(secret)) : null;
    if (!machine) { c.header('WWW-Authenticate', 'Bearer'); return c.json({ error: 'パソコンの鍵を確認してください。' }, 401); }
    c.set('machine', machine);
    await next();
  });
  app.post('/claim', async (c) => {
    const stores = c.get('stores'), machine = c.get('machine'), timestamp = now().toISOString();
    await stores.machines.touch(machine.id, timestamp);
    const request = await stores.claudeRequests.claim(machine, timestamp);
    if (!request) return c.body(null, 204);
    // 個人のゴールは今までと同じ読み取り。グループのゴールは、依頼文にグループ名の1行を足す。窓口の形は変えない。
    const access = await findGoalAccess(stores, machine.user_id, request.goal_id);
    if (!access) return c.body(null, 204);
    const goal = access.goal;
    const team = access.kind === 'team' ? { id: access.membership.team_id, name: access.membership.team_name } : null;
    return c.json({ id: request.id, goal: { id: goal.id, title: goal.title }, machine_name: machine.name, model: request.model ?? null, effort: request.effort ?? null,
      prompt: buildRequestPrompt(request, machine.name, goal.title, team),
      claude_session_id: request.pending_text === null ? null : request.claude_session_id });
  });
  app.post('/requests/:id/finish', async (c) => {
    const stores = c.get('stores'), machine = c.get('machine'), id = c.req.param('id');
    const request = await stores.claudeRequests.findVisible(machine.user_id, id);
    if (!request || request.machine_id !== machine.id) return c.json({ error: '依頼が見つかりません。' }, 404);
    const data = readFinish(await c.req.json().catch(() => null));
    if (!data) return c.json({ error: '状態・20000文字以内の結果・会話のID・4000文字以内のエラーを確認してください。' }, 400);
    const user = await stores.users.findById(machine.user_id);
    if (!user) return c.json({ error: '依頼が見つかりません。' }, 404);
    // Preserve the session on failed continuations when the process produced no ID.
    data.claude_session_id ??= request.claude_session_id;
    const comment = requestComment(user, request.goal_id, data.result.trim() || data.error?.trim()
      || (data.status === 'failed' ? '実行に失敗しました。' : '実行が終わりました。'), now().toISOString(), `Claude（${machine.name}）`);
    // 知らせ箱にも同じ書き込みで 1 件入る（受け取り役は今までどおり結果を返すだけ）。
    return await stores.claudeRequests.finish(machine, id, data, comment, requestEventSummary(data)) ? c.body(null, 204)
      : c.json({ error: '動いている依頼だけ結果を返せます。' }, 400);
  });
  return app;
}
