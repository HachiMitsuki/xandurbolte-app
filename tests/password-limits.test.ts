import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createApp } from '../src/server/app';
import { hashPassword } from '../src/server/password';
import { createPasswordSession, createSession, newSession } from '../src/server/session';
import { createMemoryStores } from '../src/server/stores/memory';
import type { Stores } from '../src/server/stores/types';
import { passwordProblem, PasswordSettings } from '../src/client/PasswordSettings';
import { sqliteStores } from './today-sqlite';

const origin = 'https://yuirelay.example';
const password = 'correct horse battery', wrong = 'wrong horse battery', fresh = 'fresh horse battery';
const stored = await hashPassword(password);
const minute = 60_000;

describe.each(['memory', 'D1 SQL'] as const)('パスワードの回数制限と変更 (%s)', (kind) => {
  let fixture: ReturnType<typeof sqliteStores> | undefined, stores: Stores, app: ReturnType<typeof createApp>, now: Date;
  beforeEach(async () => {
    now = new Date('2026-12-22T23:50:00.000Z');
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    app = createApp({ stores, now: () => now });
    for (const id of ['owner', 'other']) {
      await stores.users.create({ id, email: `${id}@example.com`, password_hash: stored.hash, password_salt: stored.salt,
        password_iterations: stored.iterations, created_at: now.toISOString() });
    }
  });
  afterEach(() => fixture?.close());

  const wait = (ms: number) => { now = new Date(now.getTime() + ms); };
  const post = (path: string, body: unknown, ip = '192.0.2.1', headers: Record<string, string> = {}) => app.request(`${origin}/api/${path}`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'CF-Connecting-IP': ip, ...headers }, body: JSON.stringify(body),
  });
  const login = (word = wrong, ip = '192.0.2.1', email = 'owner@example.com') => post('auth/login', { email, password: word }, ip);
  const session = async (id = 'owner') => 'xb_session=' + await createSession(stores.sessions, id, now);
  const change = (cookie: string, current = password, next = fresh, ip = '192.0.2.1') => post('auth/password', { current, password: next }, ip, { Cookie: cookie });
  const me = async (cookie: string) => (await app.request(`${origin}/api/auth/me`, { headers: { Cookie: cookie } })).status;
  const statuses = async (count: number, run: () => Response | Promise<Response>) => {
    const all: number[] = [];
    for (let i = 0; i < count; i++) all.push((await run()).status);
    return all;
  };

  it('5 回間違えると、合っているパスワードも 15 分は確かめない。待つ時間を答える', async () => {
    expect(await statuses(4, login)).toEqual([401, 401, 401, 401]);
    wait(5 * minute);
    expect((await login()).status).toBe(401);
    const blocked = await login(password);
    expect(blocked.status).toBe(429);
    // 最初の失敗から 15 分（5 分たっているので、あと 10 分）。
    expect(blocked.headers.get('Retry-After')).toBe('600');
    expect((await blocked.json() as { error: string }).error).toContain('あと 10 分ほど');
    expect(blocked.headers.get('Set-Cookie')).toBeNull();
    // 日付（UTC）をまたいでも続けて数える。止めている間の試しは数えない。
    wait(9 * minute);
    expect((await login(password)).status).toBe(429);
    wait(1 * minute);
    expect((await login(password)).status).toBe(200);
  });

  it('合っていれば数を戻す', async () => {
    for (let round = 0; round < 3; round++) {
      expect(await statuses(4, login)).toEqual([401, 401, 401, 401]);
      expect((await login(password)).status).toBe(200);
    }
  });

  it('同時に送っても 5 回までしか確かめない', async () => {
    const all = await Promise.all(Array.from({ length: 12 }, () => login()));
    expect(all.map((r) => r.status).sort()).toEqual([...Array(5).fill(401), ...Array(7).fill(429)]);
  });

  it('登録の無いメールも同じ答えになる', async () => {
    const answers = async (email: string) => {
      const all = [];
      for (let i = 0; i < 6; i++) { const r = await login(wrong, '192.0.2.9', email); all.push([r.status, await r.text(), r.headers.get('Retry-After')]); }
      return all;
    };
    expect(await answers('nobody@example.com')).toEqual(await answers('owner@example.com'));
  });

  it('ほかの人・ほかの回線は止めない。IPv6 は /64 ごとに数える', async () => {
    await statuses(5, () => login(wrong, '2001:db8:1:2::1'));
    expect((await login(password, '2001:db8:1:2:ffff::9')).status).toBe(429);
    expect((await login(password, '2001:db8:1:3::1')).status).toBe(200);
    expect((await login(password, '2001:db8:1:2::1', 'other@example.com')).status).toBe(200);
  });

  it('1 つの回線からは、メールを変えても 1 時間に 40 回まで', async () => {
    let n = 0;
    expect(new Set(await statuses(40, () => login(wrong, '192.0.2.1', `user${n++}@example.com`)))).toEqual(new Set([401]));
    expect((await login(password)).status).toBe(429);
    expect((await login(password, '192.0.2.2')).status).toBe(200);
    wait(60 * minute);
    expect((await login(password)).status).toBe(200);
  });

  it('1 人には、回線を変えても 1 時間に 50 回まで。ログイン中の人のパスワード変更は止まらない', async () => {
    const cookie = await session();
    let n = 0;
    expect(new Set(await statuses(50, () => login(wrong, `198.51.100.${n++ % 25}`)))).toEqual(new Set([401]));
    expect((await login(password, '203.0.113.1')).status).toBe(429);
    expect((await change(cookie, password, fresh, '203.0.113.1')).status).toBe(200);
  });

  it('AI アプリの許可の画面も同じ数に入る', async () => {
    const redirect = 'https://client.example/callback';
    await stores.oauth.createClient({ id: 'xba_client', client_name: 'App', redirect_uris: [redirect], token_endpoint_auth_method: 'none',
      secret_hash: null, registration_ip_hash: null, created_at: now.toISOString() }, { hourly: 0, hourlySince: '', countHashes: ['none'] });
    const allow = (word: string) => app.request(`${origin}/oauth/authorize`, { method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded', 'CF-Connecting-IP': '192.0.2.1' },
      body: new URLSearchParams({ client_id: 'xba_client', redirect_uri: redirect, response_type: 'code', code_challenge: 'a'.repeat(43),
        code_challenge_method: 'S256', email: 'owner@example.com', password: word, decision: 'allow' }).toString() });
    expect(await statuses(3, () => allow(wrong))).toEqual([401, 401, 401]);
    expect(await statuses(2, login)).toEqual([401, 401]);
    const blocked = await allow(password);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('Retry-After')).toBe('900');
    expect(await blocked.text()).toContain('いまは確かめを止めています');
    expect((await login(password)).status).toBe(429);
  });

  it('パスキーを足すときと、パスワードを変えるときの確かめは、同じ数に入る', async () => {
    const cookie = await session();
    const add = (word: string) => post('passkeys/options', { password: word }, '192.0.2.1', { Cookie: cookie });
    expect(await statuses(3, () => add(wrong))).toEqual([403, 403, 403]);
    expect(await statuses(2, () => change(cookie, wrong))).toEqual([403, 403]);
    expect((await add(password)).status).toBe(429);
    const blocked = await change(cookie);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('Retry-After')).toBe('900');
    // ログインの数とは別。
    expect((await login(password)).status).toBe(200);
  });

  it('変えると新しいパスワードだけが使え、ほかの端末のログインは切れる', async () => {
    const here = await session(), there = await session(), other = await session('other');
    const response = await change(here);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ changed: true });
    const header = response.headers.get('Set-Cookie')!;
    for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/', 'Max-Age=2592000']) expect(header).toContain(attribute);
    expect([await me(here), await me(there), await me(other), await me(header.split(';')[0]!)]).toEqual([401, 401, 200, 200]);
    expect((await login(password)).status).toBe(401);
    expect((await login(fresh)).status).toBe(200);
    expect((await login(password, '192.0.2.1', 'other@example.com')).status).toBe(200);
  });

  it('変えられないとき', async () => {
    const cookie = await session();
    const error = async (response: Response) => [response.status, (await response.json() as { error: string }).error];
    expect(await error(await change(cookie, wrong))).toEqual([403, '今のパスワードが正しくありません。']);
    expect(await error(await change(cookie, 'x'.repeat(201)))).toEqual([403, '今のパスワードが正しくありません。']);
    expect((await change(cookie, password, 'short')).status).toBe(400);
    expect((await change(cookie, password, 'x'.repeat(201))).status).toBe(400);
    expect((await change(cookie, password, password)).status).toBe(400);
    expect((await post('auth/password', { current: password, password: fresh, email: 'x' }, '192.0.2.1', { Cookie: cookie })).status).toBe(400);
    expect((await change('')).status).toBe(401);
    expect((await post('auth/password', { current: password, password: fresh }, '192.0.2.1', { Cookie: cookie, Authorization: 'Bearer xbk_x' })).status).toBe(401);
    expect((await post('auth/password', { current: password, password: fresh }, '192.0.2.1', { Cookie: cookie, Origin: 'https://evil.example' })).status).toBe(403);
    expect(await me(cookie)).toBe(200);
    expect((await login(password)).status).toBe(200);
  });

  it('同時に 2 つ変えても、通るのは 1 つ', async () => {
    const cookies = [await session(), await session()];
    const all = await Promise.all([change(cookies[0]!, password, fresh), change(cookies[1]!, password, 'another horse battery')]);
    expect(all.map((r) => r.status).filter((s) => s === 200)).toHaveLength(1);
  });

  it('確かめている間にパスワードが変わったら、前のパスワードのログインは作らない', async () => {
    const read = (await stores.users.findById('owner'))!;
    expect((await change(await session())).status).toBe(200);
    expect(await createPasswordSession(stores.sessions, read, now)).toBeNull();
    expect(await createPasswordSession(stores.sessions, (await stores.users.findById('owner'))!, now)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // 読んだあとに変わっていたら、変更も通らず、今のログインも切れない。
    const cookie = await session();
    expect(await stores.users.changePassword(read.password_hash, await hashPassword('x'.repeat(10)), (await newSession('owner', now)).session)).toBe(false);
    expect(await me(cookie)).toBe(200);
    expect((await login(fresh)).status).toBe(200);
  });

  it('合っていたときに消すのは、その時までの記録だけ', async () => {
    // 5 本とも同じ時刻に受け付けた形。2 本目が合っていたら、消えるのは 1・2 本目だけ。
    const attempt = { who_hash: 'w', ip_hash: 'i', created_at: now.toISOString() }, retryAt = new Date(now.getTime() + 15 * minute).toISOString();
    const ids: number[] = [];
    const add = async () => { const result = await stores.passwordAttempts.reserve(attempt); if ('id' in result) ids.push(result.id); return result; };
    for (let i = 0; i < 5; i++) expect(await add()).toEqual({ id: expect.any(Number) });
    expect(await add()).toEqual({ retryAt });
    await stores.passwordAttempts.clear(attempt, ids[1]!);
    for (let i = 0; i < 2; i++) expect(await add()).toEqual({ id: expect.any(Number) });
    expect(await add()).toEqual({ retryAt });
    // 全部消えたあとも、番号は使い回さない。
    await stores.passwordAttempts.clear(attempt, ids.at(-1)!);
    await add();
    expect(ids).toEqual([...new Set(ids)].sort((a, b) => a - b));
  });

  it('新しいログインを保存できなければ、パスワードも変わらない', async () => {
    const cookie = await session(), read = (await stores.users.findById('owner'))!, { session: record } = await newSession('other', now);
    await stores.sessions.create(record);
    await expect(stores.users.changePassword(read.password_hash, await hashPassword(fresh), { ...record, user_id: 'owner' })).rejects.toThrow();
    expect(await me(cookie)).toBe(200);
    expect((await login(password)).status).toBe(200);
  });

  if (kind === 'D1 SQL') it('メールと回線はそのまま残さず、1 時間たった記録は消える', async () => {
    await statuses(3, login);
    const rows = fixture!.sqlite.prepare('SELECT * FROM password_attempts').all();
    expect(rows).toHaveLength(3);
    expect(JSON.stringify(rows)).not.toMatch(/owner|192\.0/);
    for (const row of rows) expect([row.who_hash, row.ip_hash]).toEqual([expect.stringMatching(/^[a-f0-9]{32}$/), expect.stringMatching(/^[a-f0-9]{32}$/)]);
    wait(60 * minute);
    await login(wrong, '192.0.2.7', 'other@example.com');
    expect(fixture!.sqlite.prepare('SELECT COUNT(*) AS n FROM password_attempts').get()).toEqual({ n: 1 });
  });
});

describe('パスワードを変える画面', () => {
  it('送る前に間違いを知らせる', () => {
    expect(passwordProblem('', fresh, fresh)).toContain('今のパスワード');
    expect(passwordProblem(password, 'short', 'short')).toContain('10〜200');
    expect(passwordProblem(password, password, password)).toContain('今と違う');
    expect(passwordProblem(password, fresh, wrong)).toContain('2 つで違っています');
    expect(passwordProblem(password, fresh, fresh)).toBeNull();
  });
  it('欄の種類を、パスワード管理アプリに分かる形で出す', () => {
    const html = renderToStaticMarkup(createElement(PasswordSettings, { email: 'you@example.com' }));
    expect(html.match(/type="password"/g)).toHaveLength(3);
    expect(html).toContain('autoComplete="current-password"');
    expect(html.match(/autoComplete="new-password"/g)).toHaveLength(2);
    expect(html).toMatch(/<input type="text" autoComplete="username" readOnly="" style="display:none" name="username" value="you@example.com"\/>/);
  });
});
