import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type Bindings } from '../src/server/app';
import { freeGoalLimit, freeTeamLimit, isSignupOpen, isTrusted, readLimit, reachedLimit, signupIpHash } from '../src/server/access';
import { createMemoryStores } from '../src/server/stores/memory';
import { createSession } from '../src/server/session';
import type { Stores } from '../src/server/stores/types';
import type { CreatedApiKey } from '../src/shared/keys';
import { sqliteStores } from './today-sqlite';

const origin = 'https://xandurbolte.example';
const password = 'test-password-only';
const termsError = '利用規約とプライバシーの案内に同意してください。';
const totalError = 'いま新しい登録は受け付けていません。';
const dailyError = '今日の新しい登録の受け付けは上限に達しました。明日もう一度お試しください。';
const ipError = '短い間に登録が集中しています。1 時間ほどしてからもう一度お試しください。';
const goalError = '無料で作れるゴールは 100 件までです。いらないゴールを消すと、また作れます。';
const teamError = '無料で作れるグループは 3 個までです。いらないグループを消すと、また作れます。';
const grokError = 'Grok の API は、持ち主が許可した人だけが使えます。';
const updateError = '新しい版にできるのは、持ち主が許可した人だけです。';
const transcribeError = '文字起こしは、持ち主が許可した人だけが使えます。';
const ip = '203.0.113.7';
const MIN = 60_000, HOUR = 3_600_000;

/** 16kHz・1ch・16bit の無音の WAV を base64 で作る。 */
function wav(seconds: number): string {
  const dataBytes = Math.round(seconds * 16000 * 2);
  const bytes = new Uint8Array(44 + dataBytes), view = new DataView(bytes.buffer);
  const tag = (offset: number, text: string) => [...text].forEach((ch, i) => { bytes[offset + i] = ch.charCodeAt(0); });
  tag(0, 'RIFF'); view.setUint32(4, 36 + dataBytes, true); tag(8, 'WAVE'); tag(12, 'fmt '); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, 16000, true);
  view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  tag(36, 'data'); view.setUint32(40, dataBytes, true);
  let raw = '';
  for (let i = 0; i < bytes.length; i += 0x8000) raw += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(raw);
}

describe('許可の判定（登録を開く設定・trusted・上限の読み方）', () => {
  it('SIGNUP_MODE は前後の空白と大文字小文字を無視して open のときだけ開く', () => {
    for (const value of ['open', ' OPEN ', 'Open\n']) expect(isSignupOpen({ SIGNUP_MODE: value })).toBe(true);
    for (const value of [undefined, '', 'closed', 'opened', 'true', '1']) expect(isSignupOpen({ SIGNUP_MODE: value })).toBe(false);
    expect(isSignupOpen(undefined)).toBe(false);
  });
  it('trusted は、開いていなければ全員・開いていれば許可リスト（大文字・空白を無視）の人だけ', () => {
    expect(isTrusted({ ALLOWED_EMAILS: '' }, 'anyone@example.com')).toBe(true);
    expect(isTrusted({ SIGNUP_MODE: 'restricted', ALLOWED_EMAILS: 'a@example.com' }, 'b@example.com')).toBe(true);
    expect(isTrusted({ SIGNUP_MODE: 'open', ALLOWED_EMAILS: ' A@Example.com , x@example.com' }, ' a@EXAMPLE.com ')).toBe(true);
    expect(isTrusted({ SIGNUP_MODE: 'open', ALLOWED_EMAILS: 'a@example.com' }, 'b@example.com')).toBe(false);
    expect(isTrusted({ SIGNUP_MODE: 'open' }, 'b@example.com')).toBe(false);
  });
  it('無料のゴール・グループの上限の既定は 100 件・3 個。変数で変えられ、不正な値は既定に戻り、0 は使わない', () => {
    expect(freeGoalLimit({})).toBe(100);
    expect(freeTeamLimit({})).toBe(3);
    expect(freeGoalLimit({ FREE_GOAL_LIMIT: ' 250 ' })).toBe(250);
    expect(freeTeamLimit({ FREE_TEAM_LIMIT: 'abc' })).toBe(3);
    expect(freeGoalLimit({ FREE_GOAL_LIMIT: '0' })).toBe(0);
    expect(reachedLimit(100, 100)).toBe(true);
    expect(reachedLimit(99, 100)).toBe(false);
    expect(reachedLimit(10000, 0)).toBe(false);
  });

  it('上限は 0 以上の整数の文字列だけ有効（前後の空白は除く）。不正なら既定値、0 は使わない', () => {
    expect(readLimit(undefined, 7)).toBe(7);
    expect(readLimit(' 12 ', 7)).toBe(12);
    expect(readLimit('0', 7)).toBe(0);
    for (const bad of ['', 'abc', '-1', '1.5', '1e3', '+2', '１２', '99999999999999999999']) expect(readLimit(bad, 7), bad).toBe(7);
  });
  it('回線の印は 32 文字の 16 進で、生の IP を含まず、UTC の日付で変わる', async () => {
    const a = await signupIpHash(ip, new Date('2026-12-15T23:59:59.000Z'));
    const b = await signupIpHash(ip, new Date('2026-12-16T00:00:00.000Z'));
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(a).not.toContain(ip);
    expect(b).not.toBe(a);
    expect(await signupIpHash(ip, new Date('2026-12-15T00:00:00.000Z'))).toBe(a);
    expect(await signupIpHash('203.0.113.8', new Date('2026-12-15T00:00:00.000Z'))).not.toBe(a);
  });
});

