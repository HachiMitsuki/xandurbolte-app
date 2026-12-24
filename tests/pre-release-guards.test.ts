import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type Bindings } from '../src/server/app';
import { audioBytes, normalBytes, publicBytes } from '../src/server/body-limit';
import { createSession } from '../src/server/session';
import { createMemoryStores } from '../src/server/stores/memory';
import { sqliteStores } from './today-sqlite';
import { encodeWav, toBase64 } from '../src/client/audio-chunks';

const origin = 'https://example.com';
const json = 'application/json';
async function setup(sqlite = false) {
  const fixture = sqlite ? sqliteStores() : undefined;
  const stores = fixture?.stores ?? createMemoryStores();
  const now = new Date();
  await stores.users.create({ id: 'u', email: 'user@example.com', password_hash: '', password_salt: '',
    password_iterations: 100000, created_at: now.toISOString() });
  const cookie = 'xb_session=' + await createSession(stores.sessions, 'u', now);
  const app = createApp({ stores, now: () => now });
  const env: Partial<Bindings> = { SIGNUP_MODE: 'open', OAUTH_REGISTRATION: 'open' };
  const send = (path: string, body: string, headers: Record<string, string> = {}, method = 'POST') =>
    app.request(origin + path, { method, body, headers: { Cookie: cookie, 'Content-Type': json, ...headers } }, env);
  const post = (path: string, body: unknown) => send('/api/' + path, JSON.stringify(body));
  return { fixture, stores, send, post, env, now };
}

