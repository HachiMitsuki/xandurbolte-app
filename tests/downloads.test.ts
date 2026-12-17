import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type Bindings } from '../src/server/app';
import { handleDownload } from '../src/server/downloads';
import { hashSessionToken, SESSION_COOKIE, SESSION_MAX_AGE } from '../src/server/session';
import { createMemoryStores } from '../src/server/stores/memory';

const origin = 'https://xandurbolte.example';
// ログインが要るファイル（更新用の公開ファイルとは別の名前）
const path = '/downloads/private/Xandurbolte_x64-setup.exe';
const installerPath = '/downloads/Xandurbolte_x64-setup.exe';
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

describe('ログインなしで渡す更新用のファイル（パソコン版の自動更新が取りに来る）', () => {
  const manifest = {
    version: '0.2.0',
    notes: 'テスト',
    pub_date: '2026-12-15T00:00:00Z',
    platforms: { 'windows-x86_64': { signature: 'c2lnbmF0dXJl', url: 'Xandurbolte_x64-setup.exe' } },
  };
  const json = (value: unknown) => new Response(JSON.stringify(value), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' },
  });

  // stores を渡さない。ログインの確かめ（D1）を呼べば env.DB が無いので落ちる＝呼んでいないことの確認になる。
  function publicRequest(
    downloadPath: string,
    next: () => Promise<Response>,
    init: RequestInit = {},
    base = origin,
  ) {
    return handleDownload(new Request(`${base}${downloadPath}`, init), {} as Bindings, next);
  }

  it.each(['GET', 'HEAD'])('latest.json はログインなしで返し、住所を呼ばれたサーバーに合わせる (%s)', async (method) => {
    const next = vi.fn(async () => json(manifest));
    const response = await publicRequest('/downloads/latest.json', next, { method });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json; charset=UTF-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    if (method === 'HEAD') {
      expect(await response.text()).toBe('');
      return;
    }
    expect(await response.json()).toEqual({
      ...manifest,
      platforms: { 'windows-x86_64': { signature: 'c2lnbmF0dXJl', url: `${origin}/downloads/Xandurbolte_x64-setup.exe` } },
    });
  });

  it('サーバーごとに、そのサーバーの住所へ書き換える', async () => {
    const next = async () => json(manifest);
    const other = 'https://friend-copy.pages.dev';
    const body = await (await publicRequest('/downloads/latest.json', next, {}, other)).json() as typeof manifest;
    expect(body.platforms['windows-x86_64'].url).toBe(`${other}/downloads/Xandurbolte_x64-setup.exe`);
  });

  it('同じサーバーの外を指す住所は渡さない。残りが無ければ 404', async () => {
    const mixed = {
      ...manifest,
      platforms: {
        'windows-x86_64': { signature: 'a', url: `${origin}/downloads/Xandurbolte_x64-setup.exe` },
        'windows-aarch64': { signature: 'b', url: 'https://evil.example/x.exe' },
        'darwin-x86_64': { signature: 'c', url: '//evil.example/x.exe' },
        'linux-x86_64': { signature: 'd' },
      },
    };
    const body = await (await publicRequest('/downloads/latest.json', async () => json(mixed))).json() as typeof manifest;
    expect(Object.keys(body.platforms)).toEqual(['windows-x86_64']);
    const none = { ...manifest, platforms: { 'windows-x86_64': { signature: 'a', url: 'https://evil.example/x.exe' } } };
    expect((await publicRequest('/downloads/latest.json', async () => json(none))).status).toBe(404);
  });

  it.each([
    ['未配置（静的配信が 404）', () => new Response('Not found', { status: 404 })],
    ['SPA 代替の HTML', () => new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } })],
    ['JSON ではない', () => new Response('not json', { headers: { 'Content-Type': 'application/json' } })],
    ['版が無い', () => json({ platforms: manifest.platforms })],
    ['platforms が無い', () => json({ version: '0.2.0' })],
  ])('latest.json が使えない形なら 404 (%s)', async (_name, make) => {
    const response = await publicRequest('/downloads/latest.json', async () => make());
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('そのファイルはありません。');
  });

  it.each(['GET', 'HEAD'])('インストーラーと署名ファイルはログインなしで渡す (%s)', async (method) => {
    for (const downloadPath of [installerPath, `${installerPath}.sig`]) {
      const next = vi.fn(async () => new Response(method === 'HEAD' ? null : installer, {
        headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'public, max-age=3600' },
      }));
      const response = await publicRequest(downloadPath, next, { method });
      expect(next).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('public, no-cache');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      if (downloadPath === installerPath) {
        expect(response.headers.get('content-disposition')).toBe('attachment; filename="Xandurbolte_x64-setup.exe"');
      }
    }
  });

  it.each([
    '/downloads/private/latest.json',
    '/downloads/latest.json.bak',
    '/downloads/Latest.json',
    '/downloads/Xandurbolte_x64-setup.exe.old',
    '/downloads/other-setup.exe',
  ])('名前がぴったり同じでないファイルは、今までどおりログインが要る (%s)', async (downloadPath) => {
    const next = vi.fn(async () => new Response('x'));
    const response = await handleDownload(new Request(`${origin}${downloadPath}`), {} as Bindings, next, {
      stores: createMemoryStores(),
    });
    expect(response.status).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it.each(['POST', 'PUT', 'DELETE'])('公開ファイルも GET・HEAD 以外は 405 (%s)', async (method) => {
    const next = vi.fn(async () => json(manifest));
    const response = await publicRequest('/downloads/latest.json', next, { method });
    expect(response.status).toBe(405);
    expect(next).not.toHaveBeenCalled();
  });
});

