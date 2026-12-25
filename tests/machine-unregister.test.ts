import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/app';
import { createApiKey, hashApiKey } from '../src/server/keys';
import { createSession } from '../src/server/session';
import { createMemoryStores } from '../src/server/stores/memory';
import type { Stores } from '../src/server/stores/types';
import { applyMigration, insertOldUser, migrationFiles, sqliteStores } from './today-sqlite';

const origin = 'https://xandurbolte.example';
describe.each(['memory', 'D1 SQL'] as const)('パソコンが自分を外す・AI の鍵をもらう（%s）', (kind) => {
  let stores: Stores, app: ReturnType<typeof createApp>, fixture: ReturnType<typeof sqliteStores> | undefined, cookie: string;
  const now = new Date('2026-12-17T00:00:00.000Z');
  const connect = (body: unknown) => app.request(`${origin}/api/machine-connect`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const machineCall = (path: string, secret: string | null) => app.request(`${origin}/api/machine/${path}`, { method: 'POST',
    headers: { ...(secret ? { Authorization: `Bearer ${secret}` } : {}), 'Content-Type': 'application/json' }, body: '{}' });
  async function issue(): Promise<string> {
    const r = await app.request(`${origin}/api/machine-connect-codes`, { method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, body: '{}' });
    expect(r.status).toBe(201); return (await r.json()).code;
  }
  const mcp = (key: string, method: string) => app.request(`${origin}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method }) });
  beforeEach(async () => {
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    app = createApp({ stores, now: () => now });
    await stores.users.create({ id: 'owner', email: 'owner@example.com', password_hash: '', password_salt: '', password_iterations: 100000, created_at: now.toISOString() });
    cookie = `xb_session=${await createSession(stores.sessions, 'owner', now)}`;
  });
  afterEach(() => { vi.restoreAllMocks(); fixture?.close(); });

  it('unregister は鍵なし 401・正しい鍵で 204・そのあと claim が 401。ほかのパソコンは残る', async () => {
    const a = await (await connect({ code: await issue(), name: 'A' })).json(), b = await (await connect({ code: await issue(), name: 'B' })).json();
    expect((await machineCall('unregister', null)).status).toBe(401);
    expect((await machineCall('unregister', 'xbm_' + 'A'.repeat(43))).status).toBe(401);
    const done = await machineCall('unregister', a.secret);
    expect(done.status).toBe(204);
    expect((await machineCall('claim', a.secret)).status).toBe(401);
    expect((await machineCall('unregister', a.secret)).status).toBe(401);
    expect((await machineCall('claim', b.secret)).status).toBe(204);
    expect((await stores.machines.listActive('owner')).map((m) => m.name)).toEqual(['B']);
  });

  it('ai_key:true で xbk_ の鍵が返り、その鍵で /mcp が通る。名前は「受け取り役（…）」', async () => {
    const response = await connect({ code: await issue(), name: ' 家のPC ', ai_key: true });
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(Object.keys(body).sort()).toEqual(['ai_key', 'machine', 'secret']);
    expect(body.ai_key).toMatch(/^xbk_[A-Za-z0-9_-]{43}$/);
    expect((await mcp(body.ai_key, 'tools/list')).status).toBe(200);
    const keys = await stores.apiKeys.listActive('owner');
    expect(keys[0]).toMatchObject({ can_request: 0, expires_at: null });
    expect(keys.map((k) => k.name)).toEqual(['受け取り役（家のPC）']);
  });

  it('パソコン名が長いときは名前の側を切って 64 字に収める', async () => {
    const name = '長'.repeat(64);
    const body = await (await connect({ code: await issue(), name, ai_key: true })).json();
    expect(body.ai_key).toMatch(/^xbk_/);
    const key = (await stores.apiKeys.listActive('owner'))[0]!;
    expect([...key.name]).toHaveLength(64);
    expect(key.name.startsWith('受け取り役（長')).toBe(true); expect(key.name.endsWith('）')).toBe(true);
  });

  it('ai_key が false・省略なら返事に ai_key が無く、鍵も作られない', async () => {
    for (const extra of [{ ai_key: false }, {}]) {
      const body = await (await connect({ code: await issue(), name: 'PC' + JSON.stringify(extra), ...extra })).json();
      expect(Object.keys(body).sort()).toEqual(['machine', 'secret']);
    }
    expect(await stores.apiKeys.listActive('owner')).toHaveLength(0);
  });

  it('ai_key が boolean 以外なら 400（鍵は使われない）', async () => {
    const code = await issue();
    for (const ai_key of ['yes', 1, null, []]) expect((await connect({ code, name: 'PC', ai_key })).status).toBe(400);
    expect((await connect({ code, name: 'PC' })).status).toBe(201);
  });

  it('AI の鍵を作る所が失敗しても 201 で machine と secret が返る', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(stores.apiKeys, 'create').mockRejectedValue(new Error('boom'));
    const response = await connect({ code: await issue(), name: 'PC', ai_key: true });
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(Object.keys(body).sort()).toEqual(['machine', 'secret']);
    expect((await machineCall('claim', body.secret)).status).toBe(204);
  });

  it.each(['画面の「外す」', '/unregister'])('%s で、そのパソコンに自動で作った AI の鍵だけが使えなくなる', async (way) => {
    const at = now.toISOString();
    const a = await (await connect({ code: await issue(), name: '同じ名前', ai_key: true })).json();
    const b = await (await connect({ code: await issue(), name: '別のPC', ai_key: true })).json();
    await stores.users.create({ id: 'other', email: 'other@example.com', password_hash: '', password_salt: '', password_iterations: 100000, created_at: at });
    const manual = (await createApiKey(stores, 'owner', '受け取り役（同じ名前）', at))!;
    const old = (await createApiKey(stores, 'owner', '受け取り役（前の版）', at))!;
    const others = (await createApiKey(stores, 'other', '受け取り役（同じ名前）', at))!;
    const oauthSecret = 'xbk_' + 'o'.repeat(43);
    await stores.apiKeys.create({ id: 'oauth', user_id: 'owner', name: 'ChatGPT', key_hash: await hashApiKey(oauthSecret),
      created_at: at, last_used_at: null, can_request: 0, expires_at: null, revoked_at: null });
    const listed = await stores.apiKeys.listActive('owner');
    expect(listed.filter((key) => key.machine_id !== null).map((key) => key.machine_id).sort()).toEqual([a.machine.id, b.machine.id].sort());
    expect((await mcp(a.ai_key, 'tools/list')).status).toBe(200);

    const done = way === '/unregister' ? await machineCall('unregister', a.secret)
      : await app.request(`${origin}/api/machines/${a.machine.id}`, { method: 'DELETE', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' } });
    expect(done.status).toBe(204);
    expect((await mcp(a.ai_key, 'tools/list')).status).toBe(401);
    for (const secret of [manual.secret, b.ai_key, oauthSecret, old.secret, others.secret]) expect((await mcp(secret, 'tools/list')).status).toBe(200);

    // 作っている間に外されたときや、他人のパソコンには、結び付く鍵を作れない。
    expect(await createApiKey(stores, 'owner', '受け取り役（後から）', at, 0, { machine_id: a.machine.id })).toBeNull();
    expect(await createApiKey(stores, 'other', '受け取り役（他人）', at, 0, { machine_id: b.machine.id })).toBeNull();
    expect(await createApiKey(stores, 'owner', '受け取り役（上限）', at, 1, { machine_id: b.machine.id })).toBeNull();
    expect((await stores.apiKeys.listActive('owner')).map((key) => key.name)).not.toContain('受け取り役（後から）');
  });
});

describe('0042 は足すだけで、前からある鍵はそのまま', () => {
  const file = '0042_api_key_machine.sql';
  it('今ある鍵の行はそのままで、結び付きは空になる', () => {
    const fixture = sqliteStores(migrationFiles.filter((name) => name < file));
    insertOldUser(fixture.sqlite, 'owner', '2026-12-17T00:00:00.000Z');
    fixture.sqlite.prepare("INSERT INTO api_keys (id, user_id, name, key_hash, created_at) VALUES ('k', 'owner', '受け取り役（PC）', ?, '2026-12-17T00:00:00.000Z')").run('a'.repeat(64));
    const row = () => ({ ...fixture.sqlite.prepare("SELECT * FROM api_keys WHERE id = 'k'").get() });
    const before = row();
    applyMigration(fixture.sqlite, file);
    expect(row()).toEqual({ ...before, machine_id: null });
    fixture.close();
  });
});
