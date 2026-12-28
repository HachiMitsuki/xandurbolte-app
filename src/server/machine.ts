import { teamFinishMessages } from '../shared/claude-requests';
import { Hono } from 'hono';
import type { AppEnv } from './app';
import type { MachineLoad, MachineRecord } from './stores/types';
import { hashApiKey } from './keys';
import { buildBoxPrompt, buildRequestPrompt, checkCommentText, readFinish, requestComment, requestEventSummary } from './claude-service';
import { findGoalAccess } from './goal-access';
import { logUnexpectedError } from './database-errors';
import { isObject } from './goal-validation';
import { heartbeatIdsMax } from './stores/claude-d1';
import { completeConnectGoalIfTest, createConnectTest } from './connect-goal';
import type { Stores } from './stores/types';
import { readGuard } from './machine-guard';
import { backgroundPush, type PushRuntime } from './push-routes';
import { isSessionId, isVouchable } from '../shared/claude-requests';

type MachineEnv = AppEnv & { Variables: AppEnv['Variables'] & { machine: MachineRecord } };
/**
 * つなぐ鍵（xbc_）にゴールがあれば、そのパソコンが初めて来たときに 1 回だけ「つながりました」と書く。
 * 鍵の確かめで読んだ行は touch の前の物なので、last_seen_at が空なら初めて来たとき（受け取り役は 1 分ごとに来るので、
 * 2 回目からは表を読まない）。claim と heartbeat のどちらが先に来ても書けるよう、両方で touch の前に呼ぶ。失敗しても受け取りは続ける。
 */
async function announceFirstVisit(stores: Stores, machine: MachineRecord, data: unknown, timestamp: string) {
  if (machine.last_seen_at !== null) return;
  // 確かめの依頼を作る前に決める（署名を求めるパソコンに署名なしで出すと、断られて「つながりました」にならない）。
  if (isObject(data) && data.sign === true) await requireSigningForOnlyMachine(stores, machine);
  try {
    const taken = await stores.machineConnectCodes.takeAnnouncement(machine.id, timestamp);
    const user = taken ? await stores.users.findById(machine.user_id) : null;
    if (taken && user && (await findGoalAccess(stores, machine.user_id, taken.goal_id))?.kind === 'personal') {
      await stores.goalComments.create(requestComment(user, taken.goal_id,
        `つながりました（${machine.name}）。このパソコンで「Claude に頼む」の依頼を受け取れます。`, timestamp, `Claude（${machine.name}）`));
      // 続けて、このパソコンあてのテストの依頼を 1 件作る（終わるとゴールが自動で完了する）。失敗しても受け取りは続ける。
      try { await createConnectTest(stores, user, taken.goal_id, machine.id, taken.code_id, timestamp); }
      catch (error) { logUnexpectedError(error); }
    }
  } catch (error) { logUnexpectedError(error); }
}
/**
 * 署名を求めるパソコンが初めて来て、その人のパソコンがその 1 台だけなら、「依頼に署名を求める」をオンにする。
 * ほかにもあるときは変えない（署名を求めないパソコンの依頼まで、署名待ちで止めてしまうため）。
 * オフにする道は作らない: パソコンの鍵を持つ者が、本人の設定を弱められないようにする。
 */
async function requireSigningForOnlyMachine(stores: Stores, machine: MachineRecord) {
  try {
    const machines = await stores.machines.listActive(machine.user_id);
    if (machines.length === 1 && machines[0]!.id === machine.id) await stores.signing.setRequired(machine.user_id, true);
  } catch (error) { logUnexpectedError(error); }
}
/**
 * 受け取り役が送る件数と上限。running（0〜99 の整数）が無ければ古い受け取り役として null。
 * capacity（1〜3 の整数）が無いか範囲の外なら 1。3 は「3 件以上・上限なし」（unlimitedCapacity。0.3.0 からの受け取り役は、
 * 上限を書いていなければ 3 を送り、4 件以上の上限も 3 として送る）。box は箱の依頼を受け付けているパソコンだけが送る。
 */
