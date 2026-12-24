import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/app';
import { describeClient, describeCredential, describeGrant, originHost, safeUserAgent } from '../src/server/auth-diagnostics';
import { hashApiKey } from '../src/server/keys';
import { createSession } from '../src/server/session';
import { createMemoryStores } from '../src/server/stores/memory';

const origin = 'https://xandurbolte.example';
const client = 'https://cursor.com/oauth/mcp-client.json';
const redirect = 'https://www.cursor.com/agents/mcp/oauth/callback';
const env = { OAUTH_CIMD_ALLOWED: client };
const verifier = 'v'.repeat(43);
const key = 'xbk_' + 'k'.repeat(43);
const access = 'xbo_' + 'a'.repeat(43);
const refresh = 'xbr_' + 'r'.repeat(43);
const wrong = 'w'.repeat(43);
const spy = () => vi.spyOn(console, 'warn').mockImplementation(() => {});
let warn: ReturnType<typeof spy>;
let secrets: string[];
let now: Date;
let stores: ReturnType<typeof createMemoryStores>;
let app: ReturnType<typeof createApp>;

beforeEach(async () => {
  warn = spy();
  secrets = [verifier, wrong, key, access, refresh, redirect, 'private-query', 'private-cookie', 'private-basic'];
  now = new Date('2026-12-21T00:00:00Z');
  stores = createMemoryStores();
  app = createApp({ stores, now: () => now, fetch: (async () => Response.json({
    client_id: client, redirect_uris: [redirect], client_name: 'Cursor',
  })) as typeof fetch });
  await stores.users.create({ id: 'owner', email: 'owner@example.com', password_hash: '', password_salt: '',
    password_iterations: 100000, created_at: now.toISOString() });
});

afterEach(() => {
  const logs = JSON.stringify(warn.mock.calls);
  warn.mockRestore();
  for (const secret of secrets) expect(logs.includes(secret)).toBe(false);
});

it('classifies header shapes without retaining values', () => {
  expect(describeCredential('bEaReR XBO_short')).toBe('xbo');
  expect(describeCredential('Bearer a Bearer b')).toBe('multiple');
  expect(describeCredential('Bearer abc')).toBe('bearer_other');
  expect(describeCredential('Digest abc')).toBe('other');
  expect(originHost('null')).toBe('null');
  expect(originHost('bad')).toBe('invalid');
  expect(originHost('https://example.com:8080/path?private-query')).toBe('example.com');
  expect(describeClient('https://')).toBe('invalid');
  expect(describeClient('id')).toBe('registered');
  expect(describeGrant(null)).toBe('none');
  expect(safeUserAgent('日本語\t' + 'a'.repeat(90))).toBe('????' + 'a'.repeat(76));
  expect(safeUserAgent('bot ' + key)).toBe('[redacted]');
});

const rpc = (authorization?: string, method = 'ping', headers: Record<string, string> = {}) =>
  app.request(origin + '/mcp?private-query', { method: 'POST', headers: {
    'Content-Type': 'application/json', Cookie: 'test=private-cookie',
    ...(authorization ? { Authorization: authorization } : {}), ...headers,
  }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method }) }, env);

function rejected(response: Response, status: number, reason: string, credential: string, host = 'none', ua = 'none') {
  expect(response.status).toBe(status);
  expect(warn.mock.calls).toEqual([[{ mcp_auth: 'rejected', status, reason, credential, origin_host: host, ua }]]);
}

it('reports method before authentication', async () => {
  rejected(await app.request(origin + '/mcp', {}, env), 405, 'method_not_allowed', 'none');
});

it('reports origin and sanitizes User-Agent', async () => {
  rejected(await rpc('Bearer ' + access, 'ping', {
    Origin: 'https://evil.example', 'User-Agent': 'bot\t' + 'a'.repeat(90),
  }), 403, 'origin_not_allowed', 'xbo', 'evil.example', 'bot?' + 'a'.repeat(76));
});

