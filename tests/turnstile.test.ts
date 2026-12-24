import { afterEach, expect, it, vi } from 'vitest';
import { createApp, type Bindings } from '../src/server/app';
import { createMemoryStores } from '../src/server/stores/memory';
import { createSession } from '../src/server/session';
import { verifyTurnstile } from '../src/server/turnstile';

const hostname = 'signup.example';
const origin = 'https://' + hostname;
const ip = '203.0.113.7';
const keys = { TURNSTILE_SITE_KEY: ' site ', TURNSTILE_SECRET_KEY: ' private ' };
const enabled = { SIGNUP_MODE: 'open', ...keys };
const valid = { success: true, hostname, action: 'signup' };
const owner = 'owner@example.com';
const rejected = '人間かどうかの確かめが済んでいないか、期限が切れました。もう一度確かめてから登録してください。';
const unavailable = '人間かどうかの確かめが、いまできません。少し待ってからもう一度お試しください。';

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

function setup(env: Partial<Bindings> = enabled) {
  const stores = createMemoryStores();
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(valid));
  const app = createApp({ stores, fetch: fetcher });
  const bindings = { ALLOWED_EMAILS: owner, ...env };
  const config = async () => (await app.request(origin + '/api/auth/config', {}, bindings)).json();
  const post = (path: string, body: unknown, cookie = '') => app.request(origin + '/api/' + path, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'CF-Connecting-IP': ip, Cookie: cookie },
    body: JSON.stringify(body),
  }, bindings);
  const register = (extra: Record<string, unknown> = {}) => post('auth/register', {
    email: 'guest@example.com', password: 'sample-password', accept_terms: true, turnstile_token: 'sample', ...extra,
  });
  return { stores, fetcher, config, register, post };
}

it('鍵なし・片方だけ・公開しない場合は従来の返事と登録のまま、通信しない', async () => {
  for (const env of [
    { SIGNUP_MODE: 'open' }, { SIGNUP_MODE: 'open', TURNSTILE_SITE_KEY: 'site' },
    { SIGNUP_MODE: 'open', TURNSTILE_SECRET_KEY: 'private' }, { ...enabled, TURNSTILE_SECRET_KEY: '  ' },
    { ...keys, SIGNUP_MODE: 'restricted' },
  ]) {
    const { config, register, fetcher } = setup(env);
    expect(await config()).toStrictEqual({ signup: env.SIGNUP_MODE, terms_url: '/legal.html' });
    const open = env.SIGNUP_MODE === 'open';
    if (!open) expect((await register()).status).toBe(403);
    expect((await register({ email: open ? 'guest@example.com' : owner, accept_terms: open, turnstile_token: undefined })).status).toBe(201);
    expect(fetcher).not.toHaveBeenCalled();
  }
});

it('公開用の鍵だけを返し、this なしで本人確認を送る', async () => {
  const { config, register, fetcher } = setup();
  expect(await config()).toStrictEqual({ signup: 'open', terms_url: '/legal.html', turnstile_site_key: 'site' });
  fetcher.mockImplementationOnce(async function (this: unknown) {
    if (this !== undefined) throw new TypeError('Illegal invocation');
    return Response.json(valid);
  });
  expect((await register()).status).toBe(201);
  expect(fetcher).toHaveBeenCalledTimes(1);
  const [url, init] = fetcher.mock.calls[0]!;
  expect(url).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
  expect(init?.method).toBe('POST');
  expect(JSON.parse(String(init?.body))).toStrictEqual({ secret: 'private', response: 'sample', remoteip: ip });
});

it('入力・招待・上限で止まる場合や、確認結果が空・不正なら通信しない', async () => {
  const { register, fetcher, stores } = setup({ ...enabled, SIGNUP_TOTAL_LIMIT: '1' });
  expect((await register({ accept_terms: false })).status).toBe(400);
  expect((await register({ invite: 'bad', display_name: '客' })).status).toBe(404);
  for (const token of [undefined, 1, '', ' ', 'a'.repeat(2049)]) {
    const response = await register({ turnstile_token: token });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: rejected });
  }
  expect((await register({ email: owner, turnstile_token: undefined })).status).toBe(403);
  expect(await stores.users.countAll()).toBe(0);
  await stores.users.create({ id: 'owner', email: owner, password_hash: '', password_salt: '',
    password_iterations: 100000, created_at: new Date().toISOString() });
  expect((await register()).status).toBe(403);
  expect(fetcher).not.toHaveBeenCalled();
});

it('拒否・ホスト名違い・用途違いなら保存せず、ログも出さない', async () => {
  const { register, fetcher, stores } = setup();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  for (const result of [{ success: false, 'error-codes': ['timeout-or-duplicate'] },
    { ...valid, hostname: 'other.example' }, { ...valid, action: 'login' }]) {
    fetcher.mockResolvedValueOnce(Response.json(result));
    const response = await register();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: rejected });
  }
  expect(await stores.users.countAll()).toBe(0);
  expect(log).not.toHaveBeenCalled();
});

it('拒否された招待は同じリンクでもう一度登録できる', async () => {
  const { register, post, stores, fetcher } = setup();
  const { user } = await (await register({ email: owner })).json();
  const cookie = 'xb_session=' + await createSession(stores.sessions, user.id, new Date());
  const { team } = await (await post('teams', { name: '家族', display_name: '持ち主' }, cookie)).json();
  const { secret } = await (await post('teams/' + team.id + '/invitations', { role: 'editor' }, cookie)).json();
  expect(typeof secret).toBe('string');
  const invitation = { invite: secret, display_name: '客' };
  fetcher.mockResolvedValueOnce(Response.json({ success: false }));
  expect((await register(invitation)).status).toBe(403);
  expect(await stores.users.countAll()).toBe(1);
  expect((await register(invitation)).status).toBe(201);
});

it('通信・返事・設定の異常なら 503。ログは固定文と安全なエラー名だけ', async () => {
  const { register, fetcher, stores } = setup();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  fetcher.mockRejectedValueOnce(new Error('sample')).mockResolvedValueOnce(new Response('bad'))
    .mockResolvedValueOnce(Response.json(valid, { status: 500 }));
  for (const code of ['missing-input-secret', 'invalid-input-secret', 'internal-error']) {
    fetcher.mockResolvedValueOnce(Response.json({ success: false, 'error-codes': [code, owner, 'A1', 'sample', 'private', 1] }));
  }
  for (let i = 0; i < 6; i++) {
    const response = await register();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: unavailable });
  }
  expect(log).toHaveBeenCalledTimes(6);
  expect(log).toHaveBeenLastCalledWith('Turnstile の確認ができませんでした。', ['internal-error']);
  expect(await stores.users.countAll()).toBe(0);
});

it('公式の試験用の鍵だけはホスト名と用途を問わない', async () => {
  const check = (secretKey: string) => verifyTurnstile({ secretKey, hostname, token: 'a'.repeat(2048),
    fetch: async () => Response.json({ success: true, hostname: 'example.com' }) });
  for (const prefix of [1, 2, 3]) expect(await check(prefix + 'x' + '0'.repeat(31) + 'AA')).toBe('ok');
  expect(await check('4x' + '0'.repeat(31) + 'AA')).toBe('rejected');
});

it('5 秒で通信を打ち切る', async () => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const result = verifyTurnstile({ secretKey: 'private', hostname, token: 'sample',
    fetch: (_, init) => new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject())) });
  await vi.advanceTimersByTimeAsync(5000);
  expect(await result).toBe('unavailable');
});
