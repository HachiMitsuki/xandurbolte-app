import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { createSession } from '../src/server/session';
import { createMemoryStores } from '../src/server/stores/memory';
import type { Stores } from '../src/server/stores/types';
import { connectGoalTitle, connectTestRequestedBy, connectTestText } from '../src/shared/connect-goal';
import { sqliteStores } from './today-sqlite';

const origin = 'https://xandurbolte.example';
type Json = Record<string, any>;
describe.each(['memory', 'D1 SQL'] as const)('「PCとつなぐ」ゴール（%s）', (kind) => {
  let stores: Stores, app: ReturnType<typeof createApp>, fixture: ReturnType<typeof sqliteStores> | undefined;
  let ownerCookie: string, otherCookie: string, now: Date;
  function api(path: string, method = 'GET', body?: unknown, cookie: string | null = ownerCookie, env?: Json) {
    return app.request(`${origin}/api/${path}`, { method, headers: { ...(cookie ? { Cookie: cookie } : {}), Origin: origin,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, env);
  }
  const json = async (response: Response) => (await response.json()) as Json;
  const connect = (body: unknown) => app.request(`${origin}/api/machine-connect`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const post = (secret: string, path: string, body: unknown = {}) => app.request(`${origin}/api/machine/${path}`, { method: 'POST',
    headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const heartbeat = (secret: string) => post(secret, 'heartbeat', { ids: [], running: 0, capacity: 1 });
  const offer = (cookie: string | null = ownerCookie, body: unknown = {}, env?: Json) => api('connect-goal', 'POST', body, cookie, env);
  const status = async (cookie = ownerCookie) => json(await api('connect-goal/status', 'GET', undefined, cookie));
  const goals = async (cookie = ownerCookie) => (await json(await api('goals', 'GET', undefined, cookie))).goals as Json[];
  /** 用意 → 鍵 → 引き換えまで進める（まだ 1 回も見に来ていない）。 */
  async function redeemed(name: string) {
    const goalId = (await json(await offer())).goal_id as string;
    const code = (await json(await api('machine-connect-codes', 'POST', { goal_id: goalId }))).code as string;
    const { secret, machine } = await json(await connect({ code, name }));
    return { goalId, secret: secret as string, machineId: machine.id as string, code };
  }
  /** 続けて heartbeat まで進める。 */
  async function connected(name = '家のパソコン') {
    const result = await redeemed(name);
    expect((await heartbeat(result.secret)).status).toBe(200);
    return result;
  }
  beforeEach(async () => {
    now = new Date('2026-12-17T00:00:00.000Z');
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    app = createApp({ stores, now: () => now });
    for (const id of ['owner', 'other']) await stores.users.create({ id, email: `${id}@example.com`, password_hash: '', password_salt: '', password_iterations: 100000, created_at: now.toISOString() });
    ownerCookie = `xb_session=${await createSession(stores.sessions, 'owner', now)}`;
    otherCookie = `xb_session=${await createSession(stores.sessions, 'other', now)}`;
  });
  afterEach(() => fixture?.close());

  describe('用意する所', () => {
    it('ログインが要る。初回で 1 件でき、me に出る。2 回目は作らず同じ goal_id', async () => {
      expect((await offer(null)).status).toBe(401);
      const before = await json(await api('auth/me'));
      expect(before.user).toMatchObject({ connect_goal_id: null, connect_goal_offered: false });
      const first = await json(await offer());
      expect(first.created).toBe(true); expect(typeof first.goal_id).toBe('string');
      const second = await json(await offer());
      expect(second).toEqual({ goal_id: first.goal_id, created: false });
      const mine = (await goals()).filter((g) => g.title === connectGoalTitle);
      expect(mine).toHaveLength(1); expect(mine[0]!.id).toBe(first.goal_id); expect(mine[0]!.parent_id).toBeNull();
      const goal = (await json(await api(`goals/${first.goal_id}`))).goal;
      expect(goal.ideal).toContain('Claude に頼む'); expect(goal.body).toContain('--uninstall --remove-config');
      expect((await json(await api('auth/me'))).user).toMatchObject({ connect_goal_id: first.goal_id, connect_goal_offered: true });
      // 他の人には出ない
      expect((await goals(otherCookie))).toHaveLength(0);
    });

    it('同時に 2 回呼んでも 1 件', async () => {
      const results = await Promise.all([offer(), offer(), offer()]);
      const bodies = await Promise.all(results.map(json));
      expect(bodies.filter((b) => b.created)).toHaveLength(1);
      expect((await goals()).filter((g) => g.title === connectGoalTitle)).toHaveLength(1);
    });

    it('体は何も無いか recreate だけ。ほかは 400', async () => {
      expect((await offer(ownerCookie, { x: 1 })).status).toBe(400);
      expect((await offer(ownerCookie, { recreate: 'yes' })).status).toBe(400);
    });

    it('上限のときはゴールを作らず時刻だけ記録する（created:false・goal_id:null・次も作ろうとしない）', async () => {
      const env = { SIGNUP_MODE: 'open', FREE_GOAL_LIMIT: '1' };
      expect((await api('goals', 'POST', { title: '先の 1 件' }, ownerCookie, env)).status).toBe(201);
      expect(await json(await offer(ownerCookie, undefined, env))).toEqual({ goal_id: null, created: false });
      expect((await json(await api('auth/me'))).user).toMatchObject({ connect_goal_id: null, connect_goal_offered: true });
      // 上限が空いても、用意済みなので作らない
      expect(await json(await offer(ownerCookie, undefined, { SIGNUP_MODE: 'open', FREE_GOAL_LIMIT: '0' }))).toEqual({ goal_id: null, created: false });
      expect((await goals()).filter((g) => g.title === connectGoalTitle)).toHaveLength(0);
      // 作り直しは上限に当たれば 400 で今の上限の文
      const denied = await offer(ownerCookie, { recreate: true }, env);
      expect(denied.status).toBe(400);
      expect((await json(denied)).error).toContain('1 件までです');
      expect((await json(await offer(ownerCookie, { recreate: true }, { SIGNUP_MODE: 'open', FREE_GOAL_LIMIT: '0' }))).created).toBe(true);
    });

    it('recreate は、ゴールがあるうちは作らず、消したあとだけ新しく作って付け替える', async () => {
      const first = await json(await offer());
      expect(await json(await offer(ownerCookie, { recreate: true }))).toEqual({ goal_id: first.goal_id, created: false });
      expect((await api(`goals/${first.goal_id}`, 'DELETE')).status).toBe(204);
      const again = await json(await offer(ownerCookie, { recreate: true }));
      expect(again.created).toBe(true); expect(again.goal_id).not.toBe(first.goal_id);
      expect((await json(await api('auth/me'))).user.connect_goal_id).toBe(again.goal_id);
      expect((await goals()).filter((g) => g.title === connectGoalTitle)).toHaveLength(1);
    });
  });

  describe('状況', () => {
    it('鍵なし → 鍵あり → 引き換え後 → heartbeat 後（seen:true・test が queued）', async () => {
      expect((await api('connect-goal/status', 'GET', undefined, null)).status).toBe(401);
      expect(await status()).toEqual({ goal_id: null, code: null, machine: null, test: null });
      const goalId = (await json(await offer())).goal_id;
      expect(await status()).toEqual({ goal_id: goalId, code: null, machine: null, test: null });
      const issued = await json(await api('machine-connect-codes', 'POST', { goal_id: goalId }));
      const withCode = await status();
      expect(withCode.code).toEqual({ expires_at: issued.expires_at }); expect(withCode.machine).toBeNull();
      expect(JSON.stringify(withCode)).not.toMatch(/xb[cmk]_/);
      const redeemed = await json(await connect({ code: issued.code, name: '家のパソコン' }));
      const afterRedeem = await status();
      expect(afterRedeem.code).toBeNull();
      expect(afterRedeem.machine).toMatchObject({ id: redeemed.machine.id, name: '家のパソコン', seen: false }); expect(afterRedeem.test).toBeNull();
      expect((await heartbeat(redeemed.secret)).status).toBe(200);
      const after = await status();
      expect(after.machine.seen).toBe(true);
      expect(after.test).toMatchObject({ status: 'queued', error: null });
      expect(JSON.stringify(after)).not.toMatch(/xb[cmk]_/);
      // 他の人には何も出ない
      expect(await status(otherCookie)).toEqual({ goal_id: null, code: null, machine: null, test: null });
    });

    it('期限が切れた鍵は code に出ず、外したパソコンは machine が null', async () => {
      const goalId = (await json(await offer())).goal_id;
      await api('machine-connect-codes', 'POST', { goal_id: goalId });
      now = new Date(now.getTime() + 31 * 60000);
      expect((await status()).code).toBeNull();
      now = new Date('2026-12-17T01:00:00.000Z');
      const { machineId } = await connected();
      expect((await status()).machine?.id).toBe(machineId);
      expect((await api(`machines/${machineId}`, 'DELETE')).status).toBe(204);
      expect(await status()).toMatchObject({ machine: null, test: null });
    });
  });

  describe('テストの依頼', () => {
    it('初めての heartbeat で、そのパソコンあてに Haiku・low の依頼が 1 件できる。2 回目は増えない', async () => {
      const { goalId, secret, machineId } = await connected();
      expect((await heartbeat(secret)).status).toBe(200);
      expect((await post(secret, 'claim')).status).toBe(200);
      const list = (await json(await api(`goals/${goalId}/claude-requests`))).requests as Json[];
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ machine_id: machineId, target: 'machine', model: 'haiku', effort: 'low', text: connectTestText,
        requested_by: connectTestRequestedBy, requested_via: 'auto', status: 'running' });
    });

    it.each(['heartbeat', 'claim'])('署名を求めるパソコンが 1 台目なら、最初の %s で「依頼に署名を求める」が入り、確かめの依頼は署名待ちになる', async (path) => {
      const { secret } = await redeemed('家のパソコン');
      expect(await json(await api('signing'))).toEqual({ required: false });
      expect((await post(secret, path, { ids: [], running: 0, capacity: 1, sign: true })).status).toBe(path === 'claim' ? 204 : 200);
      expect(await json(await api('signing'))).toEqual({ required: true });
      expect((await status()).test).toMatchObject({ status: 'signing' });
      expect((await post(secret, 'claim', { running: 0, capacity: 1, sign: true })).status).toBe(204);
      expect(await stores.signing.required('other')).toBe(false);
      // 本人が画面で切ったあとは、パソコンの連絡で勝手に入れ直さない。
      expect((await api('signing', 'PUT', { required: false })).status).toBe(200);
      await post(secret, 'heartbeat', { ids: [], running: 0, capacity: 1, sign: true });
      expect(await json(await api('signing'))).toEqual({ required: false });
    });

    it('前からのパソコンがあれば、署名を求めるパソコンが来ても設定を変えない', async () => {
      await connected('前からのパソコン');
      const { secret } = await redeemed('新しいパソコン');
      await post(secret, 'heartbeat', { ids: [], running: 0, capacity: 1, sign: true });
      expect(await json(await api('signing'))).toEqual({ required: false });
    });

    it('sign が true でなければ何も変えず、パソコンからオフにする道は無い', async () => {
      const { secret } = await redeemed('家のパソコン');
      await post(secret, 'heartbeat', { ids: [], running: 0, capacity: 1, sign: 'true' });
      expect(await json(await api('signing'))).toEqual({ required: false });
      await api('signing', 'PUT', { required: true });
      const machine = (await stores.machines.listActive('owner'))[0]!;
      expect((await api(`machines/${machine.id}`, 'DELETE')).status).toBe(204);
      const next = await redeemed('次のパソコン');
      await post(next.secret, 'heartbeat', { ids: [], running: 0, capacity: 1, sign: false });
      expect(await json(await api('signing'))).toEqual({ required: true });
    });

    it('他人のゴールに結んだ鍵では、つながりの知らせもテストの依頼も作らない', async () => {
      const otherGoal = (await json(await api('goals', 'POST', { title: '他人のゴール' }, otherCookie))).goal;
      const issued = new Date(now.getTime() + 30 * 60000).toISOString();
      const hash = '0'.repeat(63) + '1';
      await stores.machineConnectCodes.issue({ id: crypto.randomUUID(), user_id: 'owner', token_hash: hash, goal_id: otherGoal.id, created_at: now.toISOString(), expires_at: issued }, now.toISOString());
      const machine = { id: crypto.randomUUID(), name: 'PC', created_at: now.toISOString(), last_seen_at: null, paused: 0 as const, revoked_at: null, running_count: 0, capacity: 1, box: 0 as const, vouch: 0 as const };
      expect(await stores.machineConnectCodes.redeem(hash, { ...machine, key_hash: '0'.repeat(64) }, now.toISOString())).toBe('created');
      expect((await stores.machines.find('owner', machine.id))?.id).toBe(machine.id);
      expect(await stores.claudeRequests.listVisible('owner')).toHaveLength(0);
      expect(await stores.claudeRequests.listVisible('other')).toHaveLength(0);
    });
  });

  describe('自動の完了とやり直し', () => {
    async function finishTest(secret: string, _goalId: string, result: Json) {
      const claimed = await json(await post(secret, 'claim'));
      expect(claimed.id).toBeTruthy();
      return post(secret, `requests/${claimed.id}/finish`, result);
    }
    const goalDone = async (goalId: string) => (await json(await api(`goals/${goalId}`))).goal.completed_at as string | null;

    it('テストの依頼が done で終わるとゴールが完了する', async () => {
      const { goalId, secret } = await connected();
      expect(await goalDone(goalId)).toBeNull();
      expect((await finishTest(secret, goalId, { status: 'done', result: 'テストOK', claude_session_id: '66666666-6666-4666-8666-666666666666' })).status).toBe(204);
      expect(await goalDone(goalId)).toBe(now.toISOString());
      expect((await status()).test).toMatchObject({ status: 'done' });
    });

    it('failed では完了せず、retest で新しい依頼ができる（それ以外は 409）', async () => {
      const { goalId, secret } = await connected();
      expect((await api('connect-goal/retest', 'POST', {}, null)).status).toBe(401);
      expect((await api('connect-goal/retest', 'POST', {})).status).toBe(409); // テストがまだ動く前
      expect((await finishTest(secret, goalId, { status: 'failed', result: '', error: 'ログインしていません' })).status).toBe(204);
      expect(await goalDone(goalId)).toBeNull();
      const failed = await status();
      expect(failed.test).toMatchObject({ status: 'failed', error: 'ログインしていません' });
      const retest = await api('connect-goal/retest', 'POST', {});
      expect(retest.status).toBe(201);
      const created = (await json(retest)).test;
      expect((await status()).test).toMatchObject({ id: created.id, status: 'queued' });
      expect((await api('connect-goal/retest', 'POST', {})).status).toBe(409);
      expect((await finishTest(secret, goalId, { status: 'done', result: 'テストOK', claude_session_id: '66666666-6666-4666-8666-666666666666' })).status).toBe(204);
      expect(await goalDone(goalId)).not.toBeNull();
      // 眠っているパソコンではやり直せない
      expect((await api('connect-goal/retest', 'POST', {})).status).toBe(409);
    });

    it('眠っている（3 分以上見に来ない）パソコンではやり直せない', async () => {
      const { goalId, secret } = await connected();
      expect((await finishTest(secret, goalId, { status: 'failed', result: '', error: 'x' })).status).toBe(204);
      now = new Date(now.getTime() + 10 * 60000);
      expect((await api('connect-goal/retest', 'POST', {})).status).toBe(409);
    });

    it('テストでない依頼が done になってもゴールは完了しない', async () => {
      const { goalId, secret, machineId } = await connected();
      await finishTest(secret, goalId, { status: 'failed', result: '', error: 'x' });
      const made = await json(await api(`goals/${goalId}/claude-requests`, 'POST', { machine_id: machineId, text: 'ふつうの依頼', model: 'sonnet' }));
      expect(made.request.id).toBeTruthy();
      expect((await finishTest(secret, goalId, { status: 'done', result: 'ok', claude_session_id: '66666666-6666-4666-8666-666666666666' })).status).toBe(204);
      expect(await goalDone(goalId)).toBeNull();
    });
  });
});
