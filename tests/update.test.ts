import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import packageInfo from '../package.json';
import { createApp, type Bindings } from '../src/server/app';
import { createMemoryStores } from '../src/server/stores/memory';
import { createSession, hashSessionToken } from '../src/server/session';

const origin = 'https://xandurbolte.example';
const privateMarker = 'fake-update-secret-for-tests';
const bodyMarker = 'private-upstream-response';
const networkError = 'GitHub につながりませんでした。しばらくしてからもう一度お試しください。';
const keyError = 'GitHub の鍵が使えません（期限切れ・権限が足りない・写しの住所が違う）。UPDATING.md の手順で鍵を作り直してください。';
const invalidRepos = [
  '', 'http://github.com/owner/repo', 'https://github.com.evil.test/owner/repo',
  'https://github.com@evil.test/owner/repo', 'https://github.com/owner/repo/tree/release',
  'https://github.com/owner/repo?x', 'https://github.com/owner/repo#x', 'https://github.com/owner/repo//',
  'https://github.com/owner/repo\n', 'https://github.com/owner/repo ', 'https://github.com/owner_name/repo',
  'https://github.com/owner/日本語', 'https://github.com/owner', 'https://github.com/owner/',
];

describe('1押しの更新 API', () => {
  const now = new Date('2026-12-12T00:00:00.000Z');
  let stores: ReturnType<typeof createMemoryStores>;
  let app: ReturnType<typeof createApp>;
  let fetcher: ReturnType<typeof vi.fn<typeof fetch>>;
  let env: Partial<Bindings>;
  let ownerCookie: string;
  let guestCookie: string;
  let logs: ReturnType<typeof vi.spyOn>[];

  beforeEach(async () => {
    logs = (['log', 'error', 'warn', 'info', 'debug', 'trace', 'dir', 'table', 'assert'] as const)
      .map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Real network is forbidden in this test'); }));
    stores = createMemoryStores();
    for (const id of ['owner', 'guest']) {
      await stores.users.create({ id, email: `${id}@example.com`, password_hash: '', password_salt: '', password_iterations: 100000, created_at: now.toISOString() });
    }
    ownerCookie = `xb_session=${await createSession(stores.sessions, 'owner', now)}`;
    guestCookie = `xb_session=${await createSession(stores.sessions, 'guest', now)}`;
    fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ merge_type: 'fast-forward', private: bodyMarker }));
    app = createApp({ stores, now: () => now, fetch: fetcher });
    env = { ALLOWED_EMAILS: ' other@example.com, OWNER@EXAMPLE.COM ', UPDATE_GITHUB_TOKEN: privateMarker, UPDATE_REPO_URL: 'https://github.com/my-name/my.repo_1/' };
  });
  afterEach(() => {
    try { for (const log of logs) expect(log).not.toHaveBeenCalled(); }
    finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); }
  });

  function request(path: 'status' | 'apply', cookie = ownerCookie, headers: Record<string, string> = {}) {
    return app.request(`${origin}/api/update/${path}`, {
      method: path === 'apply' ? 'POST' : 'GET',
      headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json', ...headers },
      ...(path === 'apply' ? { body: '{}' } : {}),
    }, env);
  }
  async function safeBody(response: Response) {
    const text = await response.text();
    expect(text).not.toContain(privateMarker);
    expect(text).not.toContain(bodyMarker);
    return JSON.parse(text);
  }

  it('status はサーバーの package.json の版と更新権限だけを返し、GitHub に通信しない', async () => {
    const response = await request('status');
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await safeBody(response)).toEqual({ version: packageInfo.version, can_update: true });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each(['https://github.com/my-name/my.repo_1', 'https://github.com/my-name/my.repo_1/'])('末尾の / の有無を受け入れる: %s', async (url) => {
    env.UPDATE_REPO_URL = url;
    expect((await safeBody(await request('status'))).can_update).toBe(true);
  });
  it.each([undefined, ''])('鍵が %j なら status は false、apply は設定なしの409', async (token) => {
    env.UPDATE_GITHUB_TOKEN = token;
    expect((await safeBody(await request('status'))).can_update).toBe(false);
    const response = await request('apply');
    expect(response.status).toBe(409);
    expect(await safeBody(response)).toEqual({ error: '1 押しの更新は設定されていません。' });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([undefined, ...invalidRepos])('写しの住所 %j は status が false、apply は409', async (url) => {
    env.UPDATE_REPO_URL = url;
    expect((await safeBody(await request('status'))).can_update).toBe(false);
    const response = await request('apply');
    expect(response.status).toBe(409);
    expect(await safeBody(response)).toEqual({ error: '1 押しの更新は設定されていません。' });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([undefined, '', 'guest@example.com', 'not-owner@example.com'])('ALLOWED_EMAILS が %j でも、ログインしていれば can_update は true で apply は GitHub に送る', async (allowed) => {
    env.ALLOWED_EMAILS = allowed;
    expect((await safeBody(await request('status'))).can_update).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
    const response = await request('apply');
    expect(response.status).toBe(200);
    expect(await safeBody(response)).toEqual({ result: 'started' });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('https://api.github.com/repos/my-name/my.repo_1/merge-upstream', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ branch: 'release' }),
    }));
  });
  it('UPDATE_BRANCH が next なら next を、不正な値なら release を GitHub に送る', async () => {
    for (const [value, sent] of [['next', 'next'], ['../x', 'release'], ['a b', 'release']] as const) {
      env.UPDATE_BRANCH = value;
      fetcher.mockClear();
      fetcher.mockResolvedValue(Response.json({ merge_type: 'fast-forward' }));
      expect((await request('apply')).status).toBe(200);
      expect(fetcher).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining({ body: JSON.stringify({ branch: sent }) }));
    }
  });
  it('招待で入った人（guest）も、許可リストになくても更新できる', async () => {
    expect((await safeBody(await request('status', guestCookie))).can_update).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
    const response = await request('apply', guestCookie);
    expect(response.status).toBe(200);
    expect(await safeBody(response)).toEqual({ result: 'started' });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('https://api.github.com/repos/my-name/my.repo_1/merge-upstream', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ branch: 'release' }),
    }));
    fetcher.mockClear();
    env.UPDATE_GITHUB_TOKEN = undefined;
    expect((await safeBody(await request('status', guestCookie))).can_update).toBe(false);
    expect((await request('apply', guestCookie)).status).toBe(409);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each(['status', 'apply'] as const)('%s は未ログイン・無効・期限切れ・ユーザー不在を401にする', async (path) => {
    const expired = `xb_session=${await createSession(stores.sessions, 'owner', new Date(now.getTime() - 31 * 86400_000))}`;
    // 覚え書きの保存先は、知らない人のセッションを作らせない。いったん人を作り、そのあと「見つからない」ことにする。
    await stores.users.create({ id: 'absent', email: 'absent@example.com', password_hash: '', password_salt: '', password_iterations: 100000, created_at: now.toISOString() });
    const absentUser = `xb_session=${await createSession(stores.sessions, 'absent', now)}`;
    const findUser = stores.users.findById.bind(stores.users);
    vi.spyOn(stores.users, 'findById').mockImplementation(async (id) => (id === 'absent' ? null : findUser(id)));
    for (const cookie of ['', 'xb_session=invalid', `xb_session=${'a'.repeat(43)}`, expired, absentUser]) {
      const response = await request(path, cookie);
      expect(response.status).toBe(401);
      expect(await safeBody(response)).toEqual({ error: 'ログインしてください。' });
    }
    expect(await stores.sessions.findById(await hashSessionToken(expired.slice('xb_session='.length)))).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([['fast-forward', 'started'], ['merge', 'started'], ['none', 'already']])('GitHub 200 %s → %s、指定のヘッダーと release だけを送る', async (mergeType, result) => {
    fetcher.mockResolvedValue(Response.json({ merge_type: mergeType, message: `${privateMarker} ${bodyMarker}` }));
    const response = await request('apply');
    expect(response.status).toBe(200);
    expect(await safeBody(response)).toEqual({ result });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('https://api.github.com/repos/my-name/my.repo_1/merge-upstream', {
      method: 'POST', redirect: 'manual', signal: expect.any(AbortSignal),
      headers: {
        Authorization: `Bearer ${privateMarker}`, Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'xandurbolte-update', 'Content-Type': 'application/json',
      },
      body: JSON.stringify({ branch: 'release' }),
    });
  });
  it.each([300, 301, 302, 303, 304, 307, 308, 399])('GitHub %i の転送先には通信せず、共通の502を返す', async (status) => {
    fetcher.mockResolvedValue(new Response(null, {
      status, headers: { Location: 'https://redirect.example/merge-upstream' },
    }));
    const response = await request('apply');
    expect(response.status).toBe(502);
    expect(await safeBody(response)).toEqual({ error: networkError });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('https://api.github.com/repos/my-name/my.repo_1/merge-upstream', expect.objectContaining({
      redirect: 'manual',
    }));
  });
  it.each([
    [409, 409, '写しに自分の直しがあり、自動で合わせられません。GitHub の写しの画面で「Sync fork」を押し、案内に従ってください。'],
    [422, 502, 'GitHub で写しを合わせられませんでした（配る版の枝 release が無いなど）。GitHub の写しの画面で確かめてください。'],
    [401, 502, keyError], [403, 502, keyError], [404, 502, keyError],
    [429, 502, networkError], [500, 502, networkError], [302, 502, networkError],
  ])('GitHub %i → %i、本文を漏らさない', async (upstream, status, message) => {
    fetcher.mockResolvedValue(new Response(`${privateMarker} ${bodyMarker}`, { status: upstream as number }));
    const response = await request('apply');
    expect(response.status).toBe(status);
    expect(await safeBody(response)).toEqual({ error: message });
  });
  it('200 の none 以外は started とする', async () => {
    fetcher.mockResolvedValue(Response.json({ message: bodyMarker }));
    const response = await request('apply');
    expect(response.status).toBe(200);
    expect(await safeBody(response)).toEqual({ result: 'started' });
  });
  it.each(['network', 'broken-json'])('%s も固定の502だけを返す', async (failure) => {
    if (failure === 'network') fetcher.mockRejectedValue(new Error(`${privateMarker} ${bodyMarker}`));
    else fetcher.mockResolvedValue(new Response(`${privateMarker} ${bodyMarker}`));
    const response = await request('apply');
    expect(response.status).toBe(502);
    expect(await safeBody(response)).toEqual({ error: networkError });
  });
  it('15秒で GitHub の通信を中止し、タイマーも残さない', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | null | undefined;
    let started!: () => void;
    const called = new Promise<void>((resolve) => { started = resolve; });
    fetcher.mockImplementation((_url, options) => new Promise<Response>((_resolve, reject) => {
      signal = options?.signal;
      signal?.addEventListener('abort', () => reject(new Error(`${privateMarker} ${bodyMarker}`)), { once: true });
      started();
    }));
    const pending = request('apply');
    await called;
    await vi.advanceTimersByTimeAsync(14_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    const response = await pending;
    expect(response.status).toBe(502);
    expect(await safeBody(response)).toEqual({ error: networkError });
    expect(vi.getTimerCount()).toBe(0);
  });
  it('共通の送信元と JSON の確認も通る必要がある', async () => {
    expect((await request('apply', ownerCookie, { Origin: 'https://evil.example' })).status).toBe(403);
    expect((await request('apply', ownerCookie, { 'Content-Type': 'text/plain' })).status).toBe(415);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

it('Workers は error モードに未対応なので、src の TypeScript に redirect: error を入れない', () => {
  const directory = new URL('../src/', import.meta.url);
  const files = readdirSync(directory, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.ts'));
  expect(files.length).toBeGreaterThan(0);
  const violations = files.filter((file) => {
    const source = readFileSync(new URL(file.replaceAll('\\', '/'), directory), 'utf8');
    return /\bredirect\s*:\s*(['"])error\1/.test(source);
  });
  expect(violations).toEqual([]);
});
