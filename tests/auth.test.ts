import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { createMemoryStores } from '../src/server/stores/memory';
import { hashSessionToken, SESSION_MAX_AGE } from '../src/server/session';

const origin = 'https://xandurbolte.example';
const credentials = { email: 'you@example.com', password: 'test-password-only' };

describe('認証API（メモリ保管庫 + Hono app.request）', () => {
  let stores: ReturnType<typeof createMemoryStores>;
  let app: ReturnType<typeof createApp>;
  let currentTime: Date;
  let allowedEmails: string;

  beforeEach(() => {
    stores = createMemoryStores();
    currentTime = new Date('2026-11-02T00:00:00.000Z');
    allowedEmails = ' YOU@EXAMPLE.COM ';
    app = createApp({ stores, now: () => currentTime });
  });

  function request(path: string, init?: RequestInit) {
    return app.request(`${origin}/api/auth/${path}`, init, { ALLOWED_EMAILS: allowedEmails });
  }
  function post(path: string, body: unknown = credentials, headers: Record<string, string> = {}) {
    return request(path, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, ...headers }, body: JSON.stringify(body) });
  }
  function cookie(response: Response) {
    const header = response.headers.get('set-cookie');
    if (!header) throw new Error('Expected session cookie');
    return header.split(';')[0]!;
  }
  const tokenFromCookie = (value: string) => value.slice('xb_session='.length);

  it('許可リストにないメールの登録は403', async () => {
    allowedEmails = '';
    const response = await post('register');
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'このメールアドレスでの登録は許可されていません。' });
    expect(await stores.users.findByEmail(credentials.email)).toBeNull();
  });

  it('登録201 → me 200 → ログアウト204 → me 401、保存値とcookieも確認', async () => {
    const registration = await post('register', { ...credentials, email: ' YOU@EXAMPLE.COM ' });
    expect(registration.status).toBe(201);
    const result = await registration.json();
    expect(result).toEqual({ user: { id: expect.any(String), email: credentials.email, trusted: true, connect_goal_id: null, connect_goal_offered: false, tutorial_step: 1 } });
    const sessionCookie = cookie(registration);
    const token = tokenFromCookie(sessionCookie);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(atob(token.replace(/-/g, '+').replace(/_/g, '/') + '=').length).toBe(32);
    const hash = await hashSessionToken(token);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);
    expect(await stores.sessions.findById(token)).toBeNull();
    expect(await stores.sessions.findById(hash)).toEqual({
      id: hash, user_id: result.user.id, created_at: currentTime.toISOString(),
      expires_at: '2026-12-02T00:00:00.000Z',
    });
    const saved = await stores.users.findByEmail(credentials.email);
    expect(saved?.password_hash).not.toBe(credentials.password);
    expect(saved?.password_iterations).toBe(100_000);
    const me = await request('me', { headers: { Cookie: sessionCookie } });
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual(result);
    expect(me.headers.get('cache-control')).toBe('no-store');
    const logout = await post('logout', {}, { Cookie: sessionCookie });
    expect(logout.status).toBe(204);
    expect(await logout.text()).toBe('');
    expect(logout.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(logout.headers.get('set-cookie')).toContain('xb_session=;');
    for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']) {
      expect(logout.headers.get('set-cookie')).toContain(attribute);
    }
    expect(await stores.sessions.findById(hash)).toBeNull();
    expect((await request('me', { headers: { Cookie: sessionCookie } })).status).toBe(401);
  });

  it('cookie は HttpOnly・Secure・SameSite=Lax・Path=/・Max-Age30日', async () => {
    const response = await post('register');
    const header = response.headers.get('set-cookie');
    for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/', 'Max-Age=2592000']) {
      expect(header).toContain(attribute);
    }
    expect(header).not.toContain('Domain=');
  });

  it('ログアウト後もメールとパスワードで再ログインでき、新しいセッションになる', async () => {
    const registration = await post('register');
    const first = cookie(registration);
    await post('logout', {}, { Cookie: first });
    const response = await post('login', { ...credentials, email: ' YOU@EXAMPLE.COM ' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(await registration.json());
    expect(cookie(response)).not.toBe(first);
    expect(response.headers.get('set-cookie')).toContain('Secure');
    expect((await request('me', { headers: { Cookie: cookie(response) } })).status).toBe(200);
  });

  it('同じメールの二重登録は大文字小文字にかかわらず409', async () => {
    expect((await post('register')).status).toBe(201);
    const duplicate = await post('register', { ...credentials, email: ' YOU@EXAMPLE.COM ' });
    expect(duplicate.status).toBe(409);
    expect(duplicate.headers.has('set-cookie')).toBe(false);
  });

  it('同時登録でも一方だけが成功する', async () => {
    const responses = await Promise.all([post('register'), post('register')]);
    expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
  });

  it.each([9, 201])('範囲外のパスワード（%i文字）は400', async (length) => {
    expect((await post('register', { ...credentials, password: 'a'.repeat(length) })).status).toBe(400);
  });

  it('メール違いとパスワード違いのログイン失敗は同じ401・日本語文言', async () => {
    const missing = await post('login');
    await post('register');
    const wrong = await post('login', { ...credentials, password: 'wrong-password-only' });
    expect(missing.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(await missing.json()).toEqual(await wrong.json());
    expect(wrong.headers.has('set-cookie')).toBe(false);
  });

  it('期限の直前は200、期限ちょうどから401となりセッションを削除する', async () => {
    const sessionCookie = cookie(await post('register'));
    currentTime = new Date(currentTime.getTime() + SESSION_MAX_AGE * 1000 - 1);
    expect((await request('me', { headers: { Cookie: sessionCookie } })).status).toBe(200);
    currentTime = new Date(currentTime.getTime() + 1);
    const expired = await request('me', { headers: { Cookie: sessionCookie } });
    expect(expired.status).toBe(401);
    expect(expired.headers.get('set-cookie')).toContain('Max-Age=0');
    expect(await stores.sessions.findById(await hashSessionToken(tokenFromCookie(sessionCookie)))).toBeNull();
  });

  it('cookieなし・不正なcookie・未知のトークンは401', async () => {
    expect((await request('me')).status).toBe(401);
    for (const value of ['broken', 'a'.repeat(43), '%ZZ']) {
      expect((await request('me', { headers: { Cookie: `xb_session=${value}` } })).status).toBe(401);
    }
  });

  it.each(['register', 'login', 'logout'])('JSON以外のPOSTは415 (%s)', async (path) => {
    for (const contentType of ['text/plain', 'application/x-www-form-urlencoded', 'application/jsonp']) {
      const response = await post(path, credentials, { 'Content-Type': contentType });
      expect(response.status).toBe(415);
      expect(response.headers.get('content-type')).toContain('application/json');
    }
    expect((await request(path, { method: 'POST' })).status).toBe(415);
  });

  it.each(['register', 'login', 'logout'])('異なるOriginのPOSTは403 (%s)', async (path) => {
    for (const Origin of ['https://other.example', 'null', 'http://xandurbolte.example', `${origin}:444`]) {
      expect((await post(path, credentials, { Origin })).status).toBe(403);
    }
  });

  it('同じOriginとcharset付きのJSONは受け付ける', async () => {
    expect((await post('register', credentials, { 'Content-Type': 'application/json; charset=utf-8' })).status).toBe(201);
  });

  it('OriginなしのJSONリクエストも受け付ける', async () => {
    expect((await request('register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(credentials) })).status).toBe(201);
  });

  it('壊れたJSON・配列・不正なメールは400', async () => {
    expect((await request('register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' })).status).toBe(400);
    expect((await post('register', [])).status).toBe(400);
    expect((await post('register', { ...credentials, email: 'invalid' })).status).toBe(400);
  });

  it('未認証のログアウトも204でcookieを削除する', async () => {
    const response = await post('logout', {});
    expect(response.status).toBe(204);
    expect(response.headers.get('set-cookie')).toContain('Max-Age=0');
  });

  it('保管庫の障害は内部情報を含めず日本語のJSONを返す', async () => {
    stores.users.findByEmail = async () => { throw new Error('Internal storage failure'); };
    const response = await post('login');
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: '処理に失敗しました。しばらくしてからもう一度お試しください。' });
  });

  it('未定義のAPIも日本語のJSONを返す', async () => {
    const response = await request('missing');
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: '指定された窓口が見つかりません。' });
  });
});
