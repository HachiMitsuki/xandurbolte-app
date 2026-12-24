import { checkBody } from './body-limit';
import { describeClient, describeGrant } from './auth-diagnostics';
import { Hono, type Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import type { AppEnv, Bindings } from './app';
import { freeKeyLimit, ipBucket, isSignupOpen, isTrusted, keyLimitMessage, reachedLimit, readLimit, signupIpHash } from './access';
import { hashApiKey } from './keys';
import { checkPassword, loginWaitMessage } from './password-check';
import { createPasswordSession, hashSessionToken, SESSION_COOKIE, SESSION_COOKIE_OPTIONS, SESSION_MAX_AGE, validSessionToken } from './session';
import { readCredentials } from './validation';
import { isObject } from './goal-validation';
import type { OAuthAuthMethod, OAuthClientRecord, OAuthTokenRecord, Stores, UserRecord } from './stores/types';

const SCOPE = 'xandurbolte';
const ACCESS_SECONDS = 60 * 60;
const REFRESH_SECONDS = 60 * 24 * 60 * 60;
const CODE_SECONDS = 10 * 60;
const DEFAULT_CLIENT_NAME = 'AI アプリ';
const CIMD_MAX_BYTES = 16 * 1024;
const CHATGPT_ID = 'https://chatgpt.com/oauth/client.json';
const authMethods: OAuthAuthMethod[] = ['none', 'client_secret_post', 'client_secret_basic'];
const invalidCredentials = 'メールアドレスまたはパスワードが正しくありません。';

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const randomToken = (bytes: number) => base64url(crypto.getRandomValues(new Uint8Array(bytes)));
const escapeHtml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** 制御文字を除き、前後の空白を取り、64 コードポイントで切る。空なら fallback。 */
export function tidyClientName(value: unknown, fallback = DEFAULT_CLIENT_NAME): string {
  if (typeof value !== 'string') return fallback;
  const text = [...value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim()].slice(0, 64).join('').trim();
  return text || fallback;
}

/** https（http は localhost／127.0.0.1 だけ）・フラグメントなし・ユーザー情報なし・2000 文字以内。 */
function validRedirectUri(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2000) return false;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.hash || value.includes('#') || url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
}
function readRedirectUris(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 10 || !value.every(validRedirectUri)) return null;
  return value as string[];
}

function validClientIdUrl(value: string): URL | null {
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.hash || value.includes('#') || url.username || url.password || url.pathname === '/') return null;
  return url;
}

export function isOAuthRegistrationOpen(env: Partial<Bindings> | undefined): boolean {
  return (env?.OAUTH_REGISTRATION ?? '').trim().toLowerCase() === 'open';
}

export function allowedCimdClients(env: Partial<Bindings> | undefined): string[] {
  const configured = env?.OAUTH_CIMD_ALLOWED?.trim();
  if (!configured) return [CHATGPT_ID];
  return configured.split(/[,\s]+/).filter((id) => validClientIdUrl(id) !== null);
}


interface ResolvedClient { id: string; name: string; redirectUris: string[]; verified: boolean }

function keyName(client: ResolvedClient): string {
  if (client.verified) return client.name;
  const suffix = '（未確認）';
  return [...client.name].slice(0, 64 - [...suffix].length).join('') + suffix;
}

/**
 * 読めなかったときだけ使う、よく知った AI アプリの登録情報の写し（2026-12-14 に https://chatgpt.com/oauth/client.json を読んで写した）。
 * chatgpt.com の守り（Cloudflare）は、Workers の中からの読み取りを 403 で止めることがある（wrangler pages dev で 403 を確かめた・Node からは 200）。
 * 戻り先は chatgpt.com の決まった住所だけなので、写しを使っても認可コードは ChatGPT 以外に渡らない。
 * 読めたときは読んだ物を使う（OpenAI が戻り先を変えても追いつく）。
 */
const knownClients: Record<string, ResolvedClient> = {
  [CHATGPT_ID]: {
    id: CHATGPT_ID, name: 'ChatGPT', verified: true,
    redirectUris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
  },
};