describe('ログインなしで渡す受け取り役（receiver-rs）の配布', () => {
  const sha = 'a'.repeat(64);
  const receiverManifest = {
    version: '0.2.0',
    files: {
      'windows-x64': { file: 'xandurbolte-receiver-x64.exe', sha256: sha },
      'macos-universal': { file: 'xandurbolte-receiver-macos', sha256: 'b'.repeat(64) },
    },
  };
  const json = (value: unknown) => new Response(JSON.stringify(value), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' },
  });
  // stores を渡さない。ログインの確かめ（D1）を呼べば落ちる＝呼んでいないことの確認になる。
  const publicRequest = (downloadPath: string, next: () => Promise<Response>, init: RequestInit = {}) =>
    handleDownload(new Request(`${origin}${downloadPath}`, init), {} as Bindings, next);

  it.each([
    ['/downloads/xandurbolte-receiver-x64.exe', 'attachment; filename="xandurbolte-receiver-x64.exe"'],
    ['/downloads/xandurbolte-receiver-macos', 'attachment; filename="xandurbolte-receiver-macos"'],
    ['/downloads/Xandurbolte_x64-setup.exe', 'attachment; filename="Xandurbolte_x64-setup.exe"'],
  ])('実行ファイルはログインなしで 200・正しいファイル名 (%s)', async (downloadPath, disposition) => {
    const next = vi.fn(async () => new Response(installer, { headers: { 'Content-Type': 'application/x-msdownload' } }));
    const response = await publicRequest(downloadPath, next);
    expect(response.status).toBe(200);
    expect(next).toHaveBeenCalledTimes(1);
    expect(response.headers.get('content-disposition')).toBe(disposition);
    expect(response.headers.get('cache-control')).toBe('public, no-cache');
    if (downloadPath.endsWith('macos')) expect(response.headers.get('content-type')).toBe('application/octet-stream');
  });

  it.each(['GET', 'HEAD'])('receiver.json は正しい形なら 200・no-store・中身はそのまま (%s)', async (method) => {
    const response = await publicRequest('/downloads/receiver.json', async () => json(receiverManifest), { method });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json; charset=UTF-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    if (method === 'GET') expect(await response.json()).toEqual(receiverManifest);
    else expect(await response.text()).toBe('');
  });

  it('files は片方だけでもよい', async () => {
    const only = { version: '0.2.0', files: { 'windows-x64': receiverManifest.files['windows-x64'] } };
    expect((await publicRequest('/downloads/receiver.json', async () => json(only))).status).toBe(200);
  });

  const win = (entry: unknown) => ({ version: '0.2.0', files: { 'windows-x64': entry } });
  it.each([
    ['指紋が短い', win({ file: 'a.exe', sha256: 'a'.repeat(63) })],
    ['指紋が長い', win({ file: 'a.exe', sha256: 'a'.repeat(65) })],
    ['指紋が大文字', win({ file: 'a.exe', sha256: 'A'.repeat(64) })],
    ['file に ../', win({ file: '../a.exe', sha256: sha })],
    ['file に /', win({ file: 'x/a.exe', sha256: sha })],
    ['file に \\', win({ file: 'x\\a.exe', sha256: sha })],
    ['file が ..', win({ file: '..', sha256: sha })],
    ['files が空', { version: '0.2.0', files: {} }],
    ['files が無い', { version: '0.2.0' }],
    ['version が違う形', { ...win({ file: 'a.exe', sha256: sha }), version: '0.2' }],
    ['知らない対象', { version: '0.2.0', files: { 'linux-x64': { file: 'a', sha256: sha } } }],
  ])('receiver.json が使えない形なら 404 (%s)', async (_name, value) => {
    const response = await publicRequest('/downloads/receiver.json', async () => json(value));
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('そのファイルはありません。');
  });

  it.each([
    ['未配置', () => new Response('Not found', { status: 404 })],
    ['SPA 代替の HTML', () => new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } })],
  ])('receiver.json の代わりが SPA の HTML や未配置なら 404 (%s)', async (_name, make) => {
    expect((await publicRequest('/downloads/receiver.json', async () => make())).status).toBe(404);
  });

  it('受け取り役の実行ファイルの代わりの HTML も 404', async () => {
    const response = await publicRequest('/downloads/xandurbolte-receiver-macos', async () =>
      new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } }));
    expect(response.status).toBe(404);
  });
});