describe.each(['memory', 'D1 SQL'])('無料の人の上限 %s', (kind) => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => { ctx = await setup(kind === 'D1 SQL'); });
  afterEach(() => ctx.fixture?.close());

  it('同時に作っても鍵30本・パソコン10台まで。取り消すと空きが戻る', async () => {
    const { post, stores, send } = ctx;
    const { code } = await (await post('machine-connect-codes', {})).json();
    for (const [path, limit] of [['keys', 30], ['machines', 10]] as const) {
      const responses = await Promise.all(Array.from({ length: limit + 3 }, (_, i) => post(path, { name: 'item' + i })));
      expect(responses.filter((r) => r.status === 201)).toHaveLength(limit);
      expect(responses.filter((r) => r.status === 403)).toHaveLength(3);
    }
    const issue = vi.spyOn(stores.machineConnectCodes, 'issue');
    const denied = await post('machine-connect-codes', {});
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: '無料でつなげるパソコンは 10 台までです。使っていないパソコンを外すと、またつなげます。' });
    expect(issue).not.toHaveBeenCalled();
    const connect = () => post('machine-connect', { code, name: 'new', ai_key: true });
    expect((await connect()).status).toBe(403);
    const pc = (await stores.machines.listActive('u'))[0]!;
    expect((await send('/api/machines/' + pc.id, '', {}, 'DELETE')).status).toBe(204);
    const result = await connect();
    expect(result.status).toBe(201);
    expect(await result.json()).not.toHaveProperty('ai_key');
    const key = (await stores.apiKeys.listActive('u'))[0]!;
    expect((await send('/api/keys/' + key.id, '', {}, 'DELETE')).status).toBe(204);
    expect((await post('keys', { name: 'again' })).status).toBe(201);
  });

  it.each([
    { ALLOWED_EMAILS: ' USER@example.com ' }, { SIGNUP_MODE: 'closed' },
    { FREE_KEY_LIMIT: '0', FREE_MACHINE_LIMIT: '0', FREE_REQUEST_HOURLY_LIMIT: '0' },
  ])('許可・非公開・0 は制限しない %j', async (overrides) => {
    Object.assign(ctx.env, { FREE_KEY_LIMIT: '1', FREE_MACHINE_LIMIT: '1', FREE_REQUEST_HOURLY_LIMIT: '1' }, overrides);
    for (const path of ['keys', 'machines']) {
      for (const name of ['one', 'two']) expect((await ctx.post(path, { name })).status).toBe(201);
    }
    expect((await ctx.post('machine-connect-codes', {})).status).toBe(201);
    const { goal } = await (await ctx.post('goals', { title: '調査' })).json();
    for (let i = 0; i < 2; i++) expect((await ctx.post(`goals/${goal.id}/claude-requests`, { machine_id: 'any', model: 'opus', text: '' })).status).toBe(201);
  });

  it('画面と MCP の合計で直近 1 時間に 30 件まで。接続テストは枠外', async () => {
    const { post, send, now, stores } = ctx;
    const { goal } = await (await post('goals', { title: '個人' })).json();
    const { team } = await (await post('teams', { name: '家族', display_name: '本人' })).json();
    const base = `teams/${team.id}/goals`;
    const group = (await (await post(base, { title: '共有' })).json()).goal;
    const { machine } = await (await post('machines', { name: 'PC' })).json();
    const { secret } = await (await post('keys', { name: 'AI' })).json();
    const create = (path = `goals/${goal.id}`) => post(path + '/claude-requests', { machine_id: machine.id, model: 'opus', text: '調査' });
    const mcp = async () => (await (await send('/mcp', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'create_claude_request', arguments: { goal_id: goal.id, machine: 'PC', model: 'opus', text: '調査' } } }),
      { Authorization: 'Bearer ' + secret })).json()).result;
    expect((await mcp()).isError).toBeUndefined();
    expect((await create(base + '/' + group.id)).status).toBe(201);
    for (let i = 2; i < 29; i++) expect((await create()).status).toBe(201);
    const pair = await Promise.all([create(), create()]);
    expect(pair.map((r) => r.status).sort()).toEqual([201, 429]);
    const error = '1 時間に出せる依頼は 30 件までです。少し待ってからもう一度お試しください。';
    const denied = await create(base + '/' + group.id);
    expect(denied.status).toBe(429);
    expect(await denied.json()).toEqual({ error });
    const blocked = await mcp();
    expect(blocked.isError).toBe(true);
    expect(JSON.parse(blocked.content[0].text)).toEqual({ error });

    const { code } = await (await post('machine-connect-codes', { goal_id: goal.id })).json();
    const pc = await (await post('machine-connect', { code, name: '追加' })).json();
    const claim = await send('/api/machine/claim', '{}', { Authorization: 'Bearer ' + pc.secret });
    expect(claim.status).toBe(200);
    expect((await stores.claudeRequests.findVisible('u', (await claim.json()).id))?.requested_via).toBe('auto');
    expect(await stores.claudeRequests.countCreatedSince('u', new Date(now.getTime() - 3600000).toISOString())).toBe(30);
    now.setTime(now.getTime() + 3600000);
    expect((await create()).status).toBe(201);
  });

  it('OAuth の許可後、引き換え前に最後の枠が埋まったら鍵もトークンも追加しない', async () => {
    const { stores, post } = ctx;
    const now = new Date().toISOString();
    await post('keys', { name: 'first' });
    const key = { id: 'oauth-key', user_id: 'u', name: 'OAuth', key_hash: 'a'.repeat(64), created_at: now, last_used_at: null, can_request: 1 as const, expires_at: null, revoked_at: null };
    const expires = new Date(Date.now() + 60000).toISOString();
    const token = { id: 'grant', client_id: 'client', api_key_id: key.id, created_at: now, revoked_at: null,
      access_hash: 'b'.repeat(64), refresh_hash: 'c'.repeat(64), access_expires_at: expires, refresh_expires_at: expires };
    expect(await stores.oauth.createGrant(key, token, 'd'.repeat(64), 1)).toBe(false);
    expect(await stores.oauth.findByAccessHash(token.access_hash, now)).toBeNull();
    expect(await stores.apiKeys.listActive('u')).toHaveLength(1);
  });

  it('MCP の登録も台数を数え、OAuth でも上限に達した鍵を増やさない', async () => {
    const { env, post, send, stores } = ctx;
    env.FREE_KEY_LIMIT = env.FREE_MACHINE_LIMIT = '1';
    const { secret } = await (await post('keys', { name: 'first' })).json();
    const register = (name: string) => send('/mcp', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'register_machine', arguments: { name } } }), { Authorization: 'Bearer ' + secret });
    expect((await (await register('pc1')).json()).result.isError).toBeUndefined();
    const denied = (await (await register('pc2')).json()).result;
    expect(denied.isError).toBe(true);
    expect(denied.content[0].text).toContain('1 台');
    const redirect_uri = 'https://client.example/callback';
    const { client_id } = await (await send('/oauth/register', JSON.stringify({
      redirect_uris: [redirect_uri], client_name: 'test', token_endpoint_auth_method: 'none',
    }))).json();
    const form = new URLSearchParams({ client_id, redirect_uri, response_type: 'code', state: 's',
      code_challenge: 'a'.repeat(43), code_challenge_method: 'S256', decision: 'allow', resource: origin });
    const response = await send('/oauth/authorize', form.toString(), { 'Content-Type': 'application/x-www-form-urlencoded' });
    expect(response.status).toBe(403);
    expect(await response.text()).toContain('1 本');
    expect(await stores.apiKeys.listActive('u')).toHaveLength(1);
  });
});

