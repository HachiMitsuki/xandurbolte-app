import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { execPath } from 'node:process';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PasswordReset, resetProblem } from '../src/client/PasswordReset';
import { RecoveryCodeSettings } from '../src/client/RecoveryCodeSettings';
import { createApp } from '../src/server/app';
import { toBase64url } from '../src/server/passkey';
import { hashPassword } from '../src/server/password';
import { createSession, newSession } from '../src/server/session';
import { createMemoryStores } from '../src/server/stores/memory';
import type { Stores } from '../src/server/stores/types';
import { createRecoveryCode, hashRecoveryCode, normalizeRecoveryCode } from '../src/shared/recovery-code';
import { sqliteStores } from './today-sqlite';

const origin = 'https://yuirelay.example', email = 'one@example.com';
const password = crypto.randomUUID(), fresh = crypto.randomUUID(), stored = await hashPassword(password);
const issuePath = 'password/recovery-code', resetPath = 'password/reset', passkeyPath = 'password/reset-passkey';
const format = /^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){4}$/;
const mark = (code: string) => hashRecoveryCode(normalizeRecoveryCode(code)!);
const failed = async (response: Response) => {
  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: '復旧コードが正しくないか、もう使えません。' });
  expect(response.headers.get('Set-Cookie')).toBeNull();
};

// 登録済みの端末。署名は WebAuthn と同じ ES256（DER）。
async function device(stores: Stores, now: Date) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const encode = (text: string) => toBase64url(new TextEncoder().encode(text));
  const id = encode(crypto.randomUUID()), rp = new URL(origin).hostname;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  await stores.passkeys.add({ id, user_id: 'one', rp_id: rp, name: '端末', alg: -7,
    public_key: toBase64url(publicKey.export({ type: 'spki', format: 'der' })),
    sign_count: 0, backup_eligible: 0, created_at: now.toISOString(), last_used_at: null });
  return (challenge: string, address = origin, count = 0) => {
    const client = JSON.stringify({ type: 'webauthn.get', origin: address, challenge });
    const auth = new Uint8Array([...digest(rp), 5, 0, 0, 0, count]);
    const signature = sign('sha256', new Uint8Array([...auth, ...digest(client)]), privateKey);
    return { id, user_handle: encode('one'), client_data: encode(client),
      auth_data: toBase64url(auth), signature: toBase64url(signature) };
  };
}

