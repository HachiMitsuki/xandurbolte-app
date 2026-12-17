// npm run bench:d1 で一緒に動く。使い捨てのローカル D1（本物の D1 と同じ仕組みを手元で動かす。保存しない・本番にはつながない）で、
// 登録・ゴール・グループの上限が、同時の申し込みでも守られることを確かめる。通常の npm test には含めない。
// テストの SQLite（tests/today-sqlite.ts）とちがい、問い合わせのたびに本当に待つので、ほかの申し込みが割り込む。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getPlatformProxy } from 'wrangler';
import { createApp, type Bindings } from '../src/server/app';
import { createD1Stores } from '../src/server/stores/d1';
import { createSession, SESSION_COOKIE } from '../src/server/session';
import type { Stores } from '../src/server/stores/types';

const origin = 'https://xandurbolte.example';
const migrationsDir = new URL('../migrations/', import.meta.url);

describe('本物の D1（手元・使い捨て）で、同時の申し込みでも上限を超えない', () => {
  let mf: { dispose: () => Promise<void> }, raw: any, stores: Stores, app: ReturnType<typeof createApp>;
  const now = new Date('2026-12-16T03:00:00.000Z');
  const env: Partial<Bindings> = { SIGNUP_MODE: 'open', ALLOWED_EMAILS: 'owner@example.com' };

  beforeAll(async () => {
    const configPath = fileURLToPath(new URL('../wrangler.toml', import.meta.url));
    const proxy = await getPlatformProxy<{ DB: unknown }>({ configPath, persist: false, remoteBindings: false });
    mf = proxy; raw = proxy.env.DB;
    for (const file of readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()) {
      const text = readFileSync(new URL(file, migrationsDir), 'utf8').split(/\r?\n/).filter((l) => !l.trim().startsWith('--')).join('\n');
      for (const statement of text.split(/;\s*(?:\r?\n|$)/).map((s) => s.trim()).filter((s) => s && !/^PRAGMA/i.test(s))) await raw.prepare(statement).run();
    }
    stores = createD1Stores(raw);
    app = createApp({ stores, now: () => now });
  }, 120_000);
  afterAll(async () => { await mf?.dispose(); });

  const post = (path: string, body: unknown, cookie = '', bindings: Partial<Bindings> = env) => app.request(`${origin}/api/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body),
  }, bindings);
  const del = (path: string, cookie: string) => app.request(`${origin}/api/${path}`, { method: 'DELETE', headers: { Origin: origin, Cookie: cookie } }, env);
  const statuses = (responses: Response[]) => responses.map((r) => r.status).sort();
  async function login(id: string) {
    await stores.users.create({ id, email: `${id}@example.com`, password_hash: '', password_salt: '', password_iterations: 100000, created_at: now.toISOString() });
    return `${SESSION_COOKIE}=${await createSession(stores.sessions, id, now)}`;
  }

  it('登録: 合計の上限（いまの人数＋1）に同時に 10 件 → 1 件だけ通る。招待つきも同じ', async () => {
    const before = await stores.users.countAll();
    const limited = { ...env, SIGNUP_TOTAL_LIMIT: String(before + 1) };
    const responses = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      post('auth/register', { email: `rush${i}@example.com`, password: 'test-password-only', accept_terms: true }, '', limited)));
    expect(statuses(responses)).toEqual([201, ...Array(9).fill(403)]);
    expect(await stores.users.countAll()).toBe(before + 1);

    const owner = await login('owner');
    const team = (await (await post('teams', { name: '家族', display_name: '持ち主' }, owner)).json()).team;
    const secrets: string[] = [];
    for (let i = 0; i < 10; i++) secrets.push((await (await post(`teams/${team.id}/invitations`, { role: 'editor' }, owner)).json()).secret);
    const total = await stores.users.countAll();
    const invited = await Promise.all(secrets.map((secret, i) => post('auth/register', {
      email: `invited${i}@example.com`, password: 'test-password-only', accept_terms: true, invite: secret, display_name: `客${i}`,
    }, '', { ...env, SIGNUP_TOTAL_LIMIT: String(total + 1) })));
    expect(statuses(invited)).toEqual([201, ...Array(9).fill(403)]);
    expect(await stores.users.countAll()).toBe(total + 1);
    expect((await raw.prepare('SELECT COUNT(*) AS n FROM team_invitations WHERE used_at IS NOT NULL').first()).n).toBe(1);
  }, 120_000);

  it('ゴール: 残り 1 件で同時に 10 件 → 1 件だけ。グループ: 上限 3 に同時に 10 個 → 3 個だけ', async () => {
    const guest = await login('guest-a');
    const bindings = { ...env, FREE_GOAL_LIMIT: '3' };
    for (let i = 0; i < 2; i++) expect((await post('goals', { title: `先に${i}` }, guest, bindings)).status).toBe(201);
    const goals = await Promise.all(Array.from({ length: 10 }, (_, i) => post('goals', { title: `同時${i}` }, guest, bindings)));
    expect(statuses(goals)).toEqual([201, ...Array(9).fill(400)]);
    expect(await stores.goals.countOwnedLive('guest-a')).toBe(3);
    const teams = await Promise.all(Array.from({ length: 10 }, (_, i) => post('teams', { name: `g${i}`, display_name: '自分' }, guest)));
    expect(statuses(teams)).toEqual([201, 201, 201, ...Array(7).fill(400)]);
    expect(await stores.teams.countCreatedLive('guest-a')).toBe(3);
  }, 120_000);

  it('グループを消すと中のゴールは数えず、消した親の下のゴールも数えない', async () => {
    const guest = await login('guest-b');
    const bindings = { ...env, FREE_GOAL_LIMIT: '3' };
    const team = (await (await post('teams', { name: '家族', display_name: '客' }, guest)).json()).team;
    for (let i = 0; i < 3; i++) expect((await post(`teams/${team.id}/goals`, { title: `g${i}` }, guest, bindings)).status).toBe(201);
    expect((await post('goals', { title: '超える' }, guest, bindings)).status).toBe(400);
    expect((await del(`teams/${team.id}`, guest)).status).toBe(204);
    expect(await stores.goals.countOwnedLive('guest-b')).toBe(0);
    const root = (await (await post('goals', { title: '親' }, guest, bindings)).json()).goal;
    for (let i = 0; i < 2; i++) expect((await post('goals', { title: `子${i}`, parent_id: root.id }, guest, bindings)).status).toBe(201);
    expect((await post('goals', { title: '超える' }, guest, bindings)).status).toBe(400);
    expect((await del(`goals/${root.id}`, guest)).status).toBe(204);
    expect(await stores.goals.countOwnedLive('guest-b')).toBe(0);
    expect((await post('goals', { title: 'また作れる' }, guest, bindings)).status).toBe(201);
  }, 120_000);
});
