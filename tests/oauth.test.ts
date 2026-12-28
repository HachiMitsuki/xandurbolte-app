import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type Bindings } from '../src/server/app';
import { allowedCimdClients, isOAuthRegistrationOpen } from '../src/server/oauth';
import { ipBucket, signupIpHash } from '../src/server/access';
import { hashApiKey } from '../src/server/keys';
import { createMemoryStores } from '../src/server/stores/memory';
import { createSession } from '../src/server/session';
import { hashPassword } from '../src/server/password';
import type { Stores } from '../src/server/stores/types';
import { applyMigration, insertOldUser, migrationFiles, sqliteStores } from './today-sqlite';

const origin = 'https://xandurbolte.example';
const redirect = 'https://client.example/callback';
const cimdId = 'https://client.example/oauth/client.json';
const chatgptId = 'https://chatgpt.com/oauth/client.json';
const chatgptRedirect = 'https://chatgpt.com/connector_platform_oauth_redirect';
const verifier = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOP0123456789';
const b64url = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const challengeOf = async (value: string) => b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
const readOnlyTools = ['list_today_todos', 'list_teams', 'get_goal', 'get_goal_tree', 'search_goals', 'list_comments', 'list_machines',
  'list_claude_requests', 'list_team_messages', 'list_team_minutes', 'get_team_minutes', 'get_grok_reply', 'list_request_events', 'get_request_overview', 'get_signing_gist'];