it.each([
  [undefined, 'no_authorization', 'none'],
  ['Bearer ' + key, 'unknown_key', 'xbk'],
  ['Bearer ' + access, 'oauth_token_not_valid', 'xbo'],
  ['Bearer ' + refresh, 'malformed_authorization', 'xbr'],
  ['Bearer ' + access + ', Bearer ' + key, 'malformed_authorization', 'multiple'],
  ['Basic private-basic', 'malformed_authorization', 'basic'],
] as const)('reports 401 case %#', async (header, reason, credential) => {
  rejected(await rpc(header), 401, reason, credential);
});

it('accepts a key silently until revocation', async () => {
  await stores.apiKeys.create({ id: 'id', user_id: 'owner', key_hash: await hashApiKey(key), name: 'key',
    created_at: now.toISOString(), revoked_at: null, last_used_at: null, can_request: 1 as const, expires_at: null });
  expect((await rpc('Bearer ' + key)).status).toBe(200);
  expect(warn).not.toHaveBeenCalled();
  expect(await stores.apiKeys.revoke('owner', 'id', now.toISOString())).toBe(true);
  rejected(await rpc('Bearer ' + key), 401, 'unknown_key', 'xbk');
});

async function authorize() {
  const cookie = 'xb_session=' + await createSession(stores.sessions, 'owner', now);
  secrets.push(cookie);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const response = await app.request(origin + '/oauth/authorize', {
    method: 'POST', headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: client, redirect_uri: redirect, decision: 'allow', response_type: 'code',
      code_challenge: challenge, code_challenge_method: 'S256', resource: origin, state: 'st1' }).toString(),
  }, env);
  const href = (await response.text()).match(/<meta http-equiv="refresh" content="0;url=([^"]+)">/)?.[1];
  const code = href && new URL(href.replaceAll('&amp;', '&')).searchParams.get('code');
  if (!code) throw new Error('Missing authorization code');
  secrets.push(code);
  return code;
}

const token = (fields: Record<string, string>) => app.request(origin + '/oauth/token', {
  method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ client_id: client, grant_type: 'authorization_code', ...fields }).toString(),
}, env);

const exchange = (code: string, value = verifier) => token({ code, redirect_uri: redirect, code_verifier: value, resource: origin });

async function issue(code: string) {
  const response = await exchange(code);
  expect(response.status).toBe(200);
  const data = await response.json() as { access_token: string; refresh_token: string; expires_in: number };
  secrets.push(data.access_token, data.refresh_token);
  expect(warn).not.toHaveBeenCalled();
  return data;
}

async function failed(response: Response, error: string, reason: string, host = 'cursor.com', grant = 'authorization_code') {
  expect(response.status).toBe(error === 'invalid_client' ? 401 : 400);
  expect(await response.json()).toMatchObject({ error });
  expect(warn.mock.calls).toEqual([[{ oauth_token: 'rejected', error, reason, client: host, grant_type: grant }]]);
}

it('logs only the disallowed client host', async () => {
  await failed(await token({ client_id: 'https://evil.example/id?private-query' }), 'invalid_client', 'cimd_not_allowed', 'evil.example');
});

it('reports PKCE mismatch', async () => {
  await failed(await exchange(await authorize(), wrong), 'invalid_grant', 'pkce_mismatch');
});

it('reports code reuse after silent exchange', async () => {
  const code = await authorize();
  await issue(code);
  await failed(await exchange(code), 'invalid_grant', 'code_reused');
});

it('reports unsupported grants', async () => {
  await failed(await token({ grant_type: 'private-query' }), 'unsupported_grant_type', 'grant_type_unsupported', 'cursor.com', 'other');
});

it('reports unknown refresh tokens', async () => {
  await failed(await token({ grant_type: 'refresh_token', refresh_token: refresh }),
    'invalid_grant', 'refresh_not_found_or_reused', 'cursor.com', 'refresh_token');
});

it('accepts OAuth silently until expiry', async () => {
  const data = await issue(await authorize());
  const header = 'Bearer ' + data.access_token;
  for (const method of ['ping', 'tools/list']) expect((await rpc(header, method)).status).toBe(200);
  expect(warn).not.toHaveBeenCalled();
  now = new Date(now.getTime() + (data.expires_in + 1) * 1000);
  rejected(await rpc(header), 401, 'oauth_token_not_valid', 'xbo');
});