describe.each(['memory', 'D1 SQL'] as const)('だれでも登録できる設定 (%s)', (kind) => {
  let stores: Stores;
  let app: ReturnType<typeof createApp>;
  let fixture: ReturnType<typeof sqliteStores> | undefined;
  let now: Date;
  let env: Partial<Bindings>;
  let aiCalls: unknown[];
  let fetcher: ReturnType<typeof vi.fn<typeof fetch>>;

  beforeEach(() => {
    now = new Date('2026-12-15T12:00:00.000Z');
    aiCalls = [];
    env = { SIGNUP_MODE: 'open', ALLOWED_EMAILS: 'owner@example.com', AI: { run: async (...args: unknown[]) => { aiCalls.push(args); return { text: '文字' }; } } as never };
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ merge_type: 'fast-forward' }));
    app = createApp({ stores, now: () => now, fetch: fetcher, grokWaitMs: 5, grokPollMs: 1 });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); fixture?.close(); });

  const json = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, ...headers }, body: JSON.stringify(body),
  });
  const register = (body: Record<string, unknown>, headers: Record<string, string> = {}, bindings: Partial<Bindings> = env) =>
    app.request(`${origin}/api/auth/register`, json(body, headers), bindings);
  const signup = (email: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}, bindings: Partial<Bindings> = env) =>
    register({ email, password, accept_terms: true, ...extra }, headers, bindings);
  const seedUser = (id: string, createdAt: Date, ipHash: string | null = null) => stores.users.create({
    id, email: `${id}@example.com`, password_hash: '', password_salt: '', password_iterations: 100000,
    created_at: createdAt.toISOString(), signup_ip_hash: ipHash,
  });
  const ago = (ms: number) => new Date(now.getTime() - ms);
  async function login(id: string): Promise<string> {
    if (!await stores.users.findById(id)) await seedUser(id, now);
    return `xb_session=${await createSession(stores.sessions, id, now)}`;
  }
  const api = (path: string, cookie: string, method = 'GET', body?: unknown, bindings: Partial<Bindings> = env) =>
    app.request(`${origin}/api/${path}`, { method, headers: { Cookie: cookie, Origin: origin, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, bindings);
  async function mcp(userId: string, name: string, args: Record<string, unknown>, bindings: Partial<Bindings> = env) {
    const cookie = await login(userId);
    const key: CreatedApiKey = await (await api('keys', cookie, 'POST', { name: '試験' })).json();
    const response = await app.request(`${origin}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${key.secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }, bindings);
    expect(response.status).toBe(200);
    const data = await response.json();
    return { isError: data.result.isError === true, value: JSON.parse(data.result.content[0].text) };
  }

  describe('登録', () => {
    it('開いていない（未設定・open 以外）サーバーは今までどおり。許可リスト外は 403・保存値も増えない', async () => {
      for (const mode of [undefined, 'closed', '']) {
        const closed = { ...env, SIGNUP_MODE: mode };
        const denied = await register({ email: 'stranger@example.com', password, accept_terms: true }, {}, closed);
        expect(denied.status).toBe(403);
        expect(await denied.json()).toEqual({ error: 'このメールアドレスでの登録は許可されていません。' });
        expect(await stores.users.findByEmail('stranger@example.com')).toBeNull();
      }
      const ok = await register({ email: 'owner@example.com', password }, { 'CF-Connecting-IP': ip }, { ...env, SIGNUP_MODE: undefined });
      expect(ok.status).toBe(201);
      expect((await ok.json()).user).toEqual({ id: expect.any(String), email: 'owner@example.com', trusted: true, connect_goal_id: null, connect_goal_offered: false, tutorial_step: 1 });
      const saved = await stores.users.findByEmail('owner@example.com');
      expect(saved?.signup_ip_hash ?? null).toBeNull();
      expect(saved?.terms_accepted_at ?? null).toBeNull();
    });

    it('開いていないサーバーの招待付き登録は今までどおり通る', async () => {
      const closed = { ...env, SIGNUP_MODE: undefined };
      const owner = await login('owner');
      const team = (await (await api('teams', owner, 'POST', { name: '家族', display_name: '持ち主' }, closed)).json()).team;
      const { secret } = await (await api(`teams/${team.id}/invitations`, owner, 'POST', { role: 'editor' }, closed)).json();
      const joined = await register({ email: 'guest@example.com', password, invite: secret, display_name: '客' }, {}, closed);
      expect(joined.status).toBe(201);
      expect((await joined.json()).user.trusted).toBe(true);
    });

    it('開いていれば許可リスト外でも登録でき、trusted は false・許可リストの人は true。同意の時刻が残る', async () => {
      const guest = await signup('Guest@Example.com');
      expect(guest.status).toBe(201);
      expect((await guest.json()).user).toEqual({ id: expect.any(String), email: 'guest@example.com', trusted: false, connect_goal_id: null, connect_goal_offered: false, tutorial_step: 1 });
      const owner = await signup('owner@example.com');
      expect(owner.status).toBe(201);
      expect((await owner.json()).user.trusted).toBe(true);
      const saved = await stores.users.findByEmail('guest@example.com');
      expect(saved?.terms_accepted_at).toBe(now.toISOString());
      expect(saved?.signup_ip_hash ?? null).toBeNull();
    });

    it('accept_terms が true（真偽値）でなければ 400。形の確認のあと・保存されない・同意すれば通る', async () => {
      for (const value of [undefined, false, 'true', 1, null]) {
        const response = await register({ email: 'a@example.com', password, ...(value === undefined ? {} : { accept_terms: value }) });
        expect(response.status, String(value)).toBe(400);
        expect(await response.json()).toEqual({ error: termsError });
      }
      const bad = await register({ email: 'a@example.com', password: 'short', accept_terms: true });
      expect((await bad.json()).error).toBe('メールアドレスと10〜200文字のパスワードを入力してください。');
      expect(await stores.users.findByEmail('a@example.com')).toBeNull();
      expect((await signup('a@example.com')).status).toBe(201);
    });

    it('同意の確認は招待の確認より前', async () => {
      const response = await register({ email: 'a@example.com', password, invite: 'x'.repeat(43), display_name: '客' });
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe(termsError);
    });

    it('開いていても、招待付きの登録は招待を確かめる（無効な招待は 404）', async () => {
      const response = await signup('a@example.com', { invite: 'x'.repeat(43), display_name: '客' });
      expect(response.status).toBe(404);
      expect(await stores.users.findByEmail('a@example.com')).toBeNull();
    });

    it('開いていて有効な招待があれば、招待で登録でき、許可リスト外は trusted false・印と同意も残る', async () => {
      const owner = await login('owner');
      const team = (await (await api('teams', owner, 'POST', { name: '家族', display_name: '持ち主' })).json()).team;
      const { secret } = await (await api(`teams/${team.id}/invitations`, owner, 'POST', { role: 'editor' })).json();
      const joined = await signup('guest@example.com', { invite: secret, display_name: '客' }, { 'CF-Connecting-IP': ip });
      expect(joined.status).toBe(201);
      expect((await joined.json()).user.trusted).toBe(false);
      const saved = await stores.users.findByEmail('guest@example.com');
      expect(saved?.terms_accepted_at).toBe(now.toISOString());
      expect(saved?.signup_ip_hash).toBe(await signupIpHash(ip, now));
    });

    it('回線の印は生の IP でなく、日をまたぐと別の印になる。ヘッダーが無ければ保存しない', async () => {
      await signup('a@example.com', {}, { 'CF-Connecting-IP': ip });
      const first = (await stores.users.findByEmail('a@example.com'))!.signup_ip_hash!;
      expect(first).toMatch(/^[0-9a-f]{32}$/);
      expect(first).not.toContain(ip);
      expect(first).toBe(await signupIpHash(ip, now));
      now = new Date('2026-12-16T01:00:00.000Z');
      await signup('b@example.com', {}, { 'CF-Connecting-IP': ip });
      const second = (await stores.users.findByEmail('b@example.com'))!.signup_ip_hash!;
      expect(second).toMatch(/^[0-9a-f]{32}$/);
      expect(second).not.toBe(first);
      await signup('c@example.com');
      expect((await stores.users.findByEmail('c@example.com'))!.signup_ip_hash ?? null).toBeNull();
    });
  });

  describe('登録の上限', () => {
    it('合計に達していたら 403 で、その人は残らない。許可リストの人は上限を超えても登録できる', async () => {
      env.SIGNUP_TOTAL_LIMIT = ' 2 ';
      await seedUser('u1', ago(48 * HOUR)); await seedUser('u2', ago(48 * HOUR));
      const response = await signup('late@example.com');
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: totalError });
      expect(await stores.users.findByEmail('late@example.com')).toBeNull();
      expect(await stores.users.countAll()).toBe(2);
      expect((await signup('owner@example.com')).status).toBe(201);
      expect(await stores.users.countAll()).toBe(3);
    });

    it('1 日（直近 24 時間）に達していたら 429。24 時間より前の分は数えない', async () => {
      env.SIGNUP_DAILY_LIMIT = '2';
      await seedUser('old1', ago(25 * HOUR)); await seedUser('old2', ago(30 * HOUR));
      await seedUser('new1', ago(23 * HOUR));
      expect((await signup('ok@example.com')).status).toBe(201);
      const response = await signup('late@example.com');
      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({ error: dailyError });
      expect(await stores.users.findByEmail('late@example.com')).toBeNull();
      expect((await signup('owner@example.com')).status).toBe(201);
      now = new Date(now.getTime() + 24 * HOUR + MIN);
      expect((await signup('tomorrow@example.com')).status).toBe(201);
    });

    it('同じ回線は 1 時間に 3 人まで（既定）。別の回線・1 時間より前・ヘッダー無しは数えない', async () => {
      const mine = await signupIpHash(ip, now);
      await seedUser('i1', ago(10 * MIN), mine); await seedUser('i2', ago(20 * MIN), mine); await seedUser('i3', ago(59 * MIN), mine);
      const blocked = await signup('late@example.com', {}, { 'CF-Connecting-IP': ip });
      expect(blocked.status).toBe(429);
      expect(await blocked.json()).toEqual({ error: ipError });
      expect(await stores.users.findByEmail('late@example.com')).toBeNull();
      expect((await signup('other@example.com', {}, { 'CF-Connecting-IP': '203.0.113.99' })).status).toBe(201);
      expect((await signup('noheader@example.com')).status).toBe(201);
      expect((await signup('owner@example.com', {}, { 'CF-Connecting-IP': ip })).status).toBe(201);
      now = new Date(now.getTime() + 2 * HOUR);
      expect((await signup('later@example.com', {}, { 'CF-Connecting-IP': ip })).status).toBe(201);
    });

    it('順番は 合計 → 1 日 → 同じ回線', async () => {
      const mine = await signupIpHash(ip, now);
      await seedUser('u1', ago(MIN), mine); await seedUser('u2', ago(MIN), mine);
      env.SIGNUP_IP_HOURLY_LIMIT = '1'; env.SIGNUP_DAILY_LIMIT = '1'; env.SIGNUP_TOTAL_LIMIT = '2';
      const headers = { 'CF-Connecting-IP': ip };
      expect((await signup('a@example.com', {}, headers)).status).toBe(403);
      env.SIGNUP_TOTAL_LIMIT = '3';
      const daily = await signup('a@example.com', {}, headers);
      expect(daily.status).toBe(429);
      expect((await daily.json()).error).toBe(dailyError);
      env.SIGNUP_DAILY_LIMIT = '0';
      expect((await (await signup('a@example.com', {}, headers)).json()).error).toBe(ipError);
    });

    it('0 は「その上限を使わない」。不正な値は既定値に戻る', async () => {
      Object.assign(env, { SIGNUP_TOTAL_LIMIT: '0', SIGNUP_DAILY_LIMIT: '0', SIGNUP_IP_HOURLY_LIMIT: '0' });
      for (let i = 0; i < 5; i++) expect((await signup(`z${i}@example.com`, {}, { 'CF-Connecting-IP': ip })).status).toBe(201);
      Object.assign(env, { SIGNUP_TOTAL_LIMIT: 'abc', SIGNUP_DAILY_LIMIT: '-3', SIGNUP_IP_HOURLY_LIMIT: '1.5' });
      // 回線の既定は 3 人。さっきの 5 人が同じ回線なので 429。
      const blocked = await signup('x@example.com', {}, { 'CF-Connecting-IP': ip });
      expect(blocked.status).toBe(429);
      expect((await blocked.json()).error).toBe(ipError);
      // 合計・1 日の既定（200・20）には 5 人では届かない。
      expect((await signup('y@example.com')).status).toBe(201);
    });

    it('既定の上限（合計 200・1 日 20）', async () => {
      for (let i = 0; i < 20; i++) await seedUser(`d${i}`, ago(MIN));
      expect((await (await signup('a@example.com')).json()).error).toBe(dailyError);
      for (let i = 0; i < 180; i++) await seedUser(`t${i}`, ago(48 * HOUR));
      expect((await (await signup('b@example.com')).json()).error).toBe(totalError);
    });

    it('同じメールの重複は今までどおり 409', async () => {
      expect((await signup('a@example.com')).status).toBe(201);
      expect((await signup('a@example.com')).status).toBe(409);
    });
  });

  describe('保存庫の数える関数', () => {
    it('全件・指定時刻以降・同じ回線の印の人数を数える', async () => {
      const t = new Date('2026-12-15T10:00:00.000Z');
      await seedUser('a', new Date(t.getTime() - HOUR), 'hash-1');
      await seedUser('b', t, 'hash-1');
      await seedUser('c', new Date(t.getTime() + HOUR), 'hash-2');
      await seedUser('d', new Date(t.getTime() + 2 * HOUR), null);
      expect(await stores.users.countAll()).toBe(4);
      expect(await stores.users.countCreatedSince(t.toISOString())).toBe(3);
      expect(await stores.users.countCreatedSince(new Date(t.getTime() + 3 * HOUR).toISOString())).toBe(0);
      expect(await stores.users.countCreatedSinceByIp('hash-1', t.toISOString())).toBe(1);
      expect(await stores.users.countCreatedSinceByIp('hash-1', new Date(t.getTime() - 2 * HOUR).toISOString())).toBe(2);
      expect(await stores.users.countCreatedSinceByIp('hash-2', t.toISOString())).toBe(1);
      expect(await stores.users.countCreatedSinceByIp('none', t.toISOString())).toBe(0);
    });

    it('ゴールとグループは、作った人の消されていない物だけを数える', async () => {
      await seedUser('a', now); await seedUser('b', now);
      const goal = (id: string, user: string) => ({
        id, user_id: user, parent_id: null, title: id, ideal: '', body: '', status: 'none' as const, due_date: null, completed_at: null, sort_order: 0,
        created_at: now.toISOString(), updated_at: now.toISOString(), deleted_at: null, last_ai_at: null, last_ai_name: null, team_id: null,
        assignee_user_id: null, updated_by_user_id: null,
      });
      await stores.goals.create(goal('g1', 'a')); await stores.goals.create(goal('g2', 'a')); await stores.goals.create(goal('g3', 'b'));
      await stores.goals.softDelete('a', 'g2', now.toISOString());
      expect(await stores.goals.countOwnedLive('a')).toBe(1);
      expect(await stores.goals.countOwnedLive('b')).toBe(1);
      expect(await stores.goals.countOwnedLive('nobody')).toBe(0);
      const member = (team: string) => ({ team_id: team, user_id: 'a', role: 'admin' as const, display_name: 'a', joined_at: now.toISOString(), invitation_id: null });
      for (const id of ['t1', 't2']) await stores.teams.create({ id, name: id, created_by: 'a', created_at: now.toISOString(), deleted_at: null }, member(id));
      expect(await stores.teams.countCreatedLive('a')).toBe(2);
      await stores.teams.softDelete('t2', now.toISOString());
      expect(await stores.teams.countCreatedLive('a')).toBe(1);
      expect(await stores.teams.countCreatedLive('b')).toBe(0);
    });
  });

  describe('trusted とログイン前の設定', () => {
    it('登録・ログイン・me のどれにも trusted が出る（開いていれば許可リストの人だけ true・開いていなければ全員 true）', async () => {
      for (const email of ['owner@example.com', 'guest@example.com']) expect((await signup(email)).status).toBe(201);
      const check = async (bindings: Partial<Bindings>, email: string, expected: boolean) => {
        const loggedIn = await app.request(`${origin}/api/auth/login`, json({ email, password }), bindings);
        expect(loggedIn.status).toBe(200);
        const body = await loggedIn.json();
        expect(body.user).toEqual({ id: expect.any(String), email, trusted: expected, connect_goal_id: null, connect_goal_offered: false, tutorial_step: 1 });
        const me = await app.request(`${origin}/api/auth/me`, { headers: { Cookie: loggedIn.headers.get('set-cookie')!.split(';')[0]! } }, bindings);
        expect((await me.json()).user).toEqual({ id: body.user.id, email, trusted: expected, connect_goal_id: null, connect_goal_offered: false, tutorial_step: 1 });
      };
      await check(env, 'owner@example.com', true);
      await check(env, 'guest@example.com', false);
      const closed = { ...env, SIGNUP_MODE: undefined };
      await check(closed, 'owner@example.com', true);
      await check(closed, 'guest@example.com', true);
    });

    it('GET /api/auth/config はログイン不要で、開いていれば open・そうでなければ restricted', async () => {
      const open = await app.request(`${origin}/api/auth/config`, {}, env);
      expect(open.status).toBe(200);
      expect(await open.json()).toEqual({ signup: 'open', terms_url: '/legal.html' });
      for (const mode of [undefined, 'closed', '']) {
        const response = await app.request(`${origin}/api/auth/config`, {}, { ...env, SIGNUP_MODE: mode });
        expect(await response.json()).toEqual({ signup: 'restricted', terms_url: '/legal.html' });
      }
    });
  });

  describe('持ち主だけの機能', () => {
    const updateEnv = (): Partial<Bindings> => ({ ...env, UPDATE_GITHUB_TOKEN: 'fake-token', UPDATE_REPO_URL: 'https://github.com/my-name/my-repo' });
    const grokResponse = () => Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'X の話題です。', annotations: [] }] }] });

    it('更新: 許可していない人は can_update が false で apply は 403（GitHub を呼ばない）。許可した人は今までどおり', async () => {
      const guest = await login('guest'), owner = await login('owner');
      const bindings = updateEnv();
      expect((await (await api('update/status', guest, 'GET', undefined, bindings)).json()).can_update).toBe(false);
      const denied = await api('update/apply', guest, 'POST', {}, bindings);
      expect(denied.status).toBe(403);
      expect(await denied.json()).toEqual({ error: updateError });
      expect(fetcher).not.toHaveBeenCalled();
      expect((await (await api('update/status', owner, 'GET', undefined, bindings)).json()).can_update).toBe(true);
      expect((await api('update/apply', owner, 'POST', {}, bindings)).status).toBe(200);
      expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it('更新: 開いていないサーバーでは、許可リストがあれば一覧外の人は更新できない', async () => {
      const guest = await login('guest');
      const bindings = { ...updateEnv(), SIGNUP_MODE: undefined };
      expect((await (await api('update/status', guest, 'GET', undefined, bindings)).json()).can_update).toBe(false);
      expect((await api('update/apply', guest, 'POST', {}, bindings)).status).toBe(403);
      expect(fetcher).toHaveBeenCalledTimes(0);
    });

    it('Grok の API: 許可していない人は設定の確認より先に断られ、API を呼ばない。許可した人は通る', async () => {
      fetcher.mockImplementation(async () => grokResponse());
      const bindings = { ...env, XAI_API_KEY: 'test-key' };
      const denied = await mcp('guest', 'ask_grok', { question: '話題は？' }, bindings);
      expect(denied.isError).toBe(true);
      expect(denied.value).toEqual({ error: grokError });
      const unset = await mcp('guest', 'ask_grok', { question: '話題は？' }, { ...env, XAI_API_KEY: undefined });
      expect(unset.value).toEqual({ error: grokError });
      expect(fetcher).not.toHaveBeenCalled();
      const allowed = await mcp('owner', 'ask_grok', { question: '話題は？' }, bindings);
      expect(allowed.isError).toBe(false);
      expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it('Grok の API: 開いていないサーバーでは、だれでも今までどおり', async () => {
      fetcher.mockImplementation(async () => grokResponse());
      const result = await mcp('guest', 'ask_grok', { question: '話題は？' }, { ...env, SIGNUP_MODE: undefined, XAI_API_KEY: 'test-key' });
      expect(result.isError).toBe(false);
      expect(fetcher).toHaveBeenCalledTimes(1);
    });

    it('Grok Bot の持ち主は、許可リストに無くても Bot を使える（API の断りは Bot に掛からない）', async () => {
      fetcher.mockImplementation(async () => new Response('{}', { status: 200 }));
      const bindings = { ...env, GROKBOT_WEBHOOK_URL: 'https://bot.example/hook', GROKBOT_WEBHOOK_KEY: 'bot-key', GROKBOT_OWNER_USER_ID: 'guest' };
      const result = await mcp('guest', 'ask_grok', { question: '話題は？' }, bindings);
      expect(result.value.error).not.toBe(grokError);
      expect(fetcher).toHaveBeenCalledTimes(1);
    });

    async function minutesFor(cookie: string) {
      const team = (await (await api('teams', cookie, 'POST', { name: '家族', display_name: '持ち主' })).json()).team;
      const minutes = (await (await api(`teams/${team.id}/minutes`, cookie, 'POST', { title: '定例', held_on: '2026-12-15' })).json()).minutes;
      return `teams/${team.id}/minutes/${minutes.id}/transcribe`;
    }

    it('文字起こし: 許可していない人は 403 で AI を呼ばない。許可した人は通る', async () => {
      const guest = await login('guest'), owner = await login('owner');
      const denied = await api(await minutesFor(guest), guest, 'POST', { audio: wav(1) });
      expect(denied.status).toBe(403);
      expect(await denied.json()).toEqual({ error: transcribeError });
      expect(aiCalls).toHaveLength(0);
      expect((await api(await minutesFor(owner), owner, 'POST', { audio: wav(1) })).status).toBe(200);
      expect(aiCalls).toHaveLength(1);
    });

    it('文字起こし: 開いていないサーバーでは、だれでも今までどおり', async () => {
      const guest = await login('guest');
      expect((await api(await minutesFor(guest), guest, 'POST', { audio: wav(1) }, { ...env, SIGNUP_MODE: undefined })).status).toBe(200);
      expect(aiCalls).toHaveLength(1);
    });
  });

  describe('量の上限（許可していない人だけ）', () => {
    /** 上限に近い数を、その人が作ったゴールとして直接入れる。 */
    async function seedGoals(userId: string, count: number) {
      if (fixture) {
        fixture.sqlite.prepare(`WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < ?)
          INSERT INTO goals (id, user_id, team_id, parent_id, title, sort_order, created_at, updated_at)
          SELECT ? || n, ?, NULL, NULL, 'x', n, ?, ? FROM numbers`).run(count, `${userId}-`, userId, now.toISOString(), now.toISOString());
      } else {
        for (let i = 1; i <= count; i++) {
          await stores.goals.create({ id: `${userId}-${i}`, user_id: userId, parent_id: null, title: 'x', ideal: '', body: '', status: 'none', due_date: null,
            completed_at: null, sort_order: 0, created_at: now.toISOString(), updated_at: now.toISOString(), deleted_at: null, last_ai_at: null,
            last_ai_name: null, team_id: null, assignee_user_id: null, updated_by_user_id: null });
        }
      }
    }
    const createGoal = (cookie: string, bindings: Partial<Bindings> = env) => api('goals', cookie, 'POST', { title: '新しいゴール' }, bindings);

    it('個人のゴール: 99 件までは作れ、100 件に達したら 400。消した分は数えない。許可した人は超えられる', async () => {
      const guest = await login('guest'), owner = await login('owner');
      await seedGoals('guest', 99);
      expect((await createGoal(guest)).status).toBe(201);
      const denied = await createGoal(guest);
      expect(denied.status).toBe(400);
      expect(await denied.json()).toEqual({ error: goalError });
      await stores.goals.softDelete('guest', 'guest-1', now.toISOString());
      expect((await createGoal(guest)).status).toBe(201);
      await login('owner');
      await seedGoals('owner', 100);
      expect((await createGoal(owner)).status).toBe(201);
    });

    it('開いていないサーバーでは、だれも上限を受けない', async () => {
      const guest = await login('guest');
      await seedGoals('guest', 100);
      expect((await createGoal(guest, { ...env, SIGNUP_MODE: undefined })).status).toBe(201);
    });

    it('グループのゴールと MCP の create_goal も同じ上限を受ける（自分が作ったゴールの合計）', async () => {
      const guest = await login('guest');
      const team = (await (await api('teams', guest, 'POST', { name: '家族', display_name: '客' })).json()).team;
      await seedGoals('guest', 100);
      const denied = await api(`teams/${team.id}/goals`, guest, 'POST', { title: 'グループのゴール' });
      expect(denied.status).toBe(400);
      expect(await denied.json()).toEqual({ error: goalError });
      const viaMcp = await mcp('guest', 'create_goal', { title: 'MCP のゴール' });
      expect(viaMcp.isError).toBe(true);
      expect(viaMcp.value).toEqual({ error: goalError });
      const viaMcpTeam = await mcp('guest', 'create_goal', { title: 'MCP のグループのゴール', team_id: team.id });
      expect(viaMcpTeam.value).toEqual({ error: goalError });
      await login('owner');
      await seedGoals('owner', 100);
      expect((await mcp('owner', 'create_goal', { title: '持ち主の MCP' })).isError).toBe(false);
    });

    it('グループ: 作った消されていない物が 3 個に達したら 400。消した分は数えない。許可した人は超えられる', async () => {
      const guest = await login('guest'), owner = await login('owner');
      const make = (cookie: string, name: string) => api('teams', cookie, 'POST', { name, display_name: '自分' });
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) { const r = await make(guest, `g${i}`); expect(r.status).toBe(201); ids.push((await r.json()).team.id); }
      const denied = await make(guest, 'g3');
      expect(denied.status).toBe(400);
      expect(await denied.json()).toEqual({ error: teamError });
      expect((await api(`teams/${ids[0]}`, guest, 'DELETE')).status).toBe(204);
      expect((await make(guest, 'g6')).status).toBe(201);
      for (let i = 0; i < 6; i++) expect((await make(owner, `o${i}`)).status).toBe(201);
      expect((await make(guest, 'g7')).status).toBe(400);
    });

    it('ゴールとグループの上限の数は環境変数で変えられる。0 は上限なし', async () => {
      const guest = await login('guest');
      await seedGoals('guest', 5);
      expect((await createGoal(guest, { ...env, FREE_GOAL_LIMIT: '5' })).status).toBe(400);
      expect((await createGoal(guest, { ...env, FREE_GOAL_LIMIT: '6' })).status).toBe(201);
      expect((await createGoal(guest, { ...env, FREE_GOAL_LIMIT: '0' })).status).toBe(201);
      const denied = await createGoal(guest, { ...env, FREE_GOAL_LIMIT: '6' });
      expect(await denied.json()).toEqual({ error: '無料で作れるゴールは 6 件までです。いらないゴールを消すと、また作れます。' });
      const make = (name: string, bindings: Partial<Bindings>) => api('teams', guest, 'POST', { name, display_name: '自分' }, bindings);
      expect((await make('t1', { ...env, FREE_TEAM_LIMIT: '1' })).status).toBe(201);
      expect((await make('t2', { ...env, FREE_TEAM_LIMIT: '1' })).status).toBe(400);
      expect((await make('t3', { ...env, FREE_TEAM_LIMIT: '0' })).status).toBe(201);
    });

    it('開いていないサーバーでは、グループの数に上限が無い', async () => {
      const guest = await login('guest');
      for (let i = 0; i < 6; i++) expect((await api('teams', guest, 'POST', { name: `g${i}`, display_name: '自分' }, { ...env, SIGNUP_MODE: undefined })).status).toBe(201);
    });
  });

  describe('同時の申し込み・作成でも上限を超えない（1 回の書き込みで数えて作る）', () => {
    const statuses = (responses: Response[]) => responses.map((response) => response.status).sort();
    // 本物の D1 は 1 回ごとに通信を待つので、その間にほかの申し込みが割り込む。テストの保管庫は待たないので、
    // 呼び出しのたびに一拍置いて同じ割り込みを起こす（数えてから作る作りだと、ここで上限を超える）。
    const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    function slow(target: Stores): Stores {
      return new Proxy(target, { get: (stores, part: string) => new Proxy(stores[part as keyof Stores] as object, {
        get: (store, method: string) => {
          const value = (store as Record<string, unknown>)[method];
          return typeof value === 'function' ? async (...args: unknown[]) => { await tick(); return value.apply(store, args); } : value;
        },
      }) });
    }
    beforeEach(() => { app = createApp({ stores: slow(stores), now: () => now, fetch: fetcher, grokWaitMs: 5, grokPollMs: 1 }); });

    it('合計の上限 1 に、同時に 10 件申し込むと 1 件だけ通り、残りは 403。ユーザーは 1 人だけ', async () => {
      env.SIGNUP_TOTAL_LIMIT = '1';
      const responses = await Promise.all(Array.from({ length: 10 }, (_, i) => signup(`rush${i}@example.com`)));
      expect(statuses(responses)).toEqual([201, ...Array(9).fill(403)]);
      for (const response of responses.filter((r) => r.status === 403)) expect(await response.json()).toEqual({ error: totalError });
      expect(await stores.users.countAll()).toBe(1);
    });

    it('1 日の上限 1・同じ回線の上限 1 も、同時の 10 件で 1 件だけ通る', async () => {
      env.SIGNUP_DAILY_LIMIT = '1';
      const daily = await Promise.all(Array.from({ length: 10 }, (_, i) => signup(`day${i}@example.com`)));
      expect(statuses(daily)).toEqual([201, ...Array(9).fill(429)]);
      expect(await stores.users.countCreatedSince(ago(HOUR).toISOString())).toBe(1);
      env.SIGNUP_DAILY_LIMIT = '0'; env.SIGNUP_IP_HOURLY_LIMIT = '1';
      const headers = { 'CF-Connecting-IP': ip };
      const sameLine = await Promise.all(Array.from({ length: 10 }, (_, i) => signup(`line${i}@example.com`, {}, headers)));
      expect(statuses(sameLine)).toEqual([201, ...Array(9).fill(429)]);
      for (const response of sameLine.filter((r) => r.status === 429)) expect(await response.json()).toEqual({ error: ipError });
      expect(await stores.users.countCreatedSinceByIp(await signupIpHash(ip, now), ago(HOUR).toISOString())).toBe(1);
    });

    it('招待つきの登録も、同時の 10 件で 1 件だけ通る。通らなかった招待は使われずに残る', async () => {
      const owner = await login('owner');
      const team = (await (await api('teams', owner, 'POST', { name: '家族', display_name: '持ち主' })).json()).team;
      const secrets: string[] = [];
      for (let i = 0; i < 10; i++) secrets.push((await (await api(`teams/${team.id}/invitations`, owner, 'POST', { role: 'editor' })).json()).secret);
      env.SIGNUP_TOTAL_LIMIT = '2'; // 持ち主で 1 人。あと 1 人だけ入れる。
      const responses = await Promise.all(secrets.map((secret, i) => signup(`invited${i}@example.com`, { invite: secret, display_name: `客${i}` })));
      expect(statuses(responses)).toEqual([201, ...Array(9).fill(403)]);
      expect(await stores.users.countAll()).toBe(2);
      const invitations = (await (await api(`teams/${team.id}/invitations`, owner)).json()).invitations as { used_at: string | null }[];
      expect(invitations.filter((item) => item.used_at !== null)).toHaveLength(1);
      expect((await (await api(`teams/${team.id}/members`, owner)).json()).members).toHaveLength(2);
    });

    it('上限に達した後の重複メールは今までどおり上限の答え。上限に余裕があれば 409', async () => {
      expect((await signup('a@example.com')).status).toBe(201);
      expect((await signup('a@example.com')).status).toBe(409);
      env.SIGNUP_TOTAL_LIMIT = '1';
      expect((await signup('a@example.com')).status).toBe(403);
    });

    it('ゴール: 上限まで残り 1 件のとき、同時に 10 件作っても 1 件だけ通る（個人・グループ・MCP の窓口どれも）', async () => {
      const guest = await login('guest');
      const team = (await (await api('teams', guest, 'POST', { name: '家族', display_name: '客' })).json()).team;
      const bindings = { ...env, FREE_GOAL_LIMIT: '5' };
      const make = (i: number) => i % 2 === 0
        ? api('goals', guest, 'POST', { title: `個人${i}` }, bindings)
        : api(`teams/${team.id}/goals`, guest, 'POST', { title: `グループ${i}` }, bindings);
      for (let i = 0; i < 4; i++) expect((await make(i)).status).toBe(201);
      const responses = await Promise.all(Array.from({ length: 10 }, (_, i) => make(i)));
      expect(statuses(responses)).toEqual([201, ...Array(9).fill(400)]);
      expect(await stores.goals.countOwnedLive('guest')).toBe(5);
      const viaMcp = await mcp('guest', 'create_goal', { title: 'MCP' }, bindings);
      expect(viaMcp.value).toEqual({ error: '無料で作れるゴールは 5 件までです。いらないゴールを消すと、また作れます。' });
    });

    it('グループ: 上限 3 に、同時に 10 個作っても 3 個だけ通る', async () => {
      const guest = await login('guest');
      const responses = await Promise.all(Array.from({ length: 10 }, (_, i) => api('teams', guest, 'POST', { name: `g${i}`, display_name: '自分' })));
      expect(statuses(responses)).toEqual([201, 201, 201, ...Array(7).fill(400)]);
      expect(await stores.teams.countCreatedLive('guest')).toBe(3);
      expect((await (await api('teams', guest)).json()).teams).toHaveLength(3);
    });

    it('上限で作らなかった子のゴールは、親が今日のToDoにあっても ToDo に入らず、エラーにもならない', async () => {
      const guest = await login('guest');
      const bindings = { ...env, FREE_GOAL_LIMIT: '1' };
      const parent = (await (await api('goals', guest, 'POST', { title: '親' }, bindings)).json()).goal;
      expect((await api('today', guest, 'POST', { goal_id: parent.id })).status).toBe(201);
      const denied = await api('goals', guest, 'POST', { title: '子', parent_id: parent.id }, bindings);
      expect(denied.status).toBe(400);
      expect((await (await api('today', guest)).json()).todos.map((todo: { goal_id: string }) => todo.goal_id)).toEqual([parent.id]);
    });
  });

  describe('無料の上限で数えないゴール（画面から見えない物）', () => {
    const createGoal = (cookie: string, body: Record<string, unknown> = { title: '新しいゴール' }) => api('goals', cookie, 'POST', body, { ...env, FREE_GOAL_LIMIT: '5' });

    it('グループを消すと、その中のゴールは数えず、また作れる（グループのゴールが上限いっぱいでも）', async () => {
      const guest = await login('guest');
      const team = (await (await api('teams', guest, 'POST', { name: '家族', display_name: '客' })).json()).team;
      for (let i = 0; i < 5; i++) {
        expect((await api(`teams/${team.id}/goals`, guest, 'POST', { title: `グループ${i}` }, { ...env, FREE_GOAL_LIMIT: '5' })).status).toBe(201);
      }
      expect(await stores.goals.countOwnedLive('guest')).toBe(5);
      expect((await createGoal(guest)).status).toBe(400);
      expect((await api(`teams/${team.id}`, guest, 'DELETE')).status).toBe(204);
      expect(await stores.goals.countOwnedLive('guest')).toBe(0);
      expect((await createGoal(guest)).status).toBe(201);
      const other = (await (await api('teams', guest, 'POST', { name: '仕事', display_name: '客' })).json()).team;
      expect((await api(`teams/${other.id}/goals`, guest, 'POST', { title: '新しいグループのゴール' }, { ...env, FREE_GOAL_LIMIT: '5' })).status).toBe(201);
    });

    it('消した親の下にあるゴール（画面に出ず消せない物）は数えない。個人もグループも', async () => {
      const guest = await login('guest');
      const root = (await (await createGoal(guest, { title: '親' })).json()).goal;
      for (let i = 0; i < 3; i++) expect((await createGoal(guest, { title: `子${i}`, parent_id: root.id })).status).toBe(201);
      expect(await stores.goals.countOwnedLive('guest')).toBe(4);
      expect((await api(`goals/${root.id}`, guest, 'DELETE')).status).toBe(204);
      expect(await stores.goals.countOwnedLive('guest')).toBe(0);
      const team = (await (await api('teams', guest, 'POST', { name: '家族', display_name: '客' })).json()).team;
      const teamRoot = (await (await api(`teams/${team.id}/goals`, guest, 'POST', { title: '親' })).json()).goal;
      await api(`teams/${team.id}/goals`, guest, 'POST', { title: '子', parent_id: teamRoot.id });
      expect(await stores.goals.countOwnedLive('guest')).toBe(2);
      expect((await api(`teams/${team.id}/goals/${teamRoot.id}`, guest, 'DELETE')).status).toBe(204);
      expect(await stores.goals.countOwnedLive('guest')).toBe(0);
      for (let i = 0; i < 5; i++) expect((await createGoal(guest)).status).toBe(201);
      expect((await createGoal(guest)).status).toBe(400);
    });

    it('ほかの人が作ったゴールは数えず、完了したゴールは数える。グループに残っている自分のゴールは数える', async () => {
      const guest = await login('guest'), owner = await login('owner');
      const team = (await (await api('teams', owner, 'POST', { name: '家族', display_name: '持ち主' })).json()).team;
      const { secret } = await (await api(`teams/${team.id}/invitations`, owner, 'POST', { role: 'editor' })).json();
      expect((await api('invitations/accept', guest, 'POST', { token: secret, display_name: '客' })).status).toBe(201);
      const ownerRoot = (await (await api(`teams/${team.id}/goals`, owner, 'POST', { title: '持ち主の親' })).json()).goal;
      await api(`teams/${team.id}/goals`, guest, 'POST', { title: '客の子', parent_id: ownerRoot.id });
      await api(`teams/${team.id}/goals`, owner, 'POST', { title: '持ち主の子', parent_id: ownerRoot.id });
      const done = (await (await createGoal(guest, { title: '終わった' })).json()).goal;
      expect((await api(`goals/${done.id}`, guest, 'PATCH', { completed: true })).status).toBe(200);
      expect(await stores.goals.countOwnedLive('guest')).toBe(2);
      expect(await stores.goals.countOwnedLive('owner')).toBe(2);
    });
  });
});
