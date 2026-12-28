import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { createSession } from '../src/server/session';
import { createMemoryStores } from '../src/server/stores/memory';
import type { Stores } from '../src/server/stores/types';
import { createClaudeRequest } from '../src/server/claude-service';
import { addMinutes } from '../src/server/stores/claude-d1';
import type { CreatedMachine } from '../src/shared/claude-requests';
import type { Goal } from '../src/shared/goals';
import { applyMigration, insertOldUser, migrationFiles, sqliteStores } from './today-sqlite';

const origin = 'https://xandurbolte.example';
const algorithm = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
const base64url = (data: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(data))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function newKey() {
  const pair = await crypto.subtle.generateKey({ ...algorithm, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ['sign', 'verify']) as CryptoKeyPair;
  return { n: (await crypto.subtle.exportKey('jwk', pair.publicKey)).n!,
    sign: async (text: string) => base64url(await crypto.subtle.sign(algorithm.name, pair.privateKey, new TextEncoder().encode(text))) };
}
const keys = Promise.all([newKey(), newKey()]);

/** パソコンの中の設定を全部消されても、守りを入れたパソコンだと受け取り役に分かるようにする印（docs/in-app-setup.md §3）。 */
describe.each(['memory', 'D1 SQL'] as const)('守りの印 (%s)', (kind) => {
  let stores: Stores, app: ReturnType<typeof createApp>, fixture: ReturnType<typeof sqliteStores> | undefined;
  let cookie: string, office: CreatedMachine, goal: Goal, now: Date;
  const user = { id: 'owner', email: 'owner@example.com' };
  const load = { running: 0, capacity: 3 };
  const machine = (path: string, body?: unknown) => app.request(`${origin}/api/machine/${path}`, { method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${office.secret}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const me = async () => (await machine('me')).json();
  async function claim(body: object = {}) {
    await createClaudeRequest(stores, user, goal.id, office.machine.id, '調べて', 'haiku', { name: 'Duet', via: 'ai' }, now.toISOString(), null);
    const response = await machine('claim', { ...load, ...body });
    expect(response.status).toBe(200);
    return response.json();
  }
  const post = async (path: string, body: object) => (await app.request(`${origin}/api/${path}`, { method: 'POST',
    headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();

  beforeEach(async () => {
    now = new Date('2026-12-27T00:00:00.000Z');
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    await stores.users.create({ ...user, password_hash: '', password_salt: '', password_iterations: 100000, created_at: now.toISOString() });
    app = createApp({ stores, now: () => now });
    cookie = `xb_session=${await createSession(stores.sessions, user.id, now)}`;
    office = await post('machines', { name: '事務所PC' });
    goal = (await post('goals', { title: '調べもの', parent_id: null })).goal;
  });
  afterEach(() => fixture?.close());

  const text = (patch: object = {}) => JSON.stringify({ v: 1, kind: 'owner', op: 'protect', account_id: user.id, machine_id: office.machine.id,
    nonce: 'x', at: now.toISOString(), settings: {}, ...patch });
  type Key = Awaited<ReturnType<typeof newKey>>;
  const send = async (key: Key, payload = text(), shown = key.n) => machine('guard', { key: shown, payload, signature: await key.sign(payload) });
  const pass = (minutes: number) => { now = new Date(addMinutes(now.toISOString(), minutes)); };

  it('守りを入れていないパソコンには、何も付けない。パソコンの鍵だけでは印を付けられない', async () => {
    const [own, other] = await keys;
    expect(await claim()).not.toHaveProperty('guarded');
    expect(await claim({ guard: own.n })).not.toHaveProperty('guarded');
    for (const body of [null, {}, { key: own.n }, { key: own.n, payload: text(), signature: 'a'.repeat(342) }, { key: own.n, payload: '{', signature: await own.sign('{') }]) {
      expect((await machine('guard', body)).status).toBe(403);
    }
    expect((await send(own, text(), other.n)).status).toBe(403);
    for (const patch of [{ op: 'uninstall' }, { op: 'x' }, { kind: 'request' }, { v: 2 }, { machine_id: crypto.randomUUID() }, { account_id: 'other' }, { at: 'x' }, { at: null }, { at: now.getTime() }]) {
      expect((await send(own, text(patch))).status, JSON.stringify(patch)).toBe(403);
    }
    for (const minutes of [-11, 11]) expect((await send(own, text({ at: addMinutes(now.toISOString(), minutes) }))).status).toBe(409); // 時計のずれ
    expect(await me()).not.toHaveProperty('guarded');
  });

  it('最初の印を覚え、あとから来た別の鍵では変わらない。画面には出さない', async () => {
    const [own, other] = await keys;
    expect(await (await send(own)).json()).toEqual({ guarded: own.n });
    expect(await claim()).toMatchObject({ guarded: own.n });
    // 別の鍵で来た人には、今の鍵を返す（受け取り役が違いに気づいて止める）。
    expect(await (await send(other)).json()).toEqual({ guarded: own.n });
    expect(await (await send(own, text({ op: 'vouch-off' }))).json()).toEqual({ guarded: own.n });
    expect(await me()).toMatchObject({ machine_id: office.machine.id, guarded: own.n });
    const list = await (await app.request(`${origin}/api/machines`, { headers: { Cookie: cookie } })).text();
    expect(list).toContain('事務所PC');
    expect(list).not.toMatch(/guard/);
  });

  it('消せるのは、覚えた鍵で「守りをやめる」に署名したときだけ。前の署名は使えない', async () => {
    const [own, other] = await keys;
    await send(own);
    const early = text({ op: 'unprotect' });
    expect((await send(own, early)).status).toBe(409); // 入れたのと同じ時刻か、前の署名
    const protect = text();
    pass(1);
    const release = text({ op: 'unprotect' });
    expect((await send(other, release)).status).toBe(403);
    expect(await me()).toHaveProperty('guarded');
    expect(await (await send(own, release)).json()).toEqual({ guarded: null });
    expect(await me()).not.toHaveProperty('guarded');
    expect((await send(own, protect)).status).toBe(409); // 控えておいた「入れる」の署名で、また止めることもできない
    pass(1);
    expect(await (await send(own)).json()).toEqual({ guarded: own.n });
    expect((await send(own, release)).status).toBe(409);
    expect(await claim()).toMatchObject({ guarded: own.n });
  });

  it('守りを入れたパソコンがある人は、AI からパソコンを足せない（外したあとも）', async () => {
    const [own] = await keys;
    const key = await post('keys', { name: 'AI', can_request: true });
    const register = async (name: string) => (await (await app.request(`${origin}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${key.secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'register_machine', arguments: { name } } }) })).json()).result;
    expect((await register('PC 1')).isError).toBeUndefined();
    await send(own);
    expect((await register('PC 2')).content[0].text).toContain('AI からはパソコンを足せません');
    await machine('unregister', {});
    expect((await register('PC 3')).isError).toBe(true);
  });
});

it('0043 は足すだけで、今あるパソコンは守りなしのまま', () => {
  const file = '0043_machine_guard.sql';
  const fixture = sqliteStores(migrationFiles.filter((name) => name < file));
  insertOldUser(fixture.sqlite, 'owner', '2026-12-17T00:00:00.000Z');
  fixture.sqlite.exec(`INSERT INTO machines (id, user_id, name, key_hash, created_at) VALUES ('m', 'owner', 'PC', '${'a'.repeat(64)}', '2026-12-17T00:00:00.000Z')`);
  const row = () => ({ ...fixture.sqlite.prepare("SELECT * FROM machines WHERE id = 'm'").get() });
  const before = row();
  applyMigration(fixture.sqlite, file);
  expect(row()).toEqual({ ...before, guard_key: null, guard_at: null });
  fixture.close();
});
