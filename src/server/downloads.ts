import { parse } from 'hono/utils/cookie';
import type { Bindings } from './app';
import { hashSessionToken, SESSION_COOKIE, validSessionToken } from './session';
import { createD1Stores } from './stores/d1';
import type { Stores } from './stores/types';

export async function handleDownload(
  request: Request,
  env: Bindings,
  next: () => Promise<Response>,
  options: { stores?: Stores; now?: () => Date } = {},
): Promise<Response> {
  const securityHeaders = {
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  const errorResponse = (status: 401 | 404 | 405, message: string) => new Response(
    request.method === 'HEAD' ? null : message,
    {
      status,
      headers: {
        ...securityHeaders,
        'Content-Type': 'text/plain; charset=UTF-8',
        ...(status === 405 ? { Allow: 'GET, HEAD' } : {}),
      },
    },
  );
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return errorResponse(405, 'GET または HEAD でお試しください。');
  }

  const unauthorized = () => errorResponse(401, 'ログインしてから、もう一度お試しください。');
  // /api の getCookie と同じ Hono のパーサーとセッション照合を使う。
  const token = parse(request.headers.get('Cookie') ?? '', SESSION_COOKIE)[SESSION_COOKIE];
  if (!validSessionToken(token)) return unauthorized();
  const stores = options.stores ?? createD1Stores(env.DB);
  const session = await stores.sessions.findById(await hashSessionToken(token));
  if (!session) return unauthorized();
  const now = options.now?.() ?? new Date();
  if (!(Date.parse(session.expires_at) > now.getTime())) {
    await stores.sessions.delete(session.id);
    return unauthorized();
  }
  if (!await stores.users.findById(session.user_id)) return unauthorized();

  const response = await next();
  const pathname = new URL(request.url).pathname;
  const contentType = response.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase();
  // Pages の SPA 代替 HTML を、存在しないダウンロードファイルとして渡さない。
  if (!/\.html$/i.test(pathname) && contentType === 'text/html') {
    return errorResponse(404, 'そのファイルはありません。');
  }
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(securityHeaders)) headers.set(name, value);
  if (/\.exe$/i.test(pathname)) {
    headers.set('Content-Disposition', 'attachment; filename="Xandurbolte_x64-setup.exe"');
  }
  return new Response(request.method === 'HEAD' ? null : response.body, {
    status: response.status, statusText: response.statusText, headers,
  });
}