async function readLimited(response: Response, limit: number): Promise<string | null> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) { await reader.cancel().catch(() => undefined); return null; }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { all.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(all);
}

/** CIMD（client_id が https の URL）なら取りに行き、それ以外は登録済みのクライアントを引く。 */
async function resolveClient(stores: Stores, fetcher: typeof fetch, clientId: string, allowed: string[]): Promise<ResolvedClient | null> {
  if (clientId.startsWith('https://')) {
    if (!allowed.includes(clientId)) return null;
    const url = validClientIdUrl(clientId);
    if (!url) return null;
    try {
      const response = await fetcher(clientId, { redirect: 'manual', signal: AbortSignal.timeout(5000), headers: { Accept: 'application/json', 'User-Agent': 'Xandurbolte-OAuth/1.0 (client metadata fetch)' } });
      if (response.status !== 200) return knownClients[clientId] ?? null;
      const text = await readLimited(response, CIMD_MAX_BYTES);
      if (text === null) return knownClients[clientId] ?? null;
      const data: unknown = JSON.parse(text);
      if (!isObject(data) || data.client_id !== clientId) return null;
      const redirectUris = readRedirectUris(data.redirect_uris);
      if (!redirectUris) return null;
      const name = knownClients[clientId]?.name ?? tidyClientName(data.client_name, tidyClientName(url.host));
      return { id: clientId, name, redirectUris, verified: true };
    } catch { return knownClients[clientId] ?? null; }
  }
  if (clientId.length === 0 || clientId.length > 200) return null;
  const client = await stores.oauth.findClient(clientId);
  return client ? { id: client.id, name: client.client_name, redirectUris: client.redirect_uris, verified: false } : null;
}

interface AuthRequest {
  client_id: string; redirect_uri: string; response_type: string; code_challenge: string; code_challenge_method: string;
  state: string | undefined; resource: string | undefined;
}
const readAuthRequest = (get: (name: string) => string | undefined): AuthRequest => ({
  client_id: get('client_id') ?? '', redirect_uri: get('redirect_uri') ?? '', response_type: get('response_type') ?? '',
  code_challenge: get('code_challenge') ?? '', code_challenge_method: get('code_challenge_method') ?? '',
  state: get('state'), resource: get('resource') || undefined,
});

const resourceAllowed = (resource: string, origin: string) => [origin, `${origin}/`, `${origin}/mcp`].includes(resource);

const jsonHeaders = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };

const pageStyle = 'body{font-family:system-ui,sans-serif;max-width:34rem;margin:2rem auto;padding:0 1rem;line-height:1.7;color:#1b1b1b}'
  + 'h1{font-size:1.3rem}ul{padding-left:1.2rem}label{display:block;margin:.6rem 0}input[type=checkbox]{display:inline;width:auto}input{display:block;width:100%;box-sizing:border-box;padding:.5rem;font-size:1rem}'
  + 'button{font-size:1rem;padding:.6rem 1.2rem;margin:.8rem .5rem 0 0;cursor:pointer}.note{color:#555;font-size:.9rem}.err{color:#b00020;font-weight:bold}'
  + '.warn{border:2px solid #b00020;background:#fff4f5;padding:0 1rem;overflow-wrap:anywhere}'
  + '.dest{font-size:1.4rem;font-weight:bold;margin:.4rem 0}.dest,.warn code{word-break:break-all}';