describe.each(['memory', 'D1 SQL'] as const)('OAuth（ChatGPT などの AI アプリ）(%s)', (kind) => {
  let stores: Stores;
  let app: ReturnType<typeof createApp>;
  let fixture: ReturnType<typeof sqliteStores> | undefined;
  let ownerCookie: string;
  let now: Date;
  let cimd: (url: string) => Response;
  let env: Partial<Bindings>;
  beforeEach(async () => {
    env = { OAUTH_REGISTRATION: 'open', OAUTH_CIMD_ALLOWED: `${cimdId} ${chatgptId}` };
    now = new Date('2026-11-02T00:00:00.000Z');
    cimd = () => new Response('not found', { status: 404 });
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    app = createApp({ stores, now: () => now, fetch: (async (input: RequestInfo | URL) => cimd(String(input))) as typeof fetch });
    await stores.users.create({ id: 'owner', email: 'owner@example.com', password_hash: '', password_salt: '', password_iterations: 100000, created_at: now.toISOString() });
    ownerCookie = `xb_session=${await createSession(stores.sessions, 'owner', now)}`;
  });
  afterEach(() => fixture?.close());

  const register = (body: unknown = { redirect_uris: [redirect], client_name: 'ChatGPT', token_endpoint_auth_method: 'none' }, ip?: string) =>
    app.request(`${origin}/oauth/register`, { method: 'POST', headers: {
      'Content-Type': 'application/json', ...(ip ? { 'CF-Connecting-IP': ip } : {}),
    }, body: JSON.stringify(body) }, env);
  async function registered(body?: unknown) {
    const response = await register(body);
    expect(response.status).toBe(201);
    return response.json() as Promise<{ client_id: string; client_secret?: string; client_name: string }>;
  }
  async function authorizeQuery(clientId: string, extra: Record<string, string | undefined> = {}) {
    const params: Record<string, string | undefined> = {
      client_id: clientId, redirect_uri: redirect, response_type: 'code', code_challenge: await challengeOf(verifier),
      code_challenge_method: 'S256', state: 'st1', resource: origin, ...extra,
    };
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) if (value !== undefined) search.set(key, value);
    return search;
  }
  const getAuthorize = async (clientId: string, extra: Record<string, string | undefined> = {}, cookie?: string) =>
    app.request(`${origin}/oauth/authorize?${await authorizeQuery(clientId, extra)}`, { headers: cookie ? { Cookie: cookie } : {} }, env);
  async function postAuthorize(clientId: string, fields: Record<string, string> = {}, extra: Record<string, string | undefined> = {}, headers: Record<string, string> = {}) {
    const form = await authorizeQuery(clientId, extra);
    for (const [key, value] of Object.entries(fields)) form.set(key, value);
    return app.request(`${origin}/oauth/authorize`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: origin, ...headers }, body: form.toString() }, env);
  }
  async function readReturnUrl(response: Response) {
    expect(response.status).toBe(200);
    expect(response.headers.get('Location')).toBeNull();
    const html = await response.text();
    const href = html.match(/<meta http-equiv="refresh" content="0;url=([^"]+)">/)?.[1];
    if (!href) throw new Error('戻る画面に meta refresh の URL がありません');
    expect(html).toContain(`<a href="${href}">`);
    return new URL(href.replace(/&quot;/g, '"').replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
  }
  async function getCode(clientId: string, extra: Record<string, string | undefined> = {}) {
    const response = await postAuthorize(clientId, { decision: 'allow' }, extra, { Cookie: ownerCookie });
    const location = await readReturnUrl(response);
    expect(location.origin + location.pathname).toBe(redirect);
    expect(location.searchParams.get('iss')).toBe(origin);
    expect(location.searchParams.get('state')).toBe('st1');
    return location.searchParams.get('code')!;
  }
  function token(fields: Record<string, string>, headers: Record<string, string> = {}) {
    return app.request(`${origin}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(fields).toString() }, env);
  }
  const refresh = (clientId: string, value: string) =>
    token({ grant_type: 'refresh_token', client_id: clientId, refresh_token: value });
  async function expectInvalidGrant(response: Response) {
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('invalid_grant');
  }
  const exchange = (clientId: string, code: string, extra: Record<string, string> = {}, headers: Record<string, string> = {}) =>
    token({ grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: redirect, code_verifier: verifier, resource: origin, ...extra }, headers);
  async function tokens(clientId: string, canRequest = false) {
    const response = await exchange(clientId, await getCode(clientId, canRequest ? { can_request: '1' } : {}));
    expect(response.status).toBe(200);
    return response.json() as Promise<{ access_token: string; refresh_token: string; token_type: string; expires_in: number; scope: string }>;
  }
  const mcp = (access: string | undefined, body: unknown, headers: Record<string, string> = {}) => app.request(`${origin}/mcp`, { method: 'POST', headers: {
    'Content-Type': 'application/json', ...(access ? { Authorization: `Bearer ${access}` } : {}), ...headers }, body: JSON.stringify(body) }, env);
  const rpc = (access: string, method: string, params?: unknown, headers: Record<string, string> = {}) =>
    mcp(access, { jsonrpc: '2.0', id: 1, method, ...(params === undefined ? {} : { params }) }, headers);

  const metadata = async () => (await app.request(`${origin}/.well-known/oauth-authorization-server`, {}, env)).json();

  it('F1 既定では登録を閉じ、ChatGPT は写しから許可・トークン・MCP まで通す', async () => {
    env = {};
    const info = await metadata();
    expect(info).not.toHaveProperty('registration_endpoint');
    expect(info.client_id_metadata_document_supported).toBe(true);
    const request = new Request(`${origin}/oauth/register`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: [redirect] }),
    });
    const before = fixture?.queries.length;
    const denied = await app.request(request, undefined, env);
    expect(request.bodyUsed).toBe(false);
    expect(denied.status).toBe(403);
    expect(denied.headers.get('Cache-Control')).toBe('no-store');
    expect(await denied.json()).toEqual({ error: 'access_denied', error_description: 'このサーバーは自動の登録を受け付けていません。' });
    if (fixture) expect(fixture.queries.length).toBe(before);
    expect(await stores.oauth.deleteUnusedClients('9999-01-01T00:00:00.000Z', now.toISOString())).toBe(0);
    // DB 接続の確認や自動移行よりも先に断る。
    expect((await createApp().request(`${origin}/oauth/register`, { method: 'POST' }, env)).status).toBe(403);
    const calls: string[] = [];
    cimd = (url) => { calls.push(url); return new Response('', { status: 403 }); };
    const extra = { redirect_uri: chatgptRedirect };
    expect((await getAuthorize(chatgptId, extra)).status).toBe(200);
    expect(calls).toEqual([chatgptId]);
    const allowed = await postAuthorize(chatgptId, { decision: 'allow' }, extra, { Cookie: ownerCookie });
    const code = (await readReturnUrl(allowed)).searchParams.get('code')!;
    const exchanged = await exchange(chatgptId, code, extra);
    expect(exchanged.status).toBe(200);
    expect((await rpc((await exchanged.json()).access_token, 'ping')).status).toBe(200);
    expect((await stores.apiKeys.listActive('owner'))[0]?.name).toBe('ChatGPT');
  });

  it('F2 前後の空白と大文字小文字を無視して open のときだけ登録を開く', () => {
    for (const value of ['open', ' OPEN ', 'Open\n']) expect(isOAuthRegistrationOpen({ OAUTH_REGISTRATION: value })).toBe(true);
    for (const value of [undefined, '', 'closed', 'true', '1']) expect(isOAuthRegistrationOpen({ OAUTH_REGISTRATION: value })).toBe(false);
    expect(isOAuthRegistrationOpen(undefined)).toBe(false);
  });

  it('F3 回線ごとの上限は直近 1 時間。入力の不備は数えず、IPv6 は /64、ヘッダーなしは共通', async () => {
    env.OAUTH_REGISTRATION_IP_HOURLY_LIMIT = '3';
    const ip = '203.0.113.5';
    for (let i = 0; i < 5; i++) expect((await register({}, ip)).status).toBe(400);
    for (const [first, fourth] of [[ip, ip], ['2001:db8:0:1::1', '2001:DB8:0:1:ffff::2'], [undefined, undefined]] as const) {
      for (let i = 0; i < 3; i++) {
        const accepted = await register(undefined, first);
        expect(accepted.status).toBe(201);
        const client = await stores.oauth.findClient((await accepted.json()).client_id);
        expect(client?.registration_ip_hash).toBe(await signupIpHash(ipBucket(first), now));
      }
      const blocked = await register(undefined, fourth);
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get('Retry-After')).toBe('3600');
      expect(blocked.headers.get('Cache-Control')).toBe('no-store');
      expect(await blocked.json()).toEqual({ error: 'temporarily_unavailable', error_description: '短い間に登録が集中しています。1 時間ほどしてからもう一度お試しください。' });
    }
    expect((await register(undefined, '203.0.113.6')).status).toBe(201);
    expect((await register(undefined, '2001:db8:0:2::1')).status).toBe(201);
    now = new Date(now.getTime() + 60 * 60_000);
    expect((await register(undefined, ip)).status).toBe(429);
    now = new Date(now.getTime() + 60_000);
    expect((await register(undefined, ip)).status).toBe(201);
    env.OAUTH_REGISTRATION_IP_HOURLY_LIMIT = '0';
    for (let i = 0; i < 12; i++) expect((await register(undefined, ip)).status).toBe(201);
  });

  it('F3 既定では同じ回線から同時に申し込んでも 10 件まで', async () => {
    const responses = await Promise.all(Array.from({ length: 12 }, () => register()));
    expect(responses.filter((r) => r.status === 201)).toHaveLength(10);
    expect(responses.filter((r) => r.status === 429)).toHaveLength(2);
    expect(await stores.oauth.deleteUnusedClients('9999-01-01T00:00:00.000Z', now.toISOString())).toBe(10);
  });

  it('G2 UTC の日付をまたいでも同じ回線の直近 1 時間を数え、当日の印だけを保存する', async () => {
    env.OAUTH_REGISTRATION_IP_HOURLY_LIMIT = '3';
    const ip = '203.0.113.5';
    now = new Date('2026-11-02T23:30:00Z');
    for (let i = 0; i < 3; i++) expect((await register(undefined, ip)).status).toBe(201);
    now = new Date('2026-11-03T00:10:00Z');
    expect((await register(undefined, ip)).status).toBe(429);
    now = new Date('2026-11-03T00:31:00Z');
    const accepted = await register(undefined, ip);
    expect(accepted.status).toBe(201);
    const client = await stores.oauth.findClient((await accepted.json()).client_id);
    expect(client?.registration_ip_hash).toBe(await signupIpHash(ip, now));
  });

  it('F4 回線の印の元になる IPv6 の省略形・ゾーン・IPv4・不明な値', () => {
    for (const ip of ['2001:db8:0:1:aaaa::1', '2001:0DB8:0:1::2', '2001:db8:0:1:2:3:4:5']) {
      expect(ipBucket(ip)).toBe('2001:db8:0:1::/64');
    }
    expect(ipBucket('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    expect(ipBucket('::1')).toBe('0:0:0:0::/64');
    expect(ipBucket(' 203.0.113.5 ')).toBe('203.0.113.5');
    expect(ipBucket(undefined)).toBe('unknown');
    expect(ipBucket('  ')).toBe('unknown');
    expect(ipBucket('1::2::3')).toBe('1::2::3');
  });

  it('F5 24 時間を過ぎてトークンのない登録だけを片付ける', async () => {
    const t = now.getTime();
    const a = await registered();
    const b = await registered();
    const issued = await tokens(b.client_id);
    now = new Date(t + 23 * 3600_000);
    const c = await registered();
    expect((await getAuthorize(a.client_id)).status).toBe(200);
    now = new Date(t + 24 * 3600_000);
    await registered();
    expect((await getAuthorize(a.client_id)).status).toBe(200);
    now = new Date(t + 25 * 3600_000);
    expect((await register({})).status).toBe(400);
    expect((await getAuthorize(a.client_id)).status).toBe(200);
    await registered();
    expect((await getAuthorize(a.client_id)).status).toBe(400);
    expect((await getAuthorize(b.client_id)).status).toBe(200);
    expect((await getAuthorize(c.client_id)).status).toBe(200);
    expect((await token({ grant_type: 'refresh_token', client_id: b.client_id, refresh_token: issued.refresh_token })).status).toBe(200);
  });

  it('G3 登録から 25 時間後も未交換の認可コードが有効な間は残し、期限が切れたら片付ける', async () => {
    const a = await registered();
    const e = await registered();
    now = new Date(now.getTime() + 25 * 3600_000);
    const code = await getCode(a.client_id);
    await getCode(e.client_id);
    await registered();
    expect((await getAuthorize(a.client_id)).status).toBe(200);
    expect((await getAuthorize(e.client_id)).status).toBe(200);
    expect((await exchange(a.client_id, code)).status).toBe(200);
    now = new Date(now.getTime() + 11 * 60_000);
    await registered();
    expect((await getAuthorize(e.client_id)).status).toBe(400);
    expect((await getAuthorize(a.client_id)).status).toBe(200);
  });

  it('F6 CIMD の既定と区切り。一覧外は取得せず、トークンも断る', async () => {
    expect(allowedCimdClients(undefined)).toEqual([chatgptId]);
    expect(allowedCimdClients({})).toEqual([chatgptId]);
    expect(allowedCimdClients({ OAUTH_CIMD_ALLOWED: ' \n\t ' })).toEqual([chatgptId]);
    const other = 'https://X.example/a.json';
    expect(allowedCimdClients({ OAUTH_CIMD_ALLOWED: ` ${other},${cimdId} invalid\n${chatgptId} ` })).toEqual([other, cimdId, chatgptId]);
    const calls: string[] = [];
    cimd = (url) => { calls.push(url); return new Response('', { status: 403 }); };
    env = {};
    expect((await getAuthorize(cimdId)).status).toBe(400);
    expect((await getAuthorize(chatgptId.replace('chatgpt.com', 'CHATGPT.com'))).status).toBe(400);
    const rejected = await token({ grant_type: 'authorization_code', client_id: cimdId });
    expect(rejected.status).toBe(401);
    expect((await rejected.json()).error).toBe('invalid_client');
    env.OAUTH_CIMD_ALLOWED = 'http://x.example/a.json https://x.example/';
    expect((await metadata()).client_id_metadata_document_supported).toBe(false);
    expect((await getAuthorize(chatgptId, { redirect_uri: chatgptRedirect })).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('F7 ChatGPT の JSON から戻り先を読み、名前は固定する', async () => {
    cimd = () => Response.json({ client_id: chatgptId, redirect_uris: [redirect], client_name: 'Evil' });
    const page = await getAuthorize(chatgptId);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('<h1>ChatGPT が Yuirelay につなごうとしています</h1>');
    expect(html).toContain('許可したあと client.example に戻ります');
    expect(html).not.toContain('Evil');
    expect(html).not.toContain('class="warn"');
  });

  it('F8 ChatGPT を名乗る登録には未確認の見出し、警告、送り先と鍵の名前を出す', async () => {
    const client = await registered();
    const html = await (await getAuthorize(client.client_id)).text();
    expect(html).toContain('<h1>確かめられていないアプリが Yuirelay につなごうとしています</h1><div class="warn">');
    expect(html).not.toContain('ChatGPT が Yuirelay につなごうとしています');
    expect(html.replace(/<\/?strong>/g, '')).toContain('この画面ではなく「ChatGPT が Yuirelay につなごうとしています」と出ます。');
    expect(html).toContain('このアプリは自分で「ChatGPT」と名乗っています');
    expect(html).toContain('<p class="dest">client.example</p>');
    expect(html).toContain(`<code>${redirect}</code>`);
    expect(html).toContain('鍵の一覧で「ChatGPT（未確認）」');
    const uri = 'https://bücher.example/cb';
    const idn = await registered({ redirect_uris: [uri] });
    const page = await getAuthorize(idn.client_id, { redirect_uri: uri });
    expect(await page.text()).toContain(`<p class="dest">xn--bcher-kva.example</p><code>${uri}</code>`);
  });

  it('F8 64 字の名前でも鍵の末尾に未確認の印が残る', async () => {
    const client = await registered({ redirect_uris: [redirect], client_name: 'あ'.repeat(64), token_endpoint_auth_method: 'none' });
    await tokens(client.client_id);
    const key = (await stores.apiKeys.listActive('owner'))[0]!;
    expect([...key.name]).toHaveLength(64);
    expect(key.name.endsWith('（未確認）')).toBe(true);
    expect(await (await getAuthorize(client.client_id)).text()).toContain(`鍵の一覧で「${key.name}」`);
  });

  it('F9 登録を閉じたあとも以前の登録で許可とトークンの交換ができる', async () => {
    const client = await registered();
    env = {};
    const page = await getAuthorize(client.client_id);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<h1>確かめられていないアプリが Yuirelay につなごうとしています</h1>');
    await tokens(client.client_id);
  });

  it('(a) 配布する情報の中身', async () => {
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const response = await app.request(`${origin}${path}`, {}, env);
      expect(response.status).toBe(200);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
      expect(await response.json()).toEqual({ resource: `${origin}/mcp`, authorization_servers: [origin], bearer_methods_supported: ['header'],
        resource_name: 'Yuirelay', scopes_supported: ['xandurbolte'] });
    }
    const response = await app.request(`${origin}/.well-known/oauth-authorization-server`, {}, env);
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(await response.json()).toEqual({
      issuer: origin, authorization_endpoint: `${origin}/oauth/authorize`, token_endpoint: `${origin}/oauth/token`, registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ['code'], response_modes_supported: ['query'], grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      scopes_supported: ['xandurbolte'], client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true,
    });
  });

  it('(b) 鍵なしの /mcp は 401 で OAuth の入口を知らせる', async () => {
    const response = await mcp(undefined, { jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toBe(`Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`);
  });

  it('(c) 登録 → 同意ページ。名前はエスケープされ、CSP に戻り先が入る', async () => {
    const client = await registered({ redirect_uris: [redirect], client_name: '<b>悪い</b>アプリ', token_endpoint_auth_method: 'none' });
    expect(client.client_id).toMatch(/^xba_[A-Za-z0-9_-]{22}$/);
    const response = await getAuthorize(client.client_id);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain('&lt;b&gt;悪い&lt;/b&gt;アプリ');
    expect(text).not.toContain('<b>悪い');
    expect(text).toContain('ログインして許可する');
    expect(text).toContain('client.example');
    const csp = response.headers.get('Content-Security-Policy')!;
    expect(csp).toContain("form-action 'self' https://client.example");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(response.headers.get('X-Frame-Options')).toBe('DENY');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const loggedIn = await (await getAuthorize(client.client_id, {}, ownerCookie)).text();
    expect(loggedIn).toContain('owner@example.com でログインしています');
    expect(loggedIn).toContain('value="allow"');
  });

  async function checkRequest(access: string, allowed: boolean, viaOAuth = true) {
    const list = await (await rpc(access, 'tools/list')).json();
    const names = list.result.tools.map((tool: { name: string }) => tool.name);
    expect(names.includes('register_machine')).toBe(!viaOAuth && allowed);
    for (const name of ['create_claude_request', 'reply_claude_request']) expect(names.includes(name)).toBe(allowed);
    const goal = await (await rpc(access, 'tools/call', { name: 'create_goal', arguments: { title: '試験' } })).json();
    const goal_id = JSON.parse(goal.result.content[0].text).goal.id;
    const result = (await (await rpc(access, 'tools/call', { name: 'create_claude_request',
      arguments: { goal_id, text: '試験', model: 'sonnet' } })).json()).result;
    if (allowed) expect(JSON.parse(result.content[0].text).request.id).toBeTruthy();
    else {
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('つなぎ直すときに『パソコンへの依頼も出せるようにする』');
    }
  }

  it.each([false, true])('許可画面の選択 %s を引き換え・更新で変えられない', async (allowed) => {
    const client = await registered();
    const initial = await (await getAuthorize(client.client_id, { can_request: '1' }, ownerCookie)).text();
    expect(initial).toContain('type="checkbox" name="can_request"');
    expect(initial).not.toMatch(/name="can_request"[^>]*checked/);
    const pc = await app.request(origin + '/api/machines', { method: 'POST', headers: {
      Cookie: ownerCookie, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'PC' }) }, env);
    expect(pc.status).toBe(201);
    const code = await getCode(client.client_id, allowed ? { can_request: '1' } : {});
    const issued = await (await exchange(client.client_id, code, { can_request: allowed ? '0' : '1' })).json();
    await checkRequest(issued.access_token, allowed);
    const renewed = await (await refresh(client.client_id, issued.refresh_token)).json();
    await checkRequest(renewed.access_token, allowed);
    expect(await stores.apiKeys.listActive('owner')).toMatchObject([{ can_request: allowed ? 1 : 0, expires_at: null }]);
  });

  it.runIf(kind === 'D1 SQL')('0028 の鍵と OAuth 接続は 0029 適用後も依頼できる', async () => {
    fixture?.close();
    const index = migrationFiles.indexOf('0029_api_key_scope.sql');
    fixture = sqliteStores(migrationFiles.slice(0, index));
    stores = fixture.stores;
    app = createApp({ stores, now: () => now });
    const user = { id: 'owner', email: 'owner@example.com', created_at: now.toISOString() };
    insertOldUser(fixture.sqlite, user.id, user.created_at);
    const key = 'xbk_' + 'a'.repeat(43);
    const oldRefresh = 'xbr_' + 'b'.repeat(43);
    for (const id of ['old', 'oauth']) {
      fixture.sqlite.prepare('INSERT INTO api_keys (id, user_id, name, key_hash, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, user.id, id, await hashApiKey(id === 'old' ? key : id), user.created_at);
    }
    const until = new Date(+now + 3600000).toISOString();
    fixture.sqlite.prepare(`INSERT INTO oauth_tokens (id, api_key_id, client_id, access_hash, access_expires_at, refresh_hash, refresh_expires_at, created_at)
      VALUES ('t', 'oauth', ?, ?, ?, ?, ?, ?)`).run(chatgptId, 'c'.repeat(64), until, await hashApiKey(oldRefresh), until, user.created_at);
    applyMigration(fixture.sqlite, migrationFiles[index]!);
    applyMigration(fixture.sqlite, '0042_api_key_machine.sql'); // 今のコードは鍵の一覧でこの列も読む
    applyMigration(fixture.sqlite, '0043_machine_guard.sql'); // 今のコードはパソコンを足すときにこの列も読む
    const defaults = { can_request: 1, expires_at: null };
    expect(await stores.apiKeys.listActive(user.id)).toMatchObject([defaults, defaults]);
    const pc = await (await rpc(key, 'tools/call', { name: 'register_machine', arguments: { name: 'PC' } })).json();
    expect(pc.result.isError).toBeUndefined();
    await checkRequest(key, true, false);
    const renewed = await (await refresh(chatgptId, oldRefresh)).json();
    await checkRequest(renewed.access_token, true);
  });

  it('OAuth では register_machine を一覧に出さず、直接呼んでもパソコンを足せない', async () => {
    const issued = await tokens((await registered()).client_id, true);
    const list = await (await rpc(issued.access_token, 'tools/list')).json();
    const names = list.result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toContain('list_machines');
    expect(names).not.toContain('register_machine');
    const called = await (await rpc(issued.access_token, 'tools/call', { name: 'register_machine', arguments: { name: 'PC' } })).json();
    expect(called.result.isError).toBe(true);
    expect(JSON.parse(called.result.content[0].text)).toEqual({
      error: 'ChatGPT などの接続（OAuth）からはパソコンを足せません。Yuirelay の画面の「パソコンを足す」から足してください。',
    });
    expect(await stores.machines.listActive('owner')).toEqual([]);
  });

  it('(d) 許可 → トークン → 道具が使え、鍵の一覧に出て、取り消すと使えない', async () => {
    const client = await registered();
    const issued = await tokens(client.client_id);
    expect(issued).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'xandurbolte' });
    expect(issued.access_token).toMatch(/^xbo_[A-Za-z0-9_-]{43}$/);
    expect(issued.refresh_token).toMatch(/^xbr_[A-Za-z0-9_-]{43}$/);
    const list = await (await rpc(issued.access_token, 'tools/list')).json();
    expect(list.result.tools.length).toBeGreaterThan(10);
    const created = await app.request(`${origin}/api/goals`, { method: 'POST', headers: { Cookie: ownerCookie, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ title: '親' }) }, env);
    const goal = (await created.json()).goal;
    const called = await (await rpc(issued.access_token, 'tools/call', { name: 'add_comment', arguments: { goal_id: goal.id, text: 'こんにちは' } })).json();
    expect(called.result.isError).toBeUndefined();
    expect(JSON.parse(called.result.content[0].text).comment.ai_name).toBe('ChatGPT（未確認）');
    const keys = await (await app.request(`${origin}/api/keys`, { headers: { Cookie: ownerCookie } }, env)).json();
    const key = keys.keys.find((item: { name: string }) => item.name === 'ChatGPT（未確認）');
    expect(key).toBeTruthy();
    const revoked = await app.request(`${origin}/api/keys/${key.id}`, { method: 'DELETE', headers: { Cookie: ownerCookie, Origin: origin } }, env);
    expect(revoked.status).toBe(204);
    expect((await rpc(issued.access_token, 'tools/list')).status).toBe(401);
    const refreshed = await token({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: issued.refresh_token });
    expect(refreshed.status).toBe(400);
    expect((await refreshed.json()).error).toBe('invalid_grant');
  });

  it('(e) フォームのメールとパスワードでのログイン', async () => {
    const client = await registered();
    const password = await hashPassword('correct-password-1');
    await stores.users.create({ id: 'login', email: 'login@example.com', password_hash: password.hash, password_salt: password.salt,
      password_iterations: password.iterations, created_at: now.toISOString() });
    const wrong = await postAuthorize(client.client_id, { decision: 'allow', email: 'login@example.com', password: 'wrong-password-1', can_request: '1' });
    expect(wrong.status).toBe(401);
    const retry = await wrong.text();
    expect(retry).toMatch(/name="can_request"[^>]*checked/);
    expect(retry).toContain('メールアドレスまたはパスワードが正しくありません。');
    const unknown = await postAuthorize(client.client_id, { decision: 'allow', email: 'nobody@example.com', password: 'correct-password-1' });
    expect(unknown.status).toBe(401);
    expect(await unknown.text()).not.toMatch(/name="can_request"[^>]*checked/);
    const right = await postAuthorize(client.client_id, { decision: 'allow', email: 'login@example.com', password: 'correct-password-1', can_request: '1' });
    expect(right.headers.get('Set-Cookie')).toContain('xb_session=');
    const loginCode = (await readReturnUrl(right)).searchParams.get('code');
    expect(loginCode).toBeTruthy();
    expect((await exchange(client.client_id, loginCode!)).status).toBe(200);
    expect(await stores.apiKeys.listActive('login')).toMatchObject([{ can_request: 1 }]);
    const noLogin = await postAuthorize(client.client_id, { decision: 'allow' });
    expect(noLogin.status).toBe(401);
    expect(await noLogin.text()).toContain('type="password"');
  });

  it('(f) やめると access_denied で戻る', async () => {
    const client = await registered();
    const response = await postAuthorize(client.client_id, { decision: 'deny' });
    const location = await readReturnUrl(response);
    expect(location.searchParams.get('error')).toBe('access_denied');
    expect(location.searchParams.get('state')).toBe('st1');
    expect(location.searchParams.get('iss')).toBe(origin);
    expect(location.searchParams.get('code')).toBeNull();
  });

  it('(g) コードの 2 回目・違う verifier・違う redirect_uri・11 分後は invalid_grant', async () => {
    const client = await registered();
    const code = await getCode(client.client_id);
    const wrongVerifier = await exchange(client.client_id, code, { code_verifier: 'Z'.repeat(43) });
    expect(wrongVerifier.status).toBe(400);
    expect((await wrongVerifier.json()).error).toBe('invalid_grant');
    const wrongRedirect = await exchange(client.client_id, code, { redirect_uri: 'https://client.example/other' });
    expect((await wrongRedirect.json()).error).toBe('invalid_grant');
    expect((await exchange(client.client_id, code)).status).toBe(200);
    const second = await exchange(client.client_id, code);
    expect(second.status).toBe(400);
    expect((await second.json()).error).toBe('invalid_grant');
    const late = await getCode(client.client_id);
    now = new Date(now.getTime() + 11 * 60 * 1000);
    expect((await (await exchange(client.client_id, late)).json()).error).toBe('invalid_grant');
  });

  it('G4 盗んだ人が先にコードを交換しても、本人の交換で発行済みの鍵が止まる', async () => {
    const { client_id } = await registered();
    const code = await getCode(client_id);
    const first = await exchange(client_id, code);
    expect(first.status).toBe(200);
    const stolen = await first.json();
    expect((await rpc(stolen.access_token, 'ping')).status).toBe(200);
    await expectInvalidGrant(await exchange(client_id, code));
    expect((await rpc(stolen.access_token, 'ping')).status).toBe(401);
    await expectInvalidGrant(await refresh(client_id, stolen.refresh_token));
    expect(await stores.apiKeys.listActive('owner')).toHaveLength(0);
    if (fixture) {
      const row = fixture.sqlite.prepare(`
        SELECT c.reused_at, t.revoked_at AS token_at, k.revoked_at AS key_at
        FROM oauth_codes c JOIN oauth_tokens t ON t.id = c.grant_token_id JOIN api_keys k ON k.id = t.api_key_id
        WHERE c.code_hash = ?
      `).get(await hashApiKey(code));
      expect(row?.reused_at).toBe(now.toISOString());
      expect(row?.token_at).toBe(now.toISOString());
      expect(row?.key_at).toBe(now.toISOString());
    }
  });

  it('G4 使用済みコードでも verifier・戻り先・アプリのどれかが違えば許可を止めない', async () => {
    const { client_id } = await registered();
    const other = await registered();
    const code = await getCode(client_id);
    const first = await exchange(client_id, code);
    expect(first.status).toBe(200);
    const issued = await first.json();
    await expectInvalidGrant(await exchange(client_id, code, { code_verifier: 'Z'.repeat(43) }));
    await expectInvalidGrant(await exchange(client_id, code, { redirect_uri: 'https://client.example/other' }));
    await expectInvalidGrant(await exchange(other.client_id, code));
    expect((await stores.oauth.findCode(await hashApiKey(code)))?.reused_at).toBeNull();
    expect((await rpc(issued.access_token, 'ping')).status).toBe(200);
    expect((await refresh(client_id, issued.refresh_token)).status).toBe(200);
  });

  it('G4 同じコードを同時に 2 回交換しても有効な鍵が残らない', async () => {
    const { client_id } = await registered();
    for (let i = 0; i < 10; i++) {
      const code = await getCode(client_id);
      const responses = await Promise.all([exchange(client_id, code), exchange(client_id, code)]);
      expect(responses.some((response) => response.status === 400)).toBe(true);
      for (const response of responses) {
        if (response.status === 200) {
          const issued = await response.json();
          expect((await rpc(issued.access_token, 'ping')).status).toBe(401);
          await expectInvalidGrant(await refresh(client_id, issued.refresh_token));
        } else {
          await expectInvalidGrant(response);
        }
      }
      expect((await stores.oauth.findCode(await hashApiKey(code)))?.reused_at).toBe(now.toISOString());
      expect(await stores.apiKeys.listActive('owner')).toHaveLength(0);
    }
  });

  it('G4 コードを使用済みにしてから鍵を作る直前に再使用されたら、両方の発行を断る', async () => {
    const { client_id } = await registered();
    const code = await getCode(client_id);
    // 1 回目の書き込み直前に 2 回目の交換を完了させ、実行順に左右されずに確かめる。
    const createGrant = stores.oauth.createGrant;
    stores.oauth.createGrant = async (...args) => {
      stores.oauth.createGrant = createGrant;
      await expectInvalidGrant(await exchange(client_id, code));
      return createGrant(...args);
    };
    await expectInvalidGrant(await exchange(client_id, code));
    expect(await stores.apiKeys.listActive('owner')).toHaveLength(0);
    if (fixture) {
      expect(fixture.sqlite.prepare('SELECT COUNT(*) AS n FROM api_keys').get()?.n).toBe(0);
      expect(fixture.sqlite.prepare('SELECT COUNT(*) AS n FROM oauth_tokens').get()?.n).toBe(0);
    }
  });

  it('G4 期限を過ぎた使用済みコードでも取り替え後の鍵を止め、別の許可は残す', async () => {
    const { client_id } = await registered();
    const code = await getCode(client_id);
    const first = await exchange(client_id, code);
    expect(first.status).toBe(200);
    const rotated = await refresh(client_id, (await first.json()).refresh_token);
    expect(rotated.status).toBe(200);
    const latest = await rotated.json();
    const other = await tokens(client_id);
    now = new Date(now.getTime() + 11 * 60_000);
    const reusedAt = now.toISOString();
    await expectInvalidGrant(await exchange(client_id, code));
    expect((await rpc(latest.access_token, 'ping')).status).toBe(401);
    await expectInvalidGrant(await refresh(client_id, latest.refresh_token));
    now = new Date(now.getTime() + 60_000);
    await expectInvalidGrant(await exchange(client_id, code));
    expect((await stores.oauth.findCode(await hashApiKey(code)))?.reused_at).toBe(reusedAt);
    expect((await rpc(other.access_token, 'ping')).status).toBe(200);
    expect(await stores.apiKeys.listActive('owner')).toHaveLength(1);
  });

  it('(h) 61 分後の access は 401、refresh で新しい組・古い refresh は使えない', async () => {
    const client = await registered();
    const issued = await tokens(client.client_id);
    now = new Date(now.getTime() + 61 * 60 * 1000);
    const expired = await rpc(issued.access_token, 'ping');
    expect(expired.status).toBe(401);
    expect(expired.headers.get('WWW-Authenticate')).toContain('error="invalid_token"');
    const refreshed = await token({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: issued.refresh_token });
    expect(refreshed.status).toBe(200);
    expect(refreshed.headers.get('Cache-Control')).toBe('no-store');
    const next = await refreshed.json();
    expect(next.access_token).not.toBe(issued.access_token);
    expect(next.refresh_token).not.toBe(issued.refresh_token);
    expect((await rpc(next.access_token, 'ping')).status).toBe(200);
    expect((await rpc(issued.access_token, 'ping')).status).toBe(401);
    const old = await token({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: issued.refresh_token });
    expect(old.status).toBe(400);
    expect((await old.json()).error).toBe('invalid_grant');
    expect((await rpc(next.access_token, 'ping')).status).toBe(401);
    await expectInvalidGrant(await refresh(client.client_id, next.refresh_token));
    expect(await stores.apiKeys.listActive('owner')).toHaveLength(0);
    expect((await (await token({ grant_type: 'password', client_id: client.client_id })).json()).error).toBe('unsupported_grant_type');
  });

  it('G1 盗んだ人が先に交換しても、本人の再使用でその許可だけが止まる', async () => {
    const { client_id } = await registered();
    const first = await tokens(client_id);
    const other = await tokens(client_id);
    const stolen = await refresh(client_id, first.refresh_token);
    expect(stolen.status).toBe(200);
    const second = await stolen.json();
    expect((await rpc(second.access_token, 'ping')).status).toBe(200);
    await expectInvalidGrant(await refresh(client_id, first.refresh_token));
    await expectInvalidGrant(await refresh(client_id, second.refresh_token));
    expect((await rpc(second.access_token, 'ping')).status).toBe(401);
    if (fixture) {
      const stopped = fixture.sqlite.prepare(`
        SELECT t.revoked_at AS token_at, k.revoked_at AS key_at
        FROM oauth_tokens t JOIN api_keys k ON k.id = t.api_key_id WHERE t.refresh_hash = ?
      `).get(await hashApiKey(second.refresh_token));
      expect(stopped?.token_at).toBe(now.toISOString());
      expect(stopped?.key_at).toBe(now.toISOString());
    }
    expect(await stores.apiKeys.listActive('owner')).toHaveLength(1);
    expect((await rpc(other.access_token, 'ping')).status).toBe(200);
    expect((await refresh(client_id, other.refresh_token)).status).toBe(200);
  });

  it('G1 同じ refresh を同時に出すと片方だけが成功し、その新しい鍵も止まる', async () => {
    const { client_id } = await registered();
    const first = await tokens(client_id);
    const submit = () => refresh(client_id, first.refresh_token);
    const responses = await Promise.all([submit(), submit()]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 400]);
    await expectInvalidGrant(responses.find((r) => r.status === 400)!);
    const next = await responses.find((r) => r.status === 200)!.json();
    expect((await rpc(next.access_token, 'ping')).status).toBe(401);
    await expectInvalidGrant(await refresh(client_id, next.refresh_token));
    expect(await stores.apiKeys.listActive('owner')).toHaveLength(0);
  });

  it('G1 未知の refresh や別のアプリからの送信では止めず、同じアプリでの再使用は二世代前でも検出する', async () => {
    const { client_id } = await registered();
    const other = await registered();
    const first = await tokens(client_id);
    await expectInvalidGrant(await refresh(client_id, 'xbr_' + 'z'.repeat(43)));
    await expectInvalidGrant(await refresh(other.client_id, first.refresh_token));
    expect((await rpc(first.access_token, 'ping')).status).toBe(200);
    const second = await refresh(client_id, first.refresh_token);
    expect(second.status).toBe(200);
    await expectInvalidGrant(await refresh(other.client_id, first.refresh_token));
    const third = await refresh(client_id, (await second.json()).refresh_token);
    expect(third.status).toBe(200);
    const latest = await third.json();
    await expectInvalidGrant(await refresh(client_id, first.refresh_token));
    expect((await rpc(latest.access_token, 'ping')).status).toBe(401);
    await expectInvalidGrant(await refresh(client_id, latest.refresh_token));
  });

  it('G1 使用済みの印は元の発行から 60 日を過ぎたら次の交換で消える', async () => {
    const { client_id } = await registered();
    const first = await tokens(client_id);
    const hash = await hashApiKey(first.refresh_token);
    const count = () => fixture?.sqlite.prepare('SELECT COUNT(*) AS n FROM oauth_used_refresh WHERE refresh_hash = ?').get(hash)?.n;
    const day = 24 * 3600_000;
    const start = now.getTime();
    now = new Date(start + day);
    const second = await refresh(client_id, first.refresh_token);
    expect(second.status).toBe(200);
    if (fixture) expect(count()).toBe(1);
    now = new Date(start + 60 * day + 1);
    const third = await refresh(client_id, (await second.json()).refresh_token);
    expect(third.status).toBe(200);
    if (fixture) expect(count()).toBe(0);
    expect(await stores.oauth.revokeReusedRefresh(hash, now.toISOString())).toBe(false);
    expect((await rpc((await third.json()).access_token, 'ping')).status).toBe(200);
  });

  it('(i) redirect_uri が違うと転送せず 400', async () => {
    const client = await registered();
    const response = await getAuthorize(client.client_id, { redirect_uri: 'https://evil.example/callback' });
    expect(response.status).toBe(400);
    expect(response.headers.get('Location')).toBeNull();
    expect(await response.text()).toContain('この AI アプリを確かめられませんでした');
    expect((await getAuthorize('xba_unknown')).status).toBe(400);
    const bad = await getAuthorize(client.client_id, { code_challenge: 'short' });
    expect(bad.status).toBe(302);
    expect(new URL(bad.headers.get('Location')!).searchParams.get('error')).toBe('invalid_request');
    const type = await getAuthorize(client.client_id, { response_type: 'token' });
    expect(new URL(type.headers.get('Location')!).searchParams.get('error')).toBe('unsupported_response_type');
  });

  it('(j) CIMD の client_id で最後までつながる。JSON の client_id が違えば 400', async () => {
    cimd = (url) => url === cimdId ? new Response(JSON.stringify({ client_id: cimdId, redirect_uris: [redirect], client_name: 'ChatGPT',
      token_endpoint_auth_methods_supported: ['none'] }), { status: 200 }) : new Response('', { status: 404 });
    const page = await getAuthorize(cimdId);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('ChatGPT が Yuirelay につなごうとしています');
    const issued = await tokens(cimdId);
    expect((await rpc(issued.access_token, 'ping')).status).toBe(200);
    cimd = () => new Response(JSON.stringify({ client_id: 'https://client.example/other.json', redirect_uris: [redirect] }), { status: 200 });
    expect((await getAuthorize(cimdId)).status).toBe(400);
    cimd = () => new Response('x'.repeat(20000), { status: 200 });
    expect((await getAuthorize(cimdId)).status).toBe(400);
    expect((await getAuthorize('https://client.example/')).status).toBe(400);
  });

  it('(j2) chatgpt.com の登録情報が 403 で読めなくても、写しで ChatGPT の戻り先だけ通す', async () => {
    cimd = () => new Response('<html>blocked</html>', { status: 403 });
    const page = await getAuthorize(chatgptId, { redirect_uri: chatgptRedirect });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('ChatGPT が Yuirelay につなごうとしています');
    expect(html).toContain('chatgpt.com に戻ります');
    // 写しにない戻り先は通さない。知らない client_id は写しが無いので 400。
    expect((await getAuthorize(chatgptId, { redirect_uri: redirect })).status).toBe(400);
    expect((await getAuthorize(cimdId)).status).toBe(400);
    const allowed = await postAuthorize(chatgptId, { decision: 'allow' }, { redirect_uri: chatgptRedirect }, { Cookie: ownerCookie });
    const location = await readReturnUrl(allowed);
    expect(location.origin + location.pathname).toBe(chatgptRedirect);
    const exchanged = await token({ grant_type: 'authorization_code', client_id: chatgptId, code: location.searchParams.get('code')!,
      redirect_uri: chatgptRedirect, code_verifier: verifier, resource: origin });
    expect(exchanged.status).toBe(200);
  });

  it('(k) Origin の違う POST /oauth/authorize は 403', async () => {
    const client = await registered();
    const response = await postAuthorize(client.client_id, { decision: 'allow' }, {}, { Origin: 'https://evil.example', Cookie: ownerCookie });
    expect(response.status).toBe(403);
    expect(response.headers.get('Location')).toBeNull();
  });

  it('(k2) 許可画面は same-origin、戻る画面は no-referrer', async () => {
    const page = await getAuthorize(chatgptId, { redirect_uri: chatgptRedirect });
    expect(page.status).toBe(200);
    // no-referrer だとブラウザはこの画面からの POST に Origin: null を付ける（2026-12-19 の 403 の原因）。
    expect(page.headers.get('Referrer-Policy')).toBe('same-origin');
    const denied = await postAuthorize(chatgptId, { decision: 'deny' }, { redirect_uri: chatgptRedirect },
      { Origin: origin, 'Sec-Fetch-Site': 'same-origin' });
    expect(denied.headers.get('Referrer-Policy')).toBe('no-referrer');
    const csp = denied.headers.get('Content-Security-Policy');
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("default-src 'none'");
    const location = await readReturnUrl(denied);
    expect(location.origin + location.pathname).toBe(chatgptRedirect);
    expect(location.searchParams.get('error')).toBe('access_denied');
  });

  it('POST の戻る画面は特殊文字を含む state を保ち、入力エラーも同じ画面で返す', async () => {
    const client = await registered();
    const state = `a&b"c'<d>;e`;
    const allowed = await postAuthorize(client.client_id, { decision: 'allow' }, { state }, { Cookie: ownerCookie });
    expect(await allowed.clone().text()).not.toContain('<d>');
    const location = await readReturnUrl(allowed);
    expect([...location.searchParams.keys()]).toEqual(['code', 'state', 'iss']);
    expect(location.searchParams.get('state')).toBe(state);
    expect(location.searchParams.get('code')).toHaveLength(43);

    const bad = await postAuthorize(client.client_id, { decision: 'allow' }, { code_challenge: 'short', state });
    const errorUrl = await readReturnUrl(bad);
    expect(errorUrl.searchParams.get('error')).toBe('invalid_request');
    expect(errorUrl.searchParams.get('state')).toBe(state);
  });

  it('(k3) ブラウザと同じ見出し（Origin と Sec-Fetch-Site）の送信は通る', async () => {
    const client = await registered();
    const browser = { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };
    const denied = await postAuthorize(client.client_id, { decision: 'deny' }, {}, browser);
    expect((await readReturnUrl(denied)).searchParams.get('error')).toBe('access_denied');
    const allowed = await postAuthorize(client.client_id, { decision: 'allow' }, {}, { ...browser, Cookie: ownerCookie });
    expect((await readReturnUrl(allowed)).searchParams.get('code')).toBeTruthy();
  });

  it('(k4) Origin: null は Sec-Fetch-Site: same-origin のときだけ通し、それ以外は 403', async () => {
    const client = await registered();
    // 直す前の許可画面（no-referrer）を開いたままの人の送信。ブラウザは Origin: null と Sec-Fetch-Site: same-origin を付ける。
    const sameOrigin = await postAuthorize(client.client_id, { decision: 'allow' }, {}, { Origin: 'null', 'Sec-Fetch-Site': 'same-origin', Cookie: ownerCookie });
    expect((await readReturnUrl(sameOrigin)).searchParams.get('code')).toBeTruthy();
    // null だけ・よそのサイトの印つきの null は通さない（サンドボックスの iframe などからの送信も null になる）。
    const refused: Record<string, string>[] = [
      { Origin: 'null' },
      { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' },
      { Origin: 'null', 'Sec-Fetch-Site': 'same-site' },
      { Origin: 'null', 'Sec-Fetch-Site': 'none' },
    ];
    for (const headers of refused) {
      for (const decision of ['allow', 'deny']) {
        const response = await postAuthorize(client.client_id, { decision }, {}, { ...headers, Cookie: ownerCookie });
        expect(response.status, `${JSON.stringify(headers)} ${decision}`).toBe(403);
        expect(response.headers.get('Location')).toBeNull();
      }
    }
  });

  it('(k5) 別のサイトからの送信は 403 のまま（Sec-Fetch-Site が same-origin でなければ Origin が無くても止める）', async () => {
    const client = await registered();
    // postAuthorize は Origin を付けるので、Origin の有る無しを選べる送り方をここで作る。
    const send = async (headers: Record<string, string>, decision: string) => {
      const form = await authorizeQuery(client.client_id);
      form.set('decision', decision);
      return app.request(`${origin}/oauth/authorize`, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: ownerCookie, ...headers }, body: form.toString(),
      }, env);
    };
    const cases: Record<string, string>[] = [
      { Origin: 'https://evil.example' },
      { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' },
      // ブラウザは Sec-Fetch-Site を偽れないが、Origin が違えば印が same-origin でも止める。
      { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'same-origin' },
      // pages.dev の別のサイト（古い本番と新しい本番も、お互いに別のサイト）。
      { Origin: 'https://xandurbolte-evil.pages.dev', 'Sec-Fetch-Site': 'cross-site' },
      { Origin: origin, 'Sec-Fetch-Site': 'cross-site' },
      { 'Sec-Fetch-Site': 'cross-site' },
      { 'Sec-Fetch-Site': 'same-site' },
    ];
    for (const headers of cases) {
      for (const decision of ['allow', 'deny']) {
        const response = await send(headers, decision);
        expect(response.status, `${JSON.stringify(headers)} ${decision}`).toBe(403);
        expect(response.headers.get('Location')).toBeNull();
        expect(await response.text()).toContain('この送信元からの操作は許可されていません');
      }
    }
    // Origin も Sec-Fetch-Site も無い送信（ブラウザ以外）は今までどおり通す。
    const plain = await send({}, 'deny');
    expect((await readReturnUrl(plain)).searchParams.get('error')).toBe('access_denied');
  });

  it('(l) client_secret_basic のクライアントは secret が要る', async () => {
    const client = await registered({ redirect_uris: [redirect], client_name: '秘密のアプリ' });
    expect(client.client_secret).toMatch(/^xbs_[A-Za-z0-9_-]{43}$/);
    const code = await getCode(client.client_id);
    const without = await exchange(client.client_id, code);
    expect(without.status).toBe(401);
    expect((await without.json()).error).toBe('invalid_client');
    const wrong = await exchange(client.client_id, code, {}, { Authorization: `Basic ${btoa(`${client.client_id}:xbs_${'a'.repeat(43)}`)}` });
    expect(wrong.status).toBe(401);
    const right = await exchange(client.client_id, code, {}, { Authorization: `Basic ${btoa(`${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret!)}`)}` });
    expect(right.status).toBe(200);
    const assertion = await token({ grant_type: 'refresh_token', client_id: client.client_id, client_assertion: 'x' });
    expect(assertion.status).toBe(401);
  });

  it('OAuth から署名待ちの要点を読める', async () => {
    const issued = await tokens((await registered()).client_id);
    const post = async (path: string, data: unknown) => (await app.request(origin + '/api/' + path, {
      method: 'POST', headers: { Cookie: ownerCookie, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(data),
    }, env)).json();
    const { machine } = await post('machines', { name: 'PC' });
    const { goal } = await post('goals', { title: '確認' });
    await stores.signing.setRequired('owner', true);
    const { request } = await post('goals/' + goal.id + '/claude-requests', { machine_id: machine.id, model: 'sonnet', text: '確認する' });
    const { result } = await (await rpc(issued.access_token, 'tools/call', {
      name: 'get_signing_gist', arguments: { request_id: request.id },
    })).json();
    expect(JSON.parse(result.content[0].text)).toMatchObject({ gist: '確認する', via: 'app' });
  });

  it('(m) すべての道具に注記があり、読むだけの道具は 15 個', async () => {
    const client = await registered();
    const issued = await tokens(client.client_id);
    const { tools } = (await (await rpc(issued.access_token, 'tools/list')).json()).result as { tools: { name: string; title: string; annotations: Record<string, unknown> }[] };
    for (const item of tools) {
      expect(item.title).toBeTruthy();
      expect(item.annotations).toMatchObject({ title: item.title });
      for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) expect(typeof item.annotations[hint]).toBe('boolean');
    }
    expect(tools.filter((item) => item.annotations.readOnlyHint === true).map((item) => item.name).sort()).toEqual([...readOnlyTools].sort());
  });

  it('(n) MCP-Protocol-Version が変なら 400', async () => {
    const client = await registered();
    const issued = await tokens(client.client_id);
    expect((await rpc(issued.access_token, 'ping', undefined, { 'MCP-Protocol-Version': 'bogus' })).status).toBe(400);
    expect((await rpc(issued.access_token, 'ping', undefined, { 'MCP-Protocol-Version': '2025-06-18' })).status).toBe(200);
    // 話し合い（initialize）は、知らない新しい版の名前が付いて来ても断らず、受ける版を返す。
    const hello = await rpc(issued.access_token, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'chatgpt', version: '1' } },
      { 'MCP-Protocol-Version': '2025-11-25' });
    expect(hello.status).toBe(200);
    expect((await hello.json()).result.protocolVersion).toBe('2025-06-18');
  });

  it('(o) Origin が https://chatgpt.com の /mcp は通る', async () => {
    const client = await registered();
    const issued = await tokens(client.client_id);
    expect((await rpc(issued.access_token, 'ping', undefined, { Origin: 'https://chatgpt.com' })).status).toBe(200);
    expect((await rpc(issued.access_token, 'ping', undefined, { Origin: 'https://chat.openai.com' })).status).toBe(200);
    expect((await rpc(issued.access_token, 'ping', undefined, { Origin: 'https://evil.example' })).status).toBe(403);
  });

  it('(p) resource が違う origin なら authorize は invalid_target、token は invalid_grant', async () => {
    const client = await registered();
    const response = await getAuthorize(client.client_id, { resource: 'https://other.example' });
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get('Location')!).searchParams.get('error')).toBe('invalid_target');
    const code = await getCode(client.client_id);
    const bad = await exchange(client.client_id, code, { resource: 'https://other.example' });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toBe('invalid_grant');
    expect((await exchange(client.client_id, code, { resource: `${origin}/mcp` })).status).toBe(200);
  });

  it('登録の入力の確かめ', async () => {
    for (const body of [{ redirect_uris: [] }, { redirect_uris: ['http://example.com/cb'] }, { redirect_uris: ['https://a.example/cb#x'] },
      { redirect_uris: ['https://u:p@a.example/cb'] }, { redirect_uris: ['not a url'] }, { redirect_uris: Array(11).fill(redirect) }, {}]) {
      const response = await register(body);
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe('invalid_redirect_uri');
    }
    const method = await register({ redirect_uris: [redirect], token_endpoint_auth_method: 'private_key_jwt' });
    expect(method.status).toBe(400);
    expect((await method.json()).error).toBe('invalid_client_metadata');
    const local = await registered({ redirect_uris: ['http://localhost:8080/cb'], token_endpoint_auth_method: 'none' });
    expect(local.client_name).toBe('AI アプリ');
  });
});