describe.each(['memory', 'D1 SQL'] as const)('パスワードを作り直す (%s)', (kind) => {
  let fixture: ReturnType<typeof sqliteStores> | undefined, stores: Stores, app: ReturnType<typeof createApp>;
  let now: Date, cookie: string, other: string;
  const session = async (id: string) => 'xb_session=' + await createSession(stores.sessions, id, now);
  beforeEach(async () => {
    now = new Date('2026-12-24T00:00:00.000Z');
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    app = createApp({ stores, now: () => now });
    for (const id of ['one', 'other']) {
      await stores.users.create({ id, email: id + '@example.com', password_hash: stored.hash, password_salt: stored.salt,
        password_iterations: stored.iterations, created_at: now.toISOString() });
    }
    cookie = await session('one');
    other = await session('other');
  });
  afterEach(() => fixture?.close());

  const send = (path: string, data?: unknown, headers: Record<string, string> = {}) => app.request(origin + '/api/auth/' + path, {
    method: data === undefined ? 'GET' : 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.1', ...headers },
    body: JSON.stringify(data),
  });
  const get = (Cookie = cookie) => send(issuePath, undefined, { Cookie });
  const me = async (Cookie: string) => (await send('me', undefined, { Cookie })).status;
  const login = (word: string, address = email) => send('login', { email: address, password: word });
  const reset = (code: string, word = fresh) => send(resetPath, { code, password: word });
  const issue = async (Cookie = cookie) => {
    const response = await send(issuePath, { password }, { Cookie });
    expect(response.status).toBe(201);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const result = await response.json() as { code: string; created_at: string };
    expect(Object.keys(result).sort()).toEqual(['code', 'created_at']);
    expect(format.test(result.code)).toBe(true);
    expect(result.created_at).toBe(now.toISOString());
    return result.code;
  };
  const owner = async (ms = 86400_000, code = createRecoveryCode()) => {
    expect(await stores.users.saveRecoveryCode(stored.hash, { user_id: 'one', kind: 'owner', code_hash: await mark(code),
      created_at: now.toISOString(), expires_at: new Date(now.getTime() + ms).toISOString() })).toBe(true);
    return code;
  };
  const signedIn = async (response: Response) => {
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ user: { id: 'one', email, trusted: true, connect_goal_id: null, connect_goal_offered: false, tutorial_step: null } });
    const header = response.headers.get('Set-Cookie')!;
    expect(header.includes('HttpOnly') && header.includes('Secure')).toBe(true);
    expect(await me(header.split(';')[0]!)).toBe(200);
    expect(await me(cookie)).toBe(401);
    expect(await me(other)).toBe(200);
    expect((await login(password)).status).toBe(401);
    expect((await login(fresh)).status).toBe(200);
  };

  it('本人のコードで替える。前のログインと両方のコードが切れ、別の人には影響しない', async () => {
    const second = await session('one'), otherCode = await issue(other), fromOwner = await owner();
    expect(await (await get()).json()).toEqual({ created_at: null });
    const code = await issue();
    expect(await (await get()).json()).toEqual({ created_at: now.toISOString() });
    const hash = await mark(code);
    expect((await stores.users.findByRecoveryCode(hash, now.toISOString()))?.id).toBe('one');
    if (fixture) {
      const row = fixture.sqlite.prepare("SELECT * FROM password_recovery_codes WHERE user_id = 'one' AND kind = 'self'").get();
      expect(row).toEqual({ user_id: 'one', kind: 'self', code_hash: hash, created_at: now.toISOString(), expires_at: null });
    }
    await signedIn(await reset(code.toLowerCase().replaceAll('-', ' ')));
    expect(await me(second)).toBe(401);
    await failed(await reset(code));
    await failed(await reset(fromOwner));
    expect(await stores.users.recoveryCreatedAt('one')).toBeNull();
    if (fixture) {
      const queries = JSON.stringify(fixture.queries);
      expect(queries.includes(code) || queries.includes(normalizeRecoveryCode(code)!)).toBe(false);
    }
    expect((await reset(otherCode)).status).toBe(200);
  });

  it('持ち主のコードも同じ欄で使える。全角・小文字・空白・区切り無し・読み違いも直す', async () => {
    const code = await owner(1000, '011' + 'A'.repeat(22));
    const self = await issue();
    await signedIn(await reset(' ＯｉＬ　ａ－' + 'a'.repeat(21) + ' '));
    await failed(await reset(self));
    await failed(await reset(code));
  });

  it('期限ちょうどと期限を過ぎた物、形が違う物、無い物は同じ答え', async () => {
    await failed(await reset(await owner(0)));
    await failed(await reset(await owner(-1)));
    await failed(await reset(''));
    await failed(await reset(createRecoveryCode()));
  });

  it('余分な欄や型違い・長さ違いを断る。今と同じパスワードでも通る', async () => {
    const code = await issue();
    for (const data of [{ code, password, email }, { code: 1, password }, { code, password: 1 }, { password },
      { code, password: 'x'.repeat(9) }, { code, password: 'x'.repeat(201) }]) expect((await send(resetPath, data)).status).toBe(400);
    expect((await reset(code, password)).status).toBe(200);
  });

  it('作成と日付の確認はログインした画面だけ。別の送信元も断る', async () => {
    for (const body of [undefined, { password }]) {
      expect((await send(issuePath, body)).status).toBe(401);
      expect((await send(issuePath, body, { Cookie: cookie, Authorization: 'Bearer invalid' })).status).toBe(401);
      expect((await send(issuePath, body, { Cookie: cookie, Origin: 'https://other.example' })).status).toBe(403);
    }
    for (const path of [resetPath, passkeyPath, passkeyPath + '/options']) {
      expect((await send(path, {}, { Origin: 'https://other.example' })).status).toBe(403);
    }
    expect((await send(issuePath, { password, kind: 'owner' }, { Cookie: cookie })).status).toBe(400);
  });

  it('再発行には今のパスワードが要る。5 回間違えると止まる', async () => {
    const code = await issue();
    for (let i = 0; i < 5; i++) expect((await send(issuePath, { password: fresh }, { Cookie: cookie })).status).toBe(403);
    const blocked = await send(issuePath, { password }, { Cookie: cookie });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('Retry-After')).toBe('900');
    expect((await reset(code)).status).toBe(200);
  });

  it('再発行で古い本人用だけが使えなくなる', async () => {
    const fromOwner = await owner(), old = await issue(), code = await issue();
    await failed(await reset(old));
    expect((await stores.users.findByRecoveryCode(await mark(fromOwner), now.toISOString()))?.id).toBe('one');
    expect((await reset(code)).status).toBe(200);
  });

  it('同じ回線で 5 回間違えると正しくても止まる。ログインの 5 回は別', async () => {
    const code = await issue();
    for (let i = 0; i < 5; i++) expect((await login(fresh)).status).toBe(401);
    for (let i = 0; i < 5; i++) await failed(await reset(i % 2 ? createRecoveryCode() : 'bad'));
    const blocked = await reset(code);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('Retry-After')).toBe('900');
    expect(await blocked.json()).toEqual({ error: '復旧コードの間違いが続いたので、いまは確かめを止めています。あと 15 分ほどしてから、もう一度お試しください。' });
    now = new Date(now.getTime() + 900_000);
    expect((await reset(code)).status).toBe(200);
  });

  it('1 時間の 40 回はログインと合算する', async () => {
    const code = await issue();
    for (let i = 0; i < 39; i++) expect((await login(fresh, i + '@example.com')).status).toBe(401);
    await failed(await reset('bad'));
    expect((await reset(code)).status).toBe(429);
    expect((await send(resetPath, { code, password: fresh }, { 'CF-Connecting-IP': '192.0.2.2' })).status).toBe(200);
  });

  it('同時に 2 本でも 1 回だけ。成功すると回数を戻す', async () => {
    const code = await issue();
    const results = await Promise.all([reset(code), reset(code)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
    await signedIn(results.find((r) => r.ok)!);
    await failed(results.find((r) => !r.ok)!);
    for (let i = 0; i < 4; i++) await failed(await reset('bad'));
  });

  it('ふつうの変更でも本人用と持ち主用のコードが両方とも使えなくなる', async () => {
    const code = await issue(), fromOwner = await owner();
    const changed = await send('password', { current: password, password: fresh }, { Cookie: cookie });
    expect(changed.status).toBe(200);
    expect(await (await get(changed.headers.get('Set-Cookie')!.split(';')[0]!)).json()).toEqual({ created_at: null });
    await failed(await reset(code));
    await failed(await reset(fromOwner));
  });

  it('パスワードを盗んだ人が先に作ったコードでも、本人が変更したあとは入り直せない', async () => {
    const stolenLogin = await login(password);
    expect(stolenLogin.status).toBe(200);
    const stolenCookie = stolenLogin.headers.get('Set-Cookie')!.split(';')[0]!;
    const code = await issue(stolenCookie);
    expect((await send('password', { current: password, password: fresh }, { Cookie: cookie })).status).toBe(200);
    expect(await me(stolenCookie)).toBe(401);
    await failed(await reset(code, password));
    expect((await login(password)).status).toBe(401);
    expect((await login(fresh)).status).toBe(200);
  });

  it('新しいログインを保存できなければ、パスワード・ログイン・コードは元のまま', async () => {
    const code = await issue(), fromOwner = await owner(), record = (await newSession('other', now)).session;
    await stores.sessions.create(record);
    await expect(stores.users.changePassword(stored.hash, await hashPassword(fresh), { ...record, user_id: 'one' },
      { codeHash: await mark(code), now: now.toISOString() })).rejects.toThrow();
    expect(await me(cookie)).toBe(200);
    expect((await login(password)).status).toBe(200);
    expect((await stores.users.findByRecoveryCode(await mark(fromOwner), now.toISOString()))?.id).toBe('one');
    expect((await reset(code)).status).toBe(200);
  });

  it('確かめの途中でパスワードが変わったら発行しない', async () => {
    const save = stores.users.saveRecoveryCode;
    stores.users.saveRecoveryCode = async (...args) => {
      await stores.users.changePassword(stored.hash, await hashPassword(fresh), (await newSession('one', now)).session);
      return save(...args);
    };
    expect((await send(issuePath, { password }, { Cookie: cookie })).status).toBe(409);
    expect(await stores.users.recoveryCreatedAt('one')).toBeNull();
  });

  it('読んだあとでコードが期限切れになったら書き換えない', async () => {
    const code = await owner(1), self = await issue();
    const find = stores.users.findByRecoveryCode;
    stores.users.findByRecoveryCode = async (...args) => {
      const user = await find(...args);
      now = new Date(now.getTime() + 1);
      return user;
    };
    await failed(await reset(code));
    expect(await me(cookie)).toBe(200);
    expect((await reset(self)).status).toBe(200);
  });

  it('コードを読んだあとで本人が通常の変更を済ませたら、新しいログインは残り、両方のコードは使えない', async () => {
    const code = await issue(), fromOwner = await owner(), find = stores.users.findByRecoveryCode;
    let latest = '';
    stores.users.findByRecoveryCode = async (...args) => {
      const user = await find(...args);
      const response = await send('password', { current: password, password: fresh }, { Cookie: cookie });
      expect(response.status).toBe(200);
      latest = response.headers.get('Set-Cookie')!.split(';')[0]!;
      return user;
    };
    await failed(await reset(code, password));
    expect(await me(latest)).toBe(200);
    expect((await login(fresh)).status).toBe(200);
    stores.users.findByRecoveryCode = find;
    await failed(await reset(code));
    await failed(await reset(fromOwner));
  });

  it('パスキーはログインと用途を分ける。壊れた署名や別の住所は断り、同じ合言葉は 1 回だけ', async () => {
    const self = await issue(), fromOwner = await owner(), signIn = await device(stores, now);
    const challenge = async (path: string) => {
      const result = await send(path + '/options', {});
      expect(result.status).toBe(200);
      const options = await result.json() as { challenge: string; rp_id: string };
      expect(options.rp_id).toBe(new URL(origin).hostname);
      return options.challenge;
    };
    const loginChallenge = await challenge('passkey'), resetChallenge = await challenge(passkeyPath);
    const valid = signIn(resetChallenge);
    expect((await send('passkey', valid)).status).toBe(401);
    expect((await send(passkeyPath, { ...valid, password: 'short' })).status).toBe(400);
    for (const assertion of [signIn(loginChallenge), signIn(resetChallenge, 'https://other.example'),
      { ...valid, signature: valid.signature.slice(2) }, { ...valid, user_handle: null }]) {
      const rejected = await send(passkeyPath, { ...assertion, password: fresh });
      expect(rejected.status).toBe(401);
      expect(await rejected.json()).toEqual({ error: 'このパスキーでは確かめられませんでした。' });
    }
    expect(await me(cookie)).toBe(200);
    const use = () => send(passkeyPath, { ...valid, password: fresh });
    await signedIn(await use());
    expect((await use()).status).toBe(401);
    await failed(await reset(self));
    await failed(await reset(fromOwner));
    expect((await send('passkey', signIn(loginChallenge))).status).toBe(200);
  });

  it('パスキーの確かめで署名の回数を更新し、変更が競合したら 409', async () => {
    const signIn = await device(stores, now);
    const { challenge } = await (await send(passkeyPath + '/options', {})).json() as { challenge: string };
    const assertion = signIn(challenge, origin, 1);
    const change = stores.users.changePassword;
    stores.users.changePassword = async (...args) => {
      await change(stored.hash, await hashPassword(crypto.randomUUID()), (await newSession('one', now)).session);
      return change(...args);
    };
    expect((await send(passkeyPath, { ...assertion, password: fresh })).status).toBe(409);
    expect((await stores.passkeys.find(assertion.id))?.sign_count).toBe(1);
    expect((await login(fresh)).status).toBe(401);
  });

  if (kind === 'D1 SQL') it('台本の SQL を流し、本人に渡すコードで作り直せる', async () => {
    const run = (...args: string[]) => spawnSync(execPath, ['scripts/recovery-code.mjs', ...args], { encoding: 'utf8' });
    const generate = async (address: string) => {
      const result = run(address);
      expect(result.status).toBe(0);
      if (result.stdout === null) throw new Error('台本の標準出力を読み取れませんでした。');
      const code = result.stdout.split(/\r?\n/)[1]!;
      expect(format.test(code)).toBe(true);
      const sql = result.stdout.match(/INSERT INTO [\s\S]*?;/)![0];
      expect(sql.includes(code) || sql.includes(normalizeRecoveryCode(code)!)).toBe(false);
      expect(sql.includes(await mark(code))).toBe(true);
      return { code, changes: fixture!.sqlite.prepare(sql).run().changes };
    };
    for (const args of [[], [email, 'extra'], ['bad'], ['x @example.com'], ['x'.repeat(250) + '@example.com']]) {
      const invalid = run(...args);
      expect(invalid.status).toBe(1);
      expect(invalid.stdout).toBe('');
      expect(invalid.stderr).toBe('使い方: node scripts/recovery-code.mjs 登録してあるメールアドレス\n');
    }
    expect((await generate('unknown@example.com')).changes).toBe(0);
    const self = await issue();
    fixture!.sqlite.prepare('UPDATE users SET email = ? WHERE id = ?').run("o'ne@example.com", 'one');
    const old = await generate("o'ne@example.com"), next = await generate(" O'NE@Example.com ");
    expect([old.changes, next.changes]).toEqual([1, 1]);
    const row = fixture!.sqlite.prepare("SELECT * FROM password_recovery_codes WHERE kind = 'owner'").get()!;
    expect(row.code_hash).toBe(await mark(next.code));
    expect(Date.parse(String(row.expires_at)) - Date.parse(String(row.created_at))).toBe(86400_000);
    now = new Date(String(row.created_at));
    await failed(await reset(old.code));
    expect((await reset(next.code)).status).toBe(200);
    await failed(await reset(self));
    expect((await login(fresh, "o'ne@example.com")).status).toBe(200);
  });
});

