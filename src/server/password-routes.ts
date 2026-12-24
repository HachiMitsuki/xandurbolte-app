import { Hono, type Context } from 'hono';
import { setCookie } from 'hono/cookie';
import type { SessionUser } from '../shared/auth';
import { createRecoveryCode, hashRecoveryCode, normalizeRecoveryCode } from '../shared/recovery-code';
import type { AppEnv, Bindings } from './app';
import type { UserRecord } from './stores/types';
import { logUnexpectedError } from './database-errors';
import { hashPassword } from './password';
import { checkPassword, reserveAttempt, waitMessage } from './password-check';
import { assertionFields, assertionOptions, readBody, verifyPasskey } from './passkey-routes';
import { newSession, SESSION_COOKIE, SESSION_COOKIE_OPTIONS, SESSION_MAX_AGE } from './session';
import { sessionAuthentication } from './session-auth';

const invalidBody = { error: '送られた内容が正しくありません。' };
const invalidPassword = { error: '新しいパスワードは 10〜200 文字で入力してください。' };
const invalidCode = { error: '復旧コードが正しくないか、もう使えません。' };
const conflict = { error: 'ほかの画面でパスワードが変わりました。画面を開き直して、新しいパスワードでログインしてください。' };

/** ログインした画面からの変更と復旧コードの用意、忘れたときのコード・パスキーでの作り直し。 */
export function createPasswordRoutes(now: () => Date, sessionUser: (env: Bindings | undefined, user: UserRecord) => SessionUser) {
  const app = new Hono<AppEnv>();
  const authenticate = sessionAuthentication(now);
  for (const path of ['/auth/password', '/auth/password/recovery-code']) {
    app.use(path, async (c, next) => {
      if (c.req.header('Authorization') !== undefined) return c.json({ error: 'ログインした画面から操作してください。' }, 401);
      return authenticate(c, next);
    });
  }
  app.post('/auth/password', async (c) => {
    const data = await readBody(c, ['current', 'password']);
    if (!data || typeof data.current !== 'string' || typeof data.password !== 'string') return c.json(invalidBody, 400);
    const { current, password } = data as { current: string; password: string };
    if (password.length < 10 || password.length > 200) return c.json(invalidPassword, 400);
    if (password === current) return c.json({ error: '今と違うパスワードを入力してください。' }, 400);
    const stores = c.get('stores'), { id } = c.get('goalUser')!, time = now();
    const user = await stores.users.findById(id);
    // 401 はログインが切れた意味に取られるので、パスワード違いは 403。長すぎる物は登録できないので、確かめずに断る。
    const checked = user && current.length <= 200 ? await checkPassword(c, time, { userId: id }, user, current) : 'wrong';
    if (typeof checked === 'number') return c.json({ error: waitMessage(checked) }, 429, { 'Retry-After': String(checked) });
    if (!user || checked !== 'ok') return c.json({ error: '今のパスワードが正しくありません。' }, 403);
    // ログインは全部切る（盗まれたログインも切れる）。この画面だけ、新しいログインに替える。
    const { token, session } = await newSession(id, time);
    if (!await stores.users.changePassword(user.password_hash, await hashPassword(password), session)) {
      return c.json(conflict, 409);
    }
    setCookie(c, SESSION_COOKIE, token, { ...SESSION_COOKIE_OPTIONS, maxAge: SESSION_MAX_AGE });
    return c.json({ changed: true });
  });

  app.get('/auth/password/recovery-code', async (c) => {
    const origin = c.req.header('Origin');
    if (origin !== undefined && origin !== new URL(c.req.url).origin) return c.json({ error: 'この送信元からの操作は許可されていません。' }, 403);
    return c.json({ created_at: await c.get('stores').users.recoveryCreatedAt(c.get('goalUser')!.id) });
  });

  app.post('/auth/password/recovery-code', async (c) => {
    const data = await readBody(c, ['password']);
    if (!data || typeof data.password !== 'string') return c.json(invalidBody, 400);
    const { users } = c.get('stores'), { id } = c.get('goalUser')!;
    const user = await users.findById(id);
    const checked = user && data.password.length <= 200 ? await checkPassword(c, now(), { userId: id }, user, data.password) : 'wrong';
    if (typeof checked === 'number') return c.json({ error: waitMessage(checked) }, 429, { 'Retry-After': String(checked) });
    if (!user || checked !== 'ok') return c.json({ error: '今のパスワードが正しくありません。' }, 403);
    const code = createRecoveryCode(), created_at = now().toISOString();
    const code_hash = await hashRecoveryCode(normalizeRecoveryCode(code)!);
    if (!await users.saveRecoveryCode(user.password_hash, { user_id: id, kind: 'self', code_hash, created_at, expires_at: null })) {
      return c.json(conflict, 409);
    }
    return c.json({ code, created_at }, 201);
  });

  async function reset(c: Context<AppEnv>, user: UserRecord, password: string, code?: { hash: string; clear: () => Promise<void> }) {
    const next = await hashPassword(password);
    const { token, session } = await newSession(user.id, now());
    const condition = code && { codeHash: code.hash, now: now().toISOString() };
    if (!await c.get('stores').users.changePassword(user.password_hash, next, session, condition)) {
      return code ? c.json(invalidCode, 401) : c.json(conflict, 409);
    }
    // 替わったあとは、回数を戻せなくても新しいログインを渡す。
    if (code) await code.clear().catch(() => logUnexpectedError(new Error('Could not clear recovery attempts')));
    setCookie(c, SESSION_COOKIE, token, { ...SESSION_COOKIE_OPTIONS, maxAge: SESSION_MAX_AGE });
    return c.json({ user: sessionUser(c.env, user) });
  }

  app.post('/auth/password/reset', async (c) => {
    const data = await readBody(c, ['code', 'password']);
    if (!data || typeof data.password !== 'string' || typeof data.code !== 'string') return c.json(invalidBody, 400);
    if (data.password.length < 10 || data.password.length > 200) return c.json(invalidPassword, 400);
    const clear = await reserveAttempt(c, now(), 'recovery');
    if (typeof clear === 'number') return c.json({ error: waitMessage(clear, '復旧コード') }, 429, { 'Retry-After': String(clear) });
    const normalized = normalizeRecoveryCode(data.code);
    if (!normalized) return c.json(invalidCode, 401);
    const hash = await hashRecoveryCode(normalized);
    const user = await c.get('stores').users.findByRecoveryCode(hash, now().toISOString());
    if (!user) return c.json(invalidCode, 401);
    return reset(c, user, data.password, { hash, clear });
  });

  app.post('/auth/password/reset-passkey/options', async (c) => {
    if (!await readBody(c, [])) return c.json(invalidBody, 400);
    return c.json(await assertionOptions(c, now, 'reset'));
  });

  app.post('/auth/password/reset-passkey', async (c) => {
    const data = await readBody(c, ['password', ...assertionFields]);
    if (!data || typeof data.password !== 'string') return c.json(invalidBody, 400);
    if (data.password.length < 10 || data.password.length > 200) return c.json(invalidPassword, 400);
    const verified = await verifyPasskey(c, now, 'reset', data);
    if (!verified) return c.json({ error: 'このパスキーでは確かめられませんでした。' }, 401);
    return reset(c, verified.user, data.password);
  });
  return app;
}