export function readLoad(data: unknown): MachineLoad {
  if (!isObject(data) || !Number.isSafeInteger(data.running) || (data.running as number) < 0 || (data.running as number) > 99) return null;
  const capacity = Number.isSafeInteger(data.capacity) && (data.capacity as number) >= 1 && (data.capacity as number) <= 3 ? data.capacity as number : 1;
  return { running: data.running as number, capacity, ...(data.box === true ? { box: true } : {}), ...(data.vouch === true ? { vouch: true } : {}) };
}
export function createMachineRoutes(now: () => Date, runtime: PushRuntime = {}) {
  const app = new Hono<MachineEnv>();
  app.use('*', async (c, next) => {
    const secret = /^Bearer (xbm_[a-zA-Z0-9_-]{43})$/i.exec(c.req.header('Authorization') ?? '')?.[1];
    const machine = secret ? await c.get('stores').machines.findActiveByHash(await hashApiKey(secret)) : null;
    if (!machine) { c.header('WWW-Authenticate', 'Bearer'); return c.json({ error: 'パソコンの鍵を確認してください。' }, 401); }
    c.set('machine', machine);
    await next();
  });
  app.get('/me', (c) => {
    const { id, user_id, name, guard_key } = c.get('machine');
    return c.json({ machine_id: id, user_id, name, ...(guard_key ? { guarded: guard_key } : {}) });
  });
  // 守りの印を覚える・消す。パソコンの鍵だけではできず、本人が Windows Hello で署名した文が要る。
  // 覚えたときは、今覚えている鍵を返す（先に別の鍵があれば、受け取り役がそれに気づいて止める）。
  app.post('/guard', async (c) => {
    const machine = c.get('machine'), machines = c.get('stores').machines;
    const asked = await readGuard(machine, await c.req.json().catch(() => null), now());
    if (!asked) return c.json({ error: '本人確認の署名を確かめられません。' }, 403);
    if (asked === 'clock') return c.json({ error: 'パソコンの時計がずれているか、前の署名です。' }, 409);
    if (asked.action === 'keep') return c.json({ guarded: await machines.keepGuard(machine.id, asked.key, asked.at) });
    await machines.releaseGuard(machine.id, asked.key, asked.at);
    return c.json({ guarded: null });
  });
  app.get('/signer-offers', async (c) => {
    const offers = await c.get('stores').signing.offers(c.get('machine').user_id, now().toISOString());
    return c.json({ offers });
  });
  // 自分を外す（受け取り役の --uninstall・入れ直しの巻き戻し）。体は読まない。外したあとはこの鍵で claim などが 401。
  app.post('/unregister', async (c) => {
    const machine = c.get('machine');
    await c.get('stores').machines.revoke(machine.user_id, machine.id, now().toISOString());
    return c.body(null, 204);
  });
  // 乗っ取られたサーバーでも照合OKを作れないよう、OKは発行も保存もしない。
  // 受け取り役はここで読んだ値を見比べるだけで、AI から直接届いた OK の中身で動かす。
  app.get('/requests/:id/vouch', async (c) => {
    const stores = c.get('stores'), machine = c.get('machine');
    const r = await stores.claudeRequests.findVisible(machine.user_id, c.req.param('id'));
    const goal = r && r.machine_id === machine.id && isVouchable(r)
      ? await stores.goals.findVisible(machine.user_id, r.goal_id) : null;
    if (!r || !goal) return c.json({ error: '依頼が見つかりません。' }, 404);
    return c.json({ request_id: r.id, kind: r.pending_text === null ? 'request' : 'reply', goal_id: goal.id,
      goal_title: goal.title, model: r.model, effort: r.effort, text: r.pending_text ?? r.text, updated_at: r.updated_at });
  });
  app.post('/requests/:id/vouch', async (c) => {
    const stores = c.get('stores'), machine = c.get('machine'), id = c.req.param('id'), timestamp = now().toISOString();
    const data: unknown = await c.req.json().catch(() => null);
    const load = readLoad(data);
    if (!load || !isObject(data) || typeof data.updated_at !== 'string'
      || Object.keys(data).some((k) => !['updated_at', 'running', 'capacity', 'box', 'vouch'].includes(k))) {
      return c.json({ error: 'updated_at・running・capacity・box・vouch を確認してください。' }, 400);
    }
    await stores.machines.touch(machine.id, timestamp, load);
    const r = await stores.claudeRequests.findVisible(machine.user_id, id);
    if (!r || r.machine_id !== machine.id) return c.json({ error: '依頼が見つかりません。' }, 404);
    const goal = await stores.goals.findVisible(machine.user_id, r.goal_id);
    const user = await stores.users.findById(machine.user_id);
    if (!goal || !user) return c.json({ error: '依頼が見つかりません。' }, 404);
    const comment = requestComment(user, goal.id, `照合OKで動かします（${machine.name}・署名なし）`, timestamp, `Claude（${machine.name}）`);
    const claimed = await stores.claudeRequests.claimVouched(machine, id, data.updated_at, comment, timestamp, load);
    backgroundPush(c, timestamp, runtime);
    if (!claimed) return c.json({ error: '依頼が見つかりません。' }, 404);
    return c.json({ id, goal: { id: goal.id, title: goal.title }, ...(machine.guard_key ? { guarded: machine.guard_key } : {}) });
  });
  app.post('/claim', async (c) => {
    const stores = c.get('stores'), machine = c.get('machine'), timestamp = now().toISOString();
    // 新しい受け取り役は今動かしている件数と上限を送る。古い受け取り役は空の体（{}）なので null（今までどおり）。
    const data: unknown = await c.req.json().catch(() => null);
    const load = readLoad(data);
    await announceFirstVisit(stores, machine, data, timestamp);
    await stores.machines.touch(machine.id, timestamp, load);
    const request = await stores.claudeRequests.claim(machine, timestamp, load);
    backgroundPush(c, timestamp, runtime);
    if (!request) return c.body(null, 204);
    // 個人のゴールは今までと同じ読み取り。グループのゴールは、依頼文にグループ名の1行を足す。
    const access = await findGoalAccess(stores, machine.user_id, request.goal_id);
    if (!access) return c.body(null, 204);
    const goal = access.goal;
    const team = access.kind === 'team' ? { id: access.membership.team_id, name: access.membership.team_name } : null;
    // 会話の ID は UUID の形の物だけ渡す（受け取り役が --resume の後ろに置くため。決まりより前に入った形の違う ID は渡さない）。
    const session = request.pending_text !== null && isSessionId(request.claude_session_id) ? request.claude_session_id : null;
    return c.json({ id: request.id, goal: { id: goal.id, title: goal.title }, machine_name: machine.name, model: request.model ?? null, effort: request.effort ?? null,
      prompt: request.box === 1 ? buildBoxPrompt(request, goal.title) : buildRequestPrompt(request, machine.name, goal.title, team),
      ...(machine.guard_key ? { guarded: machine.guard_key } : {}),
      ...(team ? { team: true } : {}),
      ...(request.box === 1 ? { box: true } : {}),
      // 署名なしの返事（設定を切ってから出した物）には元の依頼の署名も付けない。付けると受け取り役は新しい依頼と見て
      // 「すでに受け取りました」で断る。署名を求めるパソコンは「署名の無い依頼」として断る（docs §4）。
      signed_request: request.signed_request === null || (request.pending_text !== null && request.signed_reply === null)
        ? null : JSON.parse(request.signed_request),
      // 署名の無い古い依頼への返事は、元の依頼とまとめて 1 件の新しい依頼として署名した物（2 つの欄が同じ）。新しい依頼として渡す。
      signed_reply: request.signed_reply === null || request.signed_reply === request.signed_request ? null : JSON.parse(request.signed_reply),
      claude_session_id: session, check_command: request.check_command ?? null });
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
    await announceFirstVisit(stores, machine, data, timestamp);
    await stores.machines.touch(machine.id, timestamp, load);
    const extended = await stores.claudeRequests.heartbeat(machine, ids, timestamp);
    backgroundPush(c, timestamp, runtime);
    return c.json({ extended });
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
    // 個人と確認できたときだけ、結果や確かめの出力をコメントに残す。
    const access = await findGoalAccess(stores, user.id, request.goal_id);
    const brief = teamFinishMessages[data.status] + (request.check_command && data.check ? `\n確かめ: ${data.check.status === 'passed' ? '合格' : '不合格'}` : '');
    const text = access?.kind === 'personal' ? checkCommentText(data.check ?? null, request.check_command) + (data.result.trim() || data.error?.trim()
      || (data.status === 'failed' ? '実行に失敗しました。' : '実行が終わりました。')) : brief;
    const comment = requestComment(user, request.goal_id, text, now().toISOString(), `Claude（${machine.name}）`);
    // 知らせ箱にも同じ書き込みで 1 件入る（受け取り役は今までどおり結果を返すだけ）。
    if (!await stores.claudeRequests.finish(machine, id, data, comment, requestEventSummary(data, request.check_command), brief)) {
      return c.json({ error: '動いている依頼だけ結果を返せます。' }, 400);
    }
    // 「PCとつなぐ」のテストの依頼が done で終わったら、ゴールを完了にする（done のときだけ引く。失敗しても返事は変えない）。
    backgroundPush(c, now().toISOString(), runtime, true);
    if (data.status === 'done') await completeConnectGoalIfTest(stores, id, now().toISOString());
    return c.body(null, 204);
  });
  return app;
}