it('復旧コードは 32 種類の 25 文字。印には決まった前置きを付ける', async () => {
  for (let i = 0; i < 32; i++) {
    const code = createRecoveryCode();
    expect(format.test(code)).toBe(true);
    expect(await mark(code)).toBe(createHash('sha256').update('yuirelay-recovery|' + code.replaceAll('-', '')).digest('hex'));
  }
  for (const code of ['A'.repeat(24), 'A'.repeat(26), 'u'.repeat(25), 'あ'.repeat(25)]) expect(normalizeRecoveryCode(code)).toBeNull();
});

describe('作り直しの画面', () => {
  it('送る前に長さと一致を確かめ、コードを使うときだけ形も見る', () => {
    expect(resetProblem('short', 'short')).toContain('10〜200');
    expect(resetProblem('a'.repeat(201), password)).toContain('10〜200');
    expect(resetProblem(password, fresh)).toContain('違って');
    expect(resetProblem(password, password, '')).toContain('復旧コード');
    expect(resetProblem(password, password, createRecoveryCode())).toBeNull();
    expect(resetProblem(password, password)).toBeNull();
  });
  it('新しいパスワード 2 つとコードの欄、対応した端末だけパスキーのボタン', () => {
    const render = () => renderToStaticMarkup(createElement(PasswordReset, {
      termsUrl: '/legal.html', onBack: () => {}, onSignedIn: async () => {},
    }));
    const html = render();
    expect(html.match(/type="password"/g)).toHaveLength(2);
    expect(html.match(/autoComplete="new-password"/g)).toHaveLength(2);
    const field = html.match(/<input [^>]*id="reset-code"[^>]*>/)?.[0]?.toLowerCase();
    for (const attr of ['autocomplete="one-time-code"', 'autocapitalize="characters"', 'spellcheck="false"']) expect(field).toContain(attr);
    for (const text of ['復旧コードで作り直す', 'ログインに戻る', '/legal.html#contact']) expect(html).toContain(text);
    expect(html).not.toContain('パスキーで作り直す');
    try {
      vi.stubGlobal('window', { PublicKeyCredential: {} });
      vi.stubGlobal('navigator', { credentials: {} });
      expect(render()).toContain('パスキーで作り直す');
    } finally { vi.unstubAllGlobals(); }
    const settings = renderToStaticMarkup(createElement(RecoveryCodeSettings));
    expect(settings).toContain('autoComplete="current-password"');
    expect(settings).toContain('復旧コードを作る');
  });
});
