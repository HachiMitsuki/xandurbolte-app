import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/app';
import { hashPassword } from '../src/server/password';
import { createSession } from '../src/server/session';
import { createMemoryStores } from '../src/server/stores/memory';
import type { Stores } from '../src/server/stores/types';
// @ts-expect-error 出す係の部品は型の無い .mjs
import { classifyMigration } from '../release-gate/lib/sql.mjs';
import { applyMigration, migrationFiles, sqliteStores } from './today-sqlite';

const origin = 'https://example.com', now = new Date('2026-12-25T00:00:00.000Z');
const password = crypto.randomUUID(), stored = await hashPassword(password);
const file = '0041_tutorial.sql';

describe.each(['memory', 'D1 SQL'] as const)('チュートリアルの印 (%s)', (kind) => {
  let fixture: ReturnType<typeof sqliteStores> | undefined, stores: Stores, app: ReturnType<typeof createApp>;
  beforeEach(() => {
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    app = createApp({ stores, now: () => now });
  });
  afterEach(() => fixture?.close());

  const send = (path: string, cookie: string, body?: unknown, headers: Record<string, string> = {}) => app.request(`${origin}/api/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: JSON.stringify(body),
  }, { SIGNUP_MODE: 'open' });
  const cookieOf = (response: Response) => response.headers.get('Set-Cookie')!.split(';')[0]!;
  async function register(email: string, extra: Record<string, unknown> = {}) {
    const response = await send('auth/register', '', { email, password, accept_terms: true, ...extra });
    expect(response.status).toBe(201);
    return cookieOf(response);
  }
  /** 別の端末でのログイン。 */
  async function login(email: string) {
    const response = await send('auth/login', '', { email, password });
    expect(response.status).toBe(200);
    return cookieOf(response);
  }
  /** チュートリアルができる前から登録している人。 */
  async function older(id: string) {
    await stores.users.create({ id, email: `${id}@example.com`, password_hash: stored.hash, password_salt: stored.salt,
      password_iterations: stored.iterations, created_at: now.toISOString() });
    return 'xb_session=' + await createSession(stores.sessions, id, now);
  }
  const step = async (cookie: string) => (await (await send('auth/me', cookie)).json() as { user: { tutorial_step: number | null } }).user.tutorial_step;
  const save = async (cookie: string, value: unknown) => (await send('tutorial', cookie, { step: value })).status;

  it('はじめて登録した人は 1 枚目から。途中で閉じても、別の端末でも、続きから', async () => {
    const here = await register('new@example.com');
    expect(await step(here)).toBe(1);
    expect(await save(here, 3)).toBe(204);
    expect(await step(here)).toBe(3);
    expect(await step(await login('new@example.com'))).toBe(3);
  });

  it('見終わるか飛ばすと、別の端末でも二度と出ない。別の端末から遅れて届いた途中の番号でも戻らない', async () => {
    const here = await register('new@example.com'), other = await login('new@example.com');
    expect(await save(here, 0)).toBe(204);
    expect(await save(other, 4)).toBe(204);
    expect(await step(here)).toBe(0);
    expect(await step(other)).toBe(0);
    expect(await step(await login('new@example.com'))).toBe(0);
  });

  it('前から登録している人には出ず、番号を送っても出るようにならない', async () => {
    const cookie = await older('older');
    expect(await step(cookie)).toBeNull();
    for (const value of [3, 0]) expect(await save(cookie, value)).toBe(204);
    expect(await step(cookie)).toBeNull();
  });

  it('ほかの人の印は変わらない', async () => {
    const one = await register('one@example.com'), two = await register('two@example.com');
    await save(one, 0);
    expect(await step(two)).toBe(1);
  });

  it('形の違う内容・ログインしていない人・AI の鍵は断る', async () => {
    const cookie = await register('new@example.com');
    for (const value of [undefined, null, '2', 1.5, -1, 6, true]) expect(await save(cookie, value)).toBe(400);
    expect((await send('tutorial', cookie, { step: 2, user_id: 'x' })).status).toBe(400);
    expect((await send('tutorial', '', { step: 2 })).status).toBe(401);
    expect((await send('tutorial', cookie, { step: 2 }, { Authorization: 'Bearer xbk_test' })).status).toBe(401);
    expect(await step(cookie)).toBe(1);
  });
});

describe('0041 は足すだけで、前の版に戻しても登録できる', () => {
  let fixture: ReturnType<typeof sqliteStores>;
  // 0041 を知らない版の登録と同じ書き方。
  const insert = (id: string) => fixture.sqlite.prepare(`INSERT INTO users (id, email, password_hash, password_salt, password_iterations, created_at)
    VALUES (?, ?, 'hash', 'salt', 100000, ?)`).run(id, `${id}@example.com`, now.toISOString());
  const row = (id: string) => ({ ...fixture.sqlite.prepare('SELECT * FROM users WHERE id = ?').get(id) });

  it('今いる人の行はそのままで、印は空になる', () => {
    fixture = sqliteStores(migrationFiles.filter((name) => name < file));
    insert('before');
    const before = row('before');
    applyMigration(fixture.sqlite, file);
    expect(row('before')).toEqual({ ...before, tutorial_step: null });
    insert('after');
    expect(row('after').tutorial_step).toBeNull();
    fixture.close();
  });

  it('出す係の決まりでも「足すだけ」と読める', () => {
    expect(classifyMigration(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'))).toEqual({ additive: true, reasons: [] });
  });
});