export function createOAuthRoutes(now: () => Date, fetcher: typeof fetch) {
  const app = new Hono<AppEnv>();
  const originOf = (c: Context<AppEnv>) => new URL(c.req.url).origin;

  // Referrer-Policy は same-origin にする。no-referrer だと、この画面のフォームの送信でブラウザが Origin を "null" にして
  // 下の送信元の確かめで 403 になる（2026-12-19 に本物の ChatGPT から試して止まった）。same-origin でも、
  // よその住所（chatgpt.com の戻り先など）へは参照元を送らない。
  const html = (c: Context<AppEnv>, body: string, status: 200 | 400 | 401 | 403 | 429, formAction: string) => c.body(
    `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<title>Yuirelay</title><style>${pageStyle}</style></head><body>${body}</body></html>`, status, {
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
    });
  const errorPage = (c: Context<AppEnv>, status: 400 | 403, title: string, text: string) => html(c,
    `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>`, status, `'none'`);

  type ReturnParams = Record<string, string | undefined>;
  const returnUrl = (c: Context<AppEnv>, redirectUri: string, params: ReturnParams) => {
    const url = new URL(redirectUri);
    for (const [name, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(name, value);
    url.searchParams.set('iss', originOf(c));
    return url;
  };

  const redirectBack = (c: Context<AppEnv>, redirectUri: string, params: ReturnParams) => {
    const url = returnUrl(c, redirectUri, params);
    // 戻り先（よその住所）へは参照元を送らない。許可画面の住所には state などが入っているため。
    c.header('Referrer-Policy', 'no-referrer');
    return c.redirect(url.toString(), 302);
  };

  // Chrome・Edge はフォーム送信後の転送の先の先まで form-action を適用する。
  // 2026-12-21 に Grok Bot の戻り先 www.cursor.com → cursor.com の 308 で止まった。
  // POST はここで終え、フォーム送信に当たらない meta refresh で移動する。
  // 自動で移動しないときのためにリンクも置き、どちらでも参照元を送らない。
  const returnPage = (c: Context<AppEnv>, redirectUri: string, params: ReturnParams) => {
    const url = returnUrl(c, redirectUri, params);
    const href = escapeHtml(url.toString());
    const host = escapeHtml(url.host);
    return c.body(
      `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
      + `<meta http-equiv="refresh" content="0;url=${href}">`
      + `<title>Yuirelay</title><style>${pageStyle}</style></head><body>`
      + `<h1>${host} に戻ります</h1><p>画面が切り替わらないときは、次のリンクを押してください。</p>`
      + `<a href="${href}">${host} に戻る</a></body></html>`, 200, {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
      });
  };

  /**
   * POST /oauth/authorize が、この許可画面のフォームから来たかを確かめる（よそのサイトからの送信を止める）。
   * - ブラウザが付ける Sec-Fetch-Site があって same-origin でなければ止める。
   * - Origin が自分の住所なら通す（ふつうのブラウザ）。
   * - Origin が "null" のときは、Sec-Fetch-Site が same-origin のときだけ通す。null だけでは通さない
   *   （直す前の許可画面〈Referrer-Policy: no-referrer〉を開いたままの人の送信は null になるため）。
   * - Origin も Sec-Fetch-Site も無いとき（ブラウザ以外）は今までどおり通す。
   */
  const fromOwnPage = (c: Context<AppEnv>) => {
    const requestOrigin = c.req.header('Origin');
    const site = c.req.header('Sec-Fetch-Site');
    if (site !== undefined && site !== 'same-origin') return false;
    if (requestOrigin === undefined || requestOrigin === originOf(c)) return true;
    return requestOrigin === 'null' && site === 'same-origin';
  };

  /** 同意ページの前に、client と redirect_uri、その他の入力を確かめる。 */
  async function check(c: Context<AppEnv>, request: AuthRequest, sendBack: typeof redirectBack | typeof returnPage) {
    const origin = originOf(c);
    const client = await resolveClient(c.get('stores'), fetcher, request.client_id, allowedCimdClients(c.env));
    if (!client || !client.redirectUris.includes(request.redirect_uri)) {
      return { response: errorPage(c, 400, 'この AI アプリを確かめられませんでした', 'つなぎ方が正しくないか、このアプリを確認できませんでした。AI アプリの画面から、もう一度やり直してください。') };
    }
    const fail = (error: string) => ({ response: sendBack(c, request.redirect_uri, { error, state: request.state }) });
    if (request.response_type !== 'code') return fail('unsupported_response_type');
    if (!/^[A-Za-z0-9_-]{43}$/.test(request.code_challenge) || request.code_challenge_method !== 'S256'
      || (request.state !== undefined && request.state.length > 1000)) return fail('invalid_request');
    if (request.resource !== undefined && !resourceAllowed(request.resource, origin)) return fail('invalid_target');
    return { client };
  }

  async function sessionUser(c: Context<AppEnv>): Promise<UserRecord | null> {
    const token = getCookie(c, SESSION_COOKIE);
    if (!validSessionToken(token)) return null;
    const stores = c.get('stores');
    const session = await stores.sessions.findById(await hashSessionToken(token));
    if (!session) return null;
    if (!(Date.parse(session.expires_at) > now().getTime())) { await stores.sessions.delete(session.id); return null; }
    return stores.users.findById(session.user_id);
  }

  function consentPage(c: Context<AppEnv>, client: ResolvedClient, request: AuthRequest, user: UserRecord | null, status: 200 | 401 | 429, message?: string, canRequest = false) {
    const name = escapeHtml(client.name);
    const redirect = new URL(request.redirect_uri);
    const hidden = Object.entries({
      client_id: request.client_id, redirect_uri: request.redirect_uri, response_type: request.response_type,
      code_challenge: request.code_challenge, code_challenge_method: request.code_challenge_method,
      state: request.state, resource: request.resource,
    }).filter((entry): entry is [string, string] => entry[1] !== undefined)
      .map(([key, value]) => `<input type="hidden" name="${key}" value="${escapeHtml(value)}">`).join('');
    const heading = client.verified
      ? `<h1>${name} が Yuirelay につなごうとしています</h1>`
      : '<h1>確かめられていないアプリが Yuirelay につなごうとしています</h1>'
        + '<div class="warn">'
        + `<p>このアプリは自分で「${name}」と名乗っていますが、Yuirelay はそれが本当かどうかを確かめていません。</p>`
        + '<p>許可すると、つなぐための鍵がこの住所に送られます:</p>'
        + `<p class="dest">${escapeHtml(redirect.host)}</p><code>${escapeHtml(request.redirect_uri)}</code>`
        + '<p>ChatGPT からつなぐときは、この画面ではなく「<strong>ChatGPT</strong> が Yuirelay につなごうとしています」と出ます。'
        + '自分で始めた覚えが無いときや、住所に見覚えが無いときは「やめる」を押してください。</p></div>';
    const body = heading
      + (message ? `<p class="err" role="alert">${escapeHtml(message)}</p>` : '')
      + '<p>許可すると、この AI アプリは、あなたの名前と権限の範囲で次のことができます。</p><ul>'
      + '<li>ゴールと今日の ToDo を読む・作る・直す・完了にする</li>'
      + '<li>コメントや、グループのチャット・議事録に書く</li>'
      + '</ul>'
      + '<p>ゴールを消すことはできません。</p>'
      + (client.verified ? `<p class="note">許可したあと ${escapeHtml(redirect.host)} に戻ります。</p>` : '')
      + `<p class="note">やめるときは、Yuirelay の AI の画面の鍵の一覧で「${escapeHtml(keyName(client))}」を取り消すと、つながらなくなります。</p>`
      + `<form method="post" action="/oauth/authorize">${hidden}`
      + `<label><input type="checkbox" name="can_request" value="1" autocomplete="off"${canRequest ? ' checked' : ''}> パソコンへの依頼も出せるようにする</label>`
      + '<p class="note">入れると、この AI が、つないだパソコンの Claude Code・Codex を動かせます。読み書きだけでよければ、入れないでください。</p>'
      + (user
        ? `<p>${escapeHtml(user.email)} でログインしています。</p>`
          + '<button type="submit" name="decision" value="allow">許可する</button>'
        : '<label>メールアドレス<input type="email" name="email" autocomplete="username" required></label>'
          + '<label>パスワード<input type="password" name="password" autocomplete="current-password" required minlength="10" maxlength="200"></label>'
          + '<button type="submit" name="decision" value="allow">ログインして許可する</button>')
      + '<button type="submit" name="decision" value="deny" formnovalidate>やめる</button></form>';
    return html(c, body, status, `'self' ${redirect.origin}`);
  }

  // ---- 配布する情報（DB 不要） ----
  const open = (c: Context<AppEnv>, data: unknown) => { c.header('Access-Control-Allow-Origin', '*'); c.header('Cache-Control', 'no-store'); return c.json(data); };
  const protectedResource = (c: Context<AppEnv>) => open(c, {
    resource: `${originOf(c)}/mcp`, authorization_servers: [originOf(c)], bearer_methods_supported: ['header'],
    resource_name: 'Yuirelay', scopes_supported: [SCOPE],
  });
  app.get('/.well-known/oauth-protected-resource', protectedResource);
  app.get('/.well-known/oauth-protected-resource/mcp', protectedResource);
  app.get('/.well-known/oauth-authorization-server', (c) => {
    const origin = originOf(c);
    return open(c, {
      issuer: origin, authorization_endpoint: `${origin}/oauth/authorize`, token_endpoint: `${origin}/oauth/token`,
      ...(isOAuthRegistrationOpen(c.env) ? { registration_endpoint: `${origin}/oauth/register` } : {}),
      response_types_supported: ['code'], response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: authMethods, scopes_supported: [SCOPE],
      client_id_metadata_document_supported: allowedCimdClients(c.env).length > 0, authorization_response_iss_parameter_supported: true,
    });
  });

  // ---- クライアント登録（RFC 7591） ----
  app.post('/oauth/register', async (c) => {
    const data: unknown = await c.req.json().catch(() => null);
    const bad = (error: string, error_description: string) => c.json({ error, error_description }, 400);
    if (!isObject(data)) return bad('invalid_client_metadata', 'JSON のオブジェクトを送ってください。');
    const redirectUris = readRedirectUris(data.redirect_uris);
    if (!redirectUris) return bad('invalid_redirect_uri', 'redirect_uris は 1〜10 個の https の URL（localhost だけ http 可）にしてください。');
    const method = data.token_endpoint_auth_method === undefined ? 'client_secret_basic' : data.token_endpoint_auth_method;
    if (typeof method !== 'string' || !authMethods.includes(method as OAuthAuthMethod)) {
      return bad('invalid_client_metadata', 'token_endpoint_auth_method は none・client_secret_post・client_secret_basic のどれかにしてください。');
    }
    const issuedAt = now();
    const oauth = c.get('stores').oauth;
    const timestamp = issuedAt.toISOString();
    await oauth.deleteUnusedClients(new Date(issuedAt.getTime() - 24 * 3600_000).toISOString(), timestamp);
    const bucket = ipBucket(c.req.header('CF-Connecting-IP'));
    const ipHash = await signupIpHash(bucket, issuedAt);
    const since = new Date(issuedAt.getTime() - 3600_000);
    const hourlySince = since.toISOString();
    // UTC の日付が変わっても直近 1 時間は前日の印も数える。保存は当日の印だけ。
    const countHashes = [ipHash];
    if (hourlySince.slice(0, 10) !== timestamp.slice(0, 10)) countHashes.push(await signupIpHash(bucket, since));
    const authMethod = method as OAuthAuthMethod;
    const secret = authMethod === 'none' ? undefined : `xbs_${randomToken(32)}`;
    const client: OAuthClientRecord = {
      id: `xba_${randomToken(16)}`, client_name: tidyClientName(data.client_name), redirect_uris: redirectUris,
      registration_ip_hash: ipHash,
      token_endpoint_auth_method: authMethod, secret_hash: secret ? await hashApiKey(secret) : null, created_at: timestamp,
    };
    const created = await oauth.createClient(client, {
      hourly: readLimit(c.env?.OAUTH_REGISTRATION_IP_HOURLY_LIMIT, 10),
      hourlySince, countHashes,
    });
    c.header('Cache-Control', 'no-store');
    if (!created) {
      c.header('Retry-After', '3600');
      return c.json({ error: 'temporarily_unavailable', error_description: '短い間に登録が集中しています。1 時間ほどしてからもう一度お試しください。' }, 429);
    }
    return c.json({
      client_id: client.id, client_id_issued_at: Math.floor(issuedAt.getTime() / 1000), client_name: client.client_name,
      redirect_uris: client.redirect_uris, grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
      token_endpoint_auth_method: authMethod, ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
    }, 201);
  });

  // ---- 認可 ----
  app.get('/oauth/authorize', async (c) => {
    const request = readAuthRequest((name) => c.req.query(name));
    const checked = await check(c, request, redirectBack);
    if ('response' in checked) return checked.response;
    return consentPage(c, checked.client, request, await sessionUser(c), 200);
  });

  app.post('/oauth/authorize', async (c) => {
    const origin = originOf(c);
    if (!fromOwnPage(c)) return errorPage(c, 403, 'この送信元からの操作は許可されていません', 'Yuirelay の画面から、もう一度やり直してください。');
    const rejected = await checkBody(c);
    if (rejected) return rejected;
    const form = await c.req.parseBody().catch(() => ({} as Record<string, unknown>));
    const text = (name: string) => { const value = form[name]; return typeof value === 'string' ? value : undefined; };
    const canRequest = text('can_request') === '1';
    const request = readAuthRequest(text);
    const checked = await check(c, request, returnPage);
    if ('response' in checked) return checked.response;
    const { client } = checked;
    if (text('decision') !== 'allow') return returnPage(c, request.redirect_uri, { error: 'access_denied', state: request.state });

    const stores = c.get('stores');
    let user: UserRecord | null;
    const email = text('email');
    const password = text('password');
    if (email !== undefined || password !== undefined) {
      const credentials = readCredentials({ email: email ?? '', password: password ?? '' });
      const found = credentials ? await stores.users.findByEmail(credentials.email) : null;
      const checked = credentials ? await checkPassword(c, now(), { email: credentials.email }, found, credentials.password) : 'wrong';
      if (typeof checked === 'number') {
        c.header('Retry-After', String(checked));
        return consentPage(c, client, request, null, 429, loginWaitMessage(checked), canRequest);
      }
      const token = found && checked === 'ok' ? await createPasswordSession(stores.sessions, found, now()) : null;
      if (!found || !token) return consentPage(c, client, request, null, 401, invalidCredentials, canRequest);
      user = found;
      setCookie(c, SESSION_COOKIE, token, { ...SESSION_COOKIE_OPTIONS, maxAge: SESSION_MAX_AGE });
    } else {
      user = await sessionUser(c);
      if (!user) return consentPage(c, client, request, null, 401, 'ログインしてください。', canRequest);
    }

    const limit = isTrusted(c.env, user.email) ? 0 : freeKeyLimit(c.env);
    if (limit && reachedLimit((await stores.apiKeys.listActive(user.id)).length, limit)) {
      return errorPage(c, 403, '鍵を作れません', keyLimitMessage(limit));
    }
    const code = randomToken(32);
    const created = now();
    await stores.oauth.createCode({
      code_hash: await hashApiKey(code), client_id: client.id, client_name: keyName(client), user_id: user.id,
      redirect_uri: request.redirect_uri, code_challenge: request.code_challenge, resource: request.resource ?? `${origin}/mcp`,
      created_at: created.toISOString(), expires_at: new Date(created.getTime() + CODE_SECONDS * 1000).toISOString(), used_at: null,
      grant_token_id: null, reused_at: null, can_request: canRequest ? 1 : 0,
    });
    return returnPage(c, request.redirect_uri, { code, state: request.state });
  });

  // ---- トークン ----
  app.post('/oauth/token', async (c) => {
    const stores = c.get('stores');
    const origin = originOf(c);
    const reply = (status: 200 | 400 | 401, data: unknown, headers: Record<string, string> = {}) => c.json(data, status, { ...jsonHeaders, ...headers });
    let clientId = '';
    let grantType: string | null = null;
    const fail = (reason: string, error: string, description: string, status: 400 | 401 = 400, headers: Record<string, string> = {}) => {
      console.warn({ oauth_token: 'rejected', error, reason, client: describeClient(clientId), grant_type: describeGrant(grantType) });
      return reply(status, { error, error_description: description }, headers);
    };
    if (c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/x-www-form-urlencoded') {
      return fail('content_type', 'invalid_request', 'Content-Type は application/x-www-form-urlencoded にしてください。');
    }
    const rejected = await checkBody(c);
    if (rejected) return rejected;
    const form = new URLSearchParams(await c.req.text().catch(() => ''));

    clientId = form.get('client_id') ?? '';
    grantType = form.get('grant_type');
    // クライアント認証
    const basic = /^Basic ([A-Za-z0-9+/=_-]+)$/i.exec(c.req.header('Authorization') ?? '')?.[1];
    const invalidClient = (reason: string) => fail(reason, 'invalid_client', 'クライアントを確かめられませんでした。', 401, basic ? { 'WWW-Authenticate': 'Basic realm="oauth"' } : {});
    if (form.has('client_assertion') || form.has('client_assertion_type')) return invalidClient('client_assertion');
    let clientSecret: string | undefined = form.get('client_secret') ?? undefined;
    if (basic) {
      try {
        const decoded = new TextDecoder().decode(Uint8Array.from(atob(basic.replace(/-/g, '+').replace(/_/g, '/')), (ch) => ch.charCodeAt(0)));
        const index = decoded.indexOf(':');
        if (index < 0) return invalidClient('basic_malformed');
        const id = decodeURIComponent(decoded.slice(0, index).replace(/\+/g, '%20'));
        if (clientId && clientId !== id) return invalidClient('client_id_mismatch');
        clientId = id;
        clientSecret = decodeURIComponent(decoded.slice(index + 1).replace(/\+/g, '%20'));
      } catch { return invalidClient('basic_malformed'); }
    }
    if (clientSecret === '') clientSecret = undefined;
    if (!clientId) return invalidClient('client_missing');
    if (clientId.startsWith('https://')) {
      if (clientSecret !== undefined) return invalidClient('cimd_secret_present');
      if (!allowedCimdClients(c.env).includes(clientId)) return invalidClient('cimd_not_allowed');
    } else {
      const client = await stores.oauth.findClient(clientId);
      if (!client) return invalidClient('client_not_registered');
      if (client.token_endpoint_auth_method === 'none') {
        if (clientSecret !== undefined) return invalidClient('secret_unexpected');
      } else if (clientSecret === undefined || !client.secret_hash || await hashApiKey(clientSecret) !== client.secret_hash) {
        return invalidClient('secret_mismatch');
      }
    }

    const resource = form.get('resource') || undefined;
    const issue = async () => {
      const issued = now();
      const access = `xbo_${randomToken(32)}`;
      const refresh = `xbr_${randomToken(32)}`;
      return {
        access, refresh,
        record: {
          access_hash: await hashApiKey(access), access_expires_at: new Date(issued.getTime() + ACCESS_SECONDS * 1000).toISOString(),
          refresh_hash: await hashApiKey(refresh), refresh_expires_at: new Date(issued.getTime() + REFRESH_SECONDS * 1000).toISOString(),
        },
      };
    };
    const tokenBody = (access: string, refresh: string) => ({
      access_token: access, token_type: 'Bearer', expires_in: ACCESS_SECONDS, refresh_token: refresh, scope: SCOPE,
    });

    if (grantType === 'authorization_code') {
      const code = form.get('code');
      const redirectUri = form.get('redirect_uri');
      const verifier = form.get('code_verifier');
      if (!code || !redirectUri || !verifier) return fail('params_missing', 'invalid_request', 'code・redirect_uri・code_verifier が必要です。');
      if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return fail('verifier_malformed', 'invalid_request', 'code_verifier の形が正しくありません。');
      const invalidGrant = (reason: string) => fail(reason, 'invalid_grant', '認可コードが正しくないか、期限切れです。');
      if (!/^[A-Za-z0-9_-]{43}$/.test(code)) return invalidGrant('code_malformed');
      const codeHash = await hashApiKey(code);
      const record = await stores.oauth.findCode(codeHash);
      if (!record) return invalidGrant('code_not_found');
      if (record.client_id !== clientId) return invalidGrant('code_client_mismatch');
      if (record.redirect_uri !== redirectUri) return invalidGrant('code_redirect_mismatch');
      const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
      if (challenge !== record.code_challenge) return invalidGrant('pkce_mismatch');
      // コードだけを入手した人が許可を止められないよう、再使用の判定は PKCE の確認後に行う。
      const timestamp = now().toISOString();
      const rejectReuse = async (reason: string) => {
        await stores.oauth.revokeReusedCode(codeHash, timestamp);
        return invalidGrant(reason);
      };
      if (record.used_at !== null) return rejectReuse('code_reused');
      if (!(record.expires_at > timestamp)) return invalidGrant('code_expired');
      if (resource !== undefined && !resourceAllowed(resource, origin)) return invalidGrant('resource_mismatch');
      const owner = isSignupOpen(c.env) ? await stores.users.findById(record.user_id) : null;
      const limit = isTrusted(c.env, owner?.email ?? '') ? 0 : freeKeyLimit(c.env);
      const tokenId = crypto.randomUUID();
      if (!await stores.oauth.consumeCode(codeHash, timestamp, tokenId)) return rejectReuse('consume_failed');
      const { access, refresh, record: hashes } = await issue();
      const keyId = crypto.randomUUID();
      const granted = await stores.oauth.createGrant({
        id: keyId, user_id: record.user_id, name: tidyClientName(record.client_name), key_hash: await hashApiKey(`unused_${randomToken(32)}`),
        created_at: timestamp, last_used_at: null, revoked_at: null, can_request: record.can_request, expires_at: null,
      }, { id: tokenId, api_key_id: keyId, client_id: clientId, ...hashes, created_at: timestamp, revoked_at: null } satisfies OAuthTokenRecord, codeHash, limit);
      if (!granted && limit && reachedLimit((await stores.apiKeys.listActive(record.user_id)).length, limit)) {
        return fail('key_limit', 'invalid_grant', keyLimitMessage(limit));
      }
      if (!granted) return invalidGrant('grant_failed');
      return reply(200, tokenBody(access, refresh));
    }

    if (grantType === 'refresh_token') {
      const refreshToken = form.get('refresh_token') ?? '';
      const invalidGrant = (reason: string) => fail(reason, 'invalid_grant', 'リフレッシュトークンが正しくないか、期限切れです。');
      if (!/^xbr_[A-Za-z0-9_-]{43}$/.test(refreshToken)) return invalidGrant('refresh_malformed');
      if (resource !== undefined && !resourceAllowed(resource, origin)) return invalidGrant('resource_mismatch');
      const oldHash = await hashApiKey(refreshToken);
      const timestamp = now().toISOString();
      const rejectReuse = async (reason: string) => {
        await stores.oauth.revokeReusedRefresh(oldHash, timestamp, clientId);
        return invalidGrant(reason);
      };
      const token = await stores.oauth.findByRefreshHash(oldHash, timestamp);
      if (!token) return rejectReuse('refresh_not_found_or_reused');
      if (token.client_id !== clientId) return invalidGrant('refresh_client_mismatch');
      const { access, refresh, record } = await issue();
      if (!await stores.oauth.rotate(token.id, oldHash, record, timestamp)) return rejectReuse('rotate_failed');
      return reply(200, tokenBody(access, refresh));
    }

    return fail('grant_type_unsupported', 'unsupported_grant_type', 'authorization_code と refresh_token だけに対応しています。');
  });

  return app;
}