it.each([
  ['/api/auth/login', publicBytes, json], ['/api/machine-connect', publicBytes, json],
  ['/api/invitations/peek', publicBytes, json], ['/oauth/register', publicBytes, json], ['/oauth/token', publicBytes, 'application/x-www-form-urlencoded'],
  ['/oauth/authorize', publicBytes, 'application/x-www-form-urlencoded'], ['/mcp', normalBytes, json],
  ['/api/goals', normalBytes, json], ['/api/teams/t/minutes/m/transcribe', audioBytes, json],
] as const)('%s は申告なし・過少申告・過大申告を検査する', async (path, limit, type) => {
  const { send } = await setup();
  for (const length of [undefined, '1', String(limit + 1)]) {
    const headers: Record<string, string> = { 'Content-Type': type };
    if (length) headers['Content-Length'] = length;
    expect((await send(path, length && length !== '1' ? '{}' : 'x'.repeat(limit + 1), headers)).status).toBe(413);
  }
});

it('過少申告のストリームは上限を越えた塊で打ち切る', async () => {
  let reads = 0, cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (++reads > 3) return controller.close();
      controller.enqueue(new Uint8Array(publicBytes / 2 + 1));
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const init = { method: 'POST', duplex: 'half', headers: { 'Content-Type': json, 'Content-Length': '1' }, body };
  const app = createApp({ stores: createMemoryStores() });
  const response = await app.request(new Request(origin + '/api/machine-connect', init));
  expect(response.status).toBe(413);
  expect(reads).toBe(2);
  expect(cancelled).toBe(true);
});

it('大きすぎても送信元・形式の確認が先', async () => {
  const { send } = await setup();
  const body = 'x'.repeat(normalBytes + 1);
  for (const path of ['/api/goals', '/mcp', '/oauth/authorize']) {
    expect((await send(path, body, { Origin: 'https://other.example', 'Content-Type': 'text/plain' })).status).toBe(403);
  }
  expect((await send('/api/goals', body, { 'Content-Type': 'text/plain' })).status).toBe(415);
  expect((await send('/oauth/token', body)).status).toBe(400);
  expect((await send('/api/keys/x', body, { 'Content-Type': 'text/plain' }, 'DELETE')).status).toBe(415);
});

it('本文上限ちょうどで日本語10万字と120秒の音声を読める', async () => {
  const { post, send, env } = await setup();
  env.SIGNUP_MODE = 'closed';
  env.AI = { run: async () => ({ text: '会議' }) };
  const { goal } = await (await post('goals', { title: '目標' })).json();
  const body = 'あ'.repeat(100000);
  const data = JSON.stringify({ body });
  const patch = await send('/api/goals/' + goal.id, data + ' '.repeat(normalBytes - new TextEncoder().encode(data).length), {}, 'PATCH');
  expect((await patch.json()).goal.body).toBe(body);
  const { team } = await (await post('teams', { name: '会議', display_name: '管理' })).json();
  const path = 'teams/' + team.id + '/minutes';
  const { minutes } = await (await post(path, { title: '定例', held_on: '2026-11-27', body })).json();
  const audio = toBase64(encodeWav(new Float32Array(16000 * 120)));
  const result = await send('/api/' + path + '/' + minutes.id + '/transcribe', JSON.stringify({ audio }).padEnd(audioBytes));
  expect(result.status).toBe(200);
});
