import { Hono } from 'hono';
import type { AppEnv } from './app';
import type { MachineLoad, MachineRecord } from './stores/types';
import { hashApiKey } from './keys';
import { buildRequestPrompt, checkCommentText, readFinish, requestComment, requestEventSummary } from './claude-service';
import { findGoalAccess } from './goal-access';
import { isObject } from './goal-validation';
import { heartbeatIdsMax } from './stores/claude-d1';

type MachineEnv = AppEnv & { Variables: AppEnv['Variables'] & { machine: MachineRecord } };
/**
 * 受け取り役が送る件数と上限。running（0〜99 の整数）が無ければ古い受け取り役として null。
 * capacity（1〜3 の整数）が無いか範囲の外なら 1。
 */
export function readLoad(data: unknown): MachineLoad {
  if (!isObject(data) || !Number.isSafeInteger(data.running) || (data.running as number) < 0 || (data.running as number) > 99) return null;
  const capacity = Number.isSafeInteger(data.capacity) && (data.capacity as number) >= 1 && (data.capacity as number) <= 3 ? data.capacity as number : 1;
  return { running: data.running as number, capacity };
}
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
    // 新しい受け取り役は今動かしている件数と上限を送る。古い受け取り役は空の体（{}）なので null（今までどおり）。
    const load = readLoad(await c.req.json().catch(() => null));
    await stores.machines.touch(machine.id, timestamp, load);
    const request = await stores.claudeRequests.claim(machine, timestamp, load);
    if (!request) return c.body(null, 204);
    // 個人のゴールは今までと同じ読み取り。グループのゴールは、依頼文にグループ名の1行を足す。窓口の形は変えない。
    const access = await findGoalAccess(stores, machine.user_id, request.goal_id);
    if (!access) return c.body(null, 204);
    const goal = access.goal;
    const team = access.kind === 'team' ? { id: access.membership.team_id, name: access.membership.team_name } : null;
    return c.json({ id: request.id, goal: { id: goal.id, title: goal.title }, machine_name: machine.name, model: request.model ?? null, effort: request.effort ?? null,
      prompt: buildRequestPrompt(request, machine.name, goal.title, team),
      claude_session_id: request.pending_text === null ? null : request.claude_session_id, check_command: request.check_command ?? null });
  });
  // 「生きている」知らせ（段 2）。受け取り役が 60 秒ごとの周で、今見張っている依頼の ID と件数・上限を送る。
  // 先取りの期限を 15 分先へ延ばし、最後に見に来た時刻と件数を書く。返事は延ばした件数。
  app.post('/heartbeat', async (c) => {
    const stores = c.get('stores'), machine = c.get('machine'), timestamp = now().toISOString();
    const data: unknown = await c.req.json().catch(() => null);
    const load = readLoad(data);
    const ids = isObject(data) && Array.isArray(data.ids) && data.ids.length <= heartbeatIdsMax
      && data.ids.every((id) => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)) ? data.ids as string[] : null;
    if (!load || !ids) return c.json({ error: 'ids（依頼の ID の並び）・running・capacity を確認してください。' }, 400);
    await stores.machines.touch(machine.id, timestamp, load);
    return c.json({ extended: await stores.claudeRequests.heartbeat(machine, ids, timestamp) });
  });
  app.post('/requests/:id/finish', async (c) => {
    const stores = c.get('stores'), machine = c.get('machine'), id = c.req.param('id');
    const request = await stores.claudeRequests.findVisible(machine.user_id, id);
    if (!request || request.machine_id !== machine.id) return c.json({ error: '依頼が見つかりません。' }, 404);
    const data = readFinish(await c.req.json().catch(() => null));
    if (!data) return c.json({ error: '状態・20000文字以内の結果・会話のID・4000文字以内のエラー・確かめの結果を確認してください。' }, 400);
    const user = await stores.users.findById(machine.user_id);
    if (!user) return c.json({ error: '依頼が見つかりません。' }, 404);
    // Preserve the session on failed continuations when the process produced no ID.
    data.claude_session_id ??= request.claude_session_id;
    // 確かめの結果（段 4）はコメントの先頭に 1 行（落ちたときは出力の最後も）。結果は 20000 字あり、コメントは 4000 字で切るため。
    const comment = requestComment(user, request.goal_id, checkCommentText(data.check ?? null, request.check_command) + (data.result.trim() || data.error?.trim()
      || (data.status === 'failed' ? '実行に失敗しました。' : '実行が終わりました。')), now().toISOString(), `Claude（${machine.name}）`);
    // 知らせ箱にも同じ書き込みで 1 件入る（受け取り役は今までどおり結果を返すだけ）。
    return await stores.claudeRequests.finish(machine, id, data, comment, requestEventSummary(data, request.check_command)) ? c.body(null, 204)
      : c.json({ error: '動いている依頼だけ結果を返せます。' }, 400);
  });
  return app;
}
