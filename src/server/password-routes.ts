import { Hono } from 'hono';
import { setCookie } from 'hono/cookie';
import type { AppEnv } from './app';
import { hashPassword } from './password';
import { checkPassword, waitMessage } from './password-check';
import { readBody } from './passkey-routes';
import { newSession, SESSION_COOKIE, SESSION_COOKIE_OPTIONS, SESSION_MAX_AGE } from './session';
import { sessionAuthentication } from './session-auth';

/** ログインした画面からのパスワード変更。忘れたときの作り直しではない（メールを送る仕組みが無いため）。 */
export function createPasswordRoutes(now: () => Date) {
  const app = new Hono<AppEnv>();
  const authenticate = sessionAuthentication(now);
  app.use('/auth/password', async (c, next) => {
    if (c.req.header('Authorization')) return c.json({ error: 'ログインした画面から操作してください。' }, 401);
    return authenticate(c, next);
  });
  app.post('/auth/password', async (c) => {
    const data = await readBody(c, ['current', 'password']);
    if (!data || typeof data.current !== 'string' || typeof data.password !== 'string') return c.json({ error: '送られた内容が正しくありません。' }, 400);
    const { current, password } = data as { current: string; password: string };
    if (password.length < 10 || password.length > 200) return c.json({ error: '新しいパスワードは 10〜200 文字で入力してください。' }, 400);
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
      return c.json({ error: 'ほかの画面でパスワードが変わりました。画面を開き直して、新しいパスワードでログインしてください。' }, 409);
    }
    setCookie(c, SESSION_COOKIE, token, { ...SESSION_COOKIE_OPTIONS, maxAge: SESSION_MAX_AGE });
    return c.json({ changed: true });
  });
  return app;
}
