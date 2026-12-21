import { afterEach, describe, it, vi } from 'vitest';
import assert from 'node:assert/strict';
import { createApp, type Bindings } from '../src/server/app';
import { createSession } from '../src/server/session';
import { createMemoryStores } from '../src/server/stores/memory';
import { sqliteStores } from './today-sqlite';
import type { CreatedMachine } from '../src/shared/claude-requests';
import type { PushData } from '../src/shared/push';

const base64 = (bytes: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const fromBase64Url = (text: string) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - text.length % 4) % 4)), (c) => c.charCodeAt(0));
const keys = crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256', modulusLength: 2048,
  publicExponent: new Uint8Array([1, 0, 1]) }, true, ['sign', 'verify']);
const origin = 'https://app.example.com';
const start = Date.parse('2026-12-18T01:02:03.000Z');
async function fixture(sql: boolean, useGlobalFetch = false) {
  const db = sql ? sqliteStores() : undefined;
  const stores = db?.stores ?? createMemoryStores();
  const tasks: Promise<unknown>[] = [];
  const device = { platform: 'android', token: crypto.randomUUID() };
  const access = crypto.randomUUID();
  const key = await keys;
  const bytes = await crypto.subtle.exportKey('pkcs8', key.privateKey);
  const env: Partial<Bindings> = { PUSH_TICK_SECRET: crypto.randomUUID(),
    FCM_SERVICE_ACCOUNT_JSON: JSON.stringify({ project_id: 'demo', client_email: 'push@example.com',
      private_key: '-----BEGIN PRIVATE KEY-----\n' + base64(bytes) + '\n-----END PRIVATE KEY-----\n' }) };
  const requests: { url: string; body: string; authorized: boolean }[] = [];
  let now = new Date(start);
  const fakeFetch: typeof fetch = async (url, init) => {
    const authorized = new Headers(init?.headers).get('Authorization') === 'Bearer ' + access;
    requests.push({ url: String(url), body: String(init?.body), authorized });
    return String(url).includes('oauth2') ? Response.json({ access_token: access, expires_in: 3600 }) : Response.json({});
  };
  if (useGlobalFetch) {
    vi.stubGlobal('fetch', function (this: unknown, ...args: Parameters<typeof fetch>) {
      if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation');
      return fakeFetch(...args);
    });
  }
  const app = createApp({ stores, now: () => now, background: (p) => tasks.push(p),
    ...(useGlobalFetch ? {} : { fetch: fakeFetch }) });
  for (const id of ['owner', 'other']) await stores.users.create({ id, email: id + '@example.com', password_hash: '',
    password_salt: '', password_iterations: 100000, created_at: now.toISOString() });
  const owner = 'xb_session=' + await createSession(stores.sessions, 'owner', now);
  const other = 'xb_session=' + await createSession(stores.sessions, 'other', now);
  async function api(path: string, body?: unknown, cookie = owner, bearer?: string) {
    const response = await app.request(origin + '/api/' + path, {
      method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json',
        ...(bearer ? { Authorization: 'Bearer ' + bearer } : { Cookie: cookie }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }, env);
    await Promise.all(tasks.splice(0));
    return response;
  }
  const pc: CreatedMachine = await (await api('machines', { name: 'PC' })).json();
  const goal = (await (await api('goals', { title: '仕事😀', parent_id: null })).json()).goal;
  const machine = (path: string, data: unknown) => api('machine/' + path, data, '', pc.secret);
  async function run(status: 'done' | 'waiting' | 'running' = 'done'): Promise<string> {
    const request = await api('goals/' + goal.id + '/claude-requests', { machine_id: pc.machine.id, text: '作業', model: 'opus' });
    assert.equal(request.status, 201);
    const { id } = (await request.json()).request;
    assert.equal((await machine('claim', { running: 0, capacity: 1 })).status, 200);
    if (status !== 'running') assert.equal((await machine('requests/' + id + '/finish',
      { status, result: '答え😀', claude_session_id: '33333333-3333-4333-8333-333333333333', error: null })).status, 204);
    return id;
  }
  return { db, stores, api, other, device, env, run, requests, goal, at: (minutes: number) => { now = new Date(start + minutes * 60000); } };
}

for (const kind of ['memory', 'D1 SQL']) describe('通知 API ' + kind, () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  async function check(work: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>, useGlobalFetch = false) {
    const f = await fixture(kind === 'D1 SQL', useGlobalFetch);
    try { await work(f); } finally { f.db?.close(); }
  }
  it('登録・停止・再登録・持ち主の交代。宛先を返さない', () => check(async ({ api, other, device }) => {
    assert.equal((await api('push/status', undefined, '')).status, 401);
    for (const token of ['', 'a b', 'x'.repeat(4097)]) assert.equal((await api('push/devices', { ...device, token })).status, 400);
    const created = await api('push/devices', device);
    assert.equal(created.status, 201);
    assert.ok(!('token' in await created.json()));
    assert.equal((await api('push/devices/remove', { token: device.token })).status, 204);
    const status = async (cookie?: string) => (await api('push/status', undefined, cookie)).json();
    assert.equal((await status()).devices[0].disabled_reason, 'removed');
    assert.equal((await api('push/devices', device)).status, 201);
    const active = (await status()).devices[0];
    assert.equal(active.disabled_at, null);
    assert.equal((await api('push/devices', device)).status, 201);
    const conflict = await api('push/devices', device, other);
    assert.equal(conflict.status, 409);
    assert.deepEqual(await conflict.json(), {
      error: 'この端末の通知は、別のアカウントで受け取っています。そのアカウントでログアウトしてから、もう一度ためしてください。',
    });
    assert.deepEqual((await status()).devices, [active]);
    assert.deepEqual((await status(other)).devices, []);
    assert.equal((await api('push/devices/remove', { token: device.token })).status, 204);
    assert.equal((await api('push/devices', device, other)).status, 201);
    await api('push/devices/remove', device);
    assert.equal((await status()).devices.length, 0);
    const theirs = await status(other);
    assert.equal(theirs.configured, true);
    assert.equal(theirs.devices[0].disabled_at, null);
    assert.ok(!('token' in theirs.devices[0]));
  }));
  it('本番と同じく createApp に fetch を渡さなくても完了通知とテスト通知を送れる', () => check(async ({ api, device, run, requests }) => {
    assert.equal((await api('push/devices', device)).status, 201);
    await run();
    const sentOnFinish = requests.some(({ url }) => url === 'https://fcm.googleapis.com/v1/projects/demo/messages:send');
    assert.deepEqual(await (await api('push/test', {})).json(), { sent: 1, failed: 0 });
    assert.ok(sentOnFinish);
  }, true));
  it('finish の直後に署名して data だけを送り、2 回目はアクセストークンを再利用', () => check(async ({ api, device, run, requests, goal }) => {
    await api('push/devices', device);
    const id = await run();
    assert.equal(requests.length, 2);
    const auth = requests[0]!, fcm = requests[1]!;
    assert.equal(auth.url, 'https://oauth2.googleapis.com/token');
    const params = new URLSearchParams(auth.body);
    assert.equal(params.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
    const [header, claims, signature] = params.get('assertion')!.split('.');
    const decode = (encoded: string) => JSON.parse(new TextDecoder().decode(fromBase64Url(encoded)));
    assert.equal(decode(header!).alg, 'RS256');
    assert.deepEqual(decode(claims!), { iss: 'push@example.com', scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: auth.url, iat: start / 1000, exp: start / 1000 + 3600 });
    assert.ok(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', (await keys).publicKey, fromBase64Url(signature!),
      new TextEncoder().encode(header + '.' + claims)));
    assert.equal(fcm.url, 'https://fcm.googleapis.com/v1/projects/demo/messages:send');
    assert.ok(fcm.authorized);
    const { message } = JSON.parse(fcm.body);
    assert.ok(message.token === device.token);
    assert.ok(!('notification' in message));
    const data: PushData = { type: 'request_event', seq: '1', request_id: id, goal_id: goal.id, team_id: '', kind: 'done',
      title: '終わった: 仕事😀', body: '答え😀', tag: 'request-' + id };
    assert.deepEqual(message.data, data);
    assert.deepEqual(message.android, { priority: 'HIGH', ttl: '86400s', collapse_key: data.tag });
    await run();
    assert.equal(requests.length, 3);
    assert.ok(requests[2]!.authorized);
    const test = await api('push/test', {});
    assert.deepEqual(await test.json(), { sent: 1, failed: 0 });
    assert.equal(JSON.parse(requests[3]!.body).message.data.type, 'test');
  }));
  it('本人の見た印だけを付ける。返事・済みのコメントも反映する', () => check(async ({ stores, api, other, run, goal }) => {
    const id = await run('waiting'), reply = await run('waiting'), close = await run('waiting');
    const page = await (await api('push/inbox?limit=1')).json();
    assert.equal(page.more, true);
    assert.equal(page.events[0].request_id, close);
    assert.equal(page.events[0].request_status, 'waiting');
    assert.equal((await api('push/seen', { seqs: Array(51).fill(1) })).status, 400);
    assert.equal((await (await api('push/seen', { request_id: id }, other)).json()).marked, 0);
    assert.equal((await (await api('push/seen', { seqs: [1] })).json()).marked, 1);
    assert.equal((await (await api('push/seen', { request_id: id })).json()).marked, 0);
    assert.equal((await api('claude-requests/' + reply + '/reply', { text: 'お願い' })).status, 200);
    const path = 'claude-requests/' + close + '/close';
    assert.equal((await api(path, {}, other)).status, 404);
    assert.equal((await api(path, {})).status, 204);
    assert.equal((await api(path, {})).status, 400);
    assert.equal((await stores.claudeRequests.findVisible('owner', close))?.status, 'done');
    const comments = await stores.goalComments.list(goal.id);
    assert.equal(comments.filter((c) => c.text === '本人が済みにしました（アプリなど別の所で答えた）' && c.ai_name === null).length, 1);
    assert.deepEqual(await (await api('push/inbox')).json(), { events: [], more: false });
    const events = await stores.requestEvents.list('owner', { afterSeq: null, unreadOnly: true, limit: 10 });
    assert.equal(events.events.filter((e) => e.seen_at === new Date(start).toISOString()).length, 3);
  }));
  it('合言葉と間隔を確かめ、パソコンの期限切れを知らせる', () => check(async ({ api, env, device, run, at, requests }) => {
    const secret = env.PUSH_TICK_SECRET!;
    const tick = () => api('push/tick', {}, '', secret);
    delete env.PUSH_TICK_SECRET;
    assert.equal((await tick()).status, 503);
    env.PUSH_TICK_SECRET = secret;
    assert.equal((await api('push/tick', {}, '', 'wrong')).status, 401);
    await api('push/devices', device);
    await run('running');
    assert.deepEqual(await (await tick()).json(), { status: 'busy' });
    at(16);
    const result = await (await tick()).json();
    assert.equal(result.stale, 1);
    assert.equal(result.sent, 1);
    assert.equal(JSON.parse(requests[1]!.body).message.data.kind, 'stale');
  }));
});
