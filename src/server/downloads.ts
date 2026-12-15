import { parse } from 'hono/utils/cookie';
import type { Bindings } from './app';
import { hashSessionToken, SESSION_COOKIE, validSessionToken } from './session';
import { createD1Stores } from './stores/d1';
import type { Stores } from './stores/types';

/**
 * ログインなしで渡すファイル（パソコン版の自動更新が、ログインの無い状態で取りに来るため）。
 * 中身は、つなぎ先の入っていない殻と、更新の知らせ・署名だけ。ほかのファイルは今までどおりログインが要る。
 */
const PUBLIC_DOWNLOADS = new Set([
  '/downloads/latest.json',
  '/downloads/Xandurbolte_x64-setup.exe',
  '/downloads/Xandurbolte_x64-setup.exe.sig',
]);
const MANIFEST_PATH = '/downloads/latest.json';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 更新の知らせ（latest.json）の「インストーラーの住所」を、呼ばれたサーバーの住所に合わせて返す。
 * 更新の仕組みは丸ごとの住所を要るが、配る版は持ち主と写した人で住所が違うため、
 * ファイルの中は /downloads/ からの相対（例 Xandurbolte_x64-setup.exe）で書いておく。
 * 同じサーバーの外を指す住所は渡さない。
 */
async function rewriteManifest(source: Response, requestUrl: string): Promise<Record<string, unknown> | null> {
  let manifest: unknown;
  try { manifest = await source.json(); } catch { return null; }
  if (!isRecord(manifest) || typeof manifest.version !== 'string' || !isRecord(manifest.platforms)) return null;
  const base = new URL('/downloads/', requestUrl);
  const platforms: Record<string, unknown> = {};
  for (const [target, entry] of Object.entries(manifest.platforms)) {
    if (!isRecord(entry) || typeof entry.url !== 'string' || typeof entry.signature !== 'string') continue;
    let resolved: URL;
    try { resolved = new URL(entry.url, base); } catch { continue; }
    if (resolved.origin !== base.origin) continue;
    platforms[target] = { ...entry, url: resolved.toString() };
  }
  if (Object.keys(platforms).length === 0) return null;
  return { ...manifest, platforms };
}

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

  const pathname = new URL(request.url).pathname;
  const isPublic = PUBLIC_DOWNLOADS.has(pathname);

  if (!isPublic) {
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
  }

  const response = await next();
  const contentType = response.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase();
  // Pages の SPA 代替 HTML を、存在しないダウンロードファイルとして渡さない。
  if (!/\.html$/i.test(pathname) && contentType === 'text/html') {
    return errorResponse(404, 'そのファイルはありません。');
  }
  if (pathname === MANIFEST_PATH) {
    if (response.status !== 200) return errorResponse(404, 'そのファイルはありません。');
    const manifest = await rewriteManifest(response, request.url);
    if (!manifest) return errorResponse(404, 'そのファイルはありません。');
    return new Response(request.method === 'HEAD' ? null : JSON.stringify(manifest), {
      status: 200,
      headers: {
        ...securityHeaders,
        'Cache-Control': 'no-store',
        'Content-Type': 'application/json; charset=UTF-8',
      },
    });
  }
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(securityHeaders)) headers.set(name, value);
  // ログインなしで渡すファイルは、共有の置き場に残らないよう毎回確かめさせる（古い版が混ざると署名の確かめに失敗する）。
  if (isPublic) headers.set('Cache-Control', 'public, no-cache');
  if (/\.exe$/i.test(pathname)) {
    headers.set('Content-Disposition', 'attachment; filename="Xandurbolte_x64-setup.exe"');
  }
  return new Response(request.method === 'HEAD' ? null : response.body, {
    status: response.status, statusText: response.statusText, headers,
  });
}
