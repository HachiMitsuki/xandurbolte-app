import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type Bindings } from '../src/server/app';
import { handleDownload } from '../src/server/downloads';
import { hashSessionToken, SESSION_COOKIE, SESSION_MAX_AGE } from '../src/server/session';
import { createMemoryStores } from '../src/server/stores/memory';

const origin = 'https://xandurbolte.example';
const path = '/downloads/Xandurbolte_x64-setup.exe';
const credentials = { email: 'you@example.com', password: 'test-password-only' };
const installer = new Uint8Array([0x4d, 0x5a, 0x00, 0xff]);

describe('ログインした人だけに静的ファイルを渡す', () => {
  let stores: ReturnType<typeof createMemoryStores>;
  let currentTime: Date;
  let next: ReturnType<typeof vi.fn<() => Promise<Response>>>;

  beforeEach(() => {
    stores = createMemoryStores();
    currentTime = new Date('2026-11-09T00:00:00.000Z');
    next = vi.fn(async () => new Response(installer, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(installer.byteLength),
        'Cache-Control': 'public, max-age=3600',
      },
    }));
  });

  function request(init: RequestInit = {}, downloadPath = path) {
    return handleDownload(new Request(`${origin}${downloadPath}`, init), {} as Bindings, next, {
      stores, now: () => currentTime,
    });
  }

  async function login() {
    const app = createApp({ stores, now: () => currentTime });
    const post = (action: string) => app.request(`${origin}/api/auth/${action}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify(credentials),
    }, { ALLOWED_EMAILS: credentials.email });
    expect((await post('register')).status).toBe(201);
    const response = await post('login');
    expect(response.status).toBe(200);
    const cookie = response.headers.get('set-cookie')?.split(';')[0];
    if (!cookie) throw new Error('Expected session cookie');
    return { app, cookie };
  }

  it.each(['GET', 'HEAD'])('クッキー無しは401で次へ通さない (%s)', async (method) => {
    const response = await request({ method });
    expect(response.status).toBe(401);
    expect(response.headers.get('content-type')).toBe('text/plain; charset=UTF-8');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.text()).toBe(method === 'HEAD' ? '' : 'ログインしてから、もう一度お試しください。');
    expect(next).not.toHaveBeenCalled();
  });

  it.each(['broken', 'a'.repeat(43), '%ZZ'])('不正・未登録のクッキーは401 (%s)', async (value) => {
    const response = await request({ headers: { Cookie: `${SESSION_COOKIE}=${value}` } });
    expect(response.status).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it.each(['GET', 'HEAD'])('ログインAPIのクッキーで次へ通し、3つの見出しを付ける (%s)', async (method) => {
    const { cookie } = await login();
    const response = await request({ method, headers: { Cookie: cookie } });
    expect(next).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-disposition')).toBe('attachment; filename="Xandurbolte_x64-setup.exe"');
    expect(response.headers.get('content-type')).toBe('application/octet-stream');
    expect(response.headers.get('content-length')).toBe(String(installer.byteLength));
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(method === 'HEAD' ? new Uint8Array() : installer);
  });

  it.each(['GET', 'HEAD'])('有効期限ちょうどで401になり、期限切れセッションを消す (%s)', async (method) => {
    const { cookie } = await login();
    currentTime = new Date(currentTime.getTime() + SESSION_MAX_AGE * 1000);
    const response = await request({ method, headers: { Cookie: cookie } });
    expect(response.status).toBe(401);
    expect(next).not.toHaveBeenCalled();
    const token = cookie.slice(`${SESSION_COOKIE}=`.length);
    expect(await stores.sessions.findById(await hashSessionToken(token))).toBeNull();
  });

  it('ログアウトしたクッキーでは401', async () => {
    const { app, cookie } = await login();
    const logout = await app.request(`${origin}/api/auth/logout`, {
      method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}',
    });
    expect(logout.status).toBe(204);
    expect((await request({ headers: { Cookie: cookie } })).status).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('セッションのユーザーが存在しなければ401', async () => {
    const { cookie } = await login();
    stores.users.findById = async () => null;
    expect((await request({ headers: { Cookie: cookie } })).status).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])('GET・HEAD以外は405で次へ通さない (%s)', async (method) => {
    const response = await request({ method });
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('GET, HEAD');
    expect(next).not.toHaveBeenCalled();
  });

  it('下層のファイルも認証し、exe以外には添付ファイル名を付けない', async () => {
    const nestedPath = '/downloads/releases/readme.txt';
    expect((await request({}, nestedPath)).status).toBe(401);
    expect(next).not.toHaveBeenCalled();
    const { cookie } = await login();
    const response = await request({ headers: { Cookie: cookie } }, nestedPath);
    expect(response.status).toBe(200);
    expect(next).toHaveBeenCalledTimes(1);
    expect(response.headers.get('content-disposition')).toBeNull();
  });

  it.each([
    ['GET', '/downloads/nothing-here.txt', 'text/html'],
    ['HEAD', '/downloads/nothing-here.txt', 'text/html'],
    ['GET', path, 'text/html; charset=utf-8'],
    ['HEAD', path, 'Text/HTML; charset=UTF-8'],
  ])('非HTMLパスへのSPA代替HTMLは404にする (%s %s %s)', async (method, downloadPath, contentType) => {
    const { cookie } = await login();
    next.mockResolvedValueOnce(new Response(method === 'HEAD' ? null : '<html>SPA fallback</html>', {
      status: 200, headers: { 'Content-Type': contentType, 'Cache-Control': 'public, max-age=3600' },
    }));
    const response = await request({ method, headers: { Cookie: cookie } }, downloadPath);
    expect(next).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toBe('text/plain; charset=UTF-8');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-disposition')).toBeNull();
    expect(await response.text()).toBe(method === 'HEAD' ? '' : 'そのファイルはありません。');
  });

  it.each(['GET', 'HEAD'])('HTMLを明示したパスはそのまま配信する (%s)', async (method) => {
    const { cookie } = await login();
    const html = '<html>Download help</html>';
    next.mockResolvedValueOnce(new Response(method === 'HEAD' ? null : html, {
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    }));
    const response = await request({ method, headers: { Cookie: cookie } }, '/downloads/help.HTML?download=1');
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(method === 'HEAD' ? '' : html);
  });

  it('ファイルが未配置なら静的配信の404を保つ', async () => {
    const { cookie } = await login();
    next.mockResolvedValueOnce(new Response('Not found', { status: 404 }));
    const response = await request({ headers: { Cookie: cookie } });
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('Not found');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
  });
});
