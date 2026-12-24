import { Hono } from 'hono';
import { deleteCookie } from 'hono/cookie';
import type { AppEnv } from './app';
import { readBody } from './passkey-routes';
import { checkPassword, waitMessage } from './password-check';
import { SESSION_COOKIE, SESSION_COOKIE_OPTIONS } from './session';
import { sessionAuthentication } from './session-auth';
import { normalizeEmail } from './validation';

export function createAccountRoutes(now: () => Date) {
  const app = new Hono<AppEnv>();
  const authenticate = sessionAuthentication(now);
  app.use('/account/*', async (c, next) => {
    if (c.req.header('Authorization') !== undefined) return c.json({ error: 'ログインした画面から操作してください。' }, 401);
    return authenticate(c, next);
  });
  app.get('/account/deletion', async c => {
    const origin = c.req.header('Origin');
    if (origin !== undefined && origin !== new URL(c.req.url).origin) return c.json({ error: 'この送信元からの操作は許可されていません。' }, 403);
    return c.json(await c.get('stores').users.deletionInfo(c.get('goalUser')!.id));
  });
  app.post('/account/delete', async c => {
    const data = await readBody(c, ['password', 'confirm']);
    if (!data || typeof data.password !== 'string' || typeof data.confirm !== 'string') {
      return c.json({ error: '送られた内容が正しくありません。' }, 400);
    }
    const { users } = c.get('stores'), { id, email } = c.get('goalUser')!;
    if (normalizeEmail(data.confirm) !== normalizeEmail(email)) return c.json({ error: '確かめのメールアドレスが違います。' }, 400);
    const user = await users.findById(id), time = now();
    const checked = user && data.password.length <= 200 ? await checkPassword(c, time, { userId: id }, user, data.password) : 'wrong';
    if (typeof checked === 'number') return c.json({ error: waitMessage(checked) }, 429, { 'Retry-After': String(checked) });
    if (!user || checked !== 'ok') return c.json({ error: '今のパスワードが正しくありません。' }, 403);
    const result = await users.deleteAccount(id, user.password_hash, time.toISOString());
    if (result === 'blocked') {
      const { blocking_teams } = await users.deletionInfo(id);
      return c.json({ error: 'ほかの人がいるグループの管理者があなただけです。グループの設定で、ほかの人を管理者にするか、グループを消してから、もう一度お試しください。', blocking_teams }, 409);
    }
    if (result === 'conflict') return c.json({ error: 'アカウントの状態が変わりました。もう一度ログインしてください。' }, 409);
    deleteCookie(c, SESSION_COOKIE, SESSION_COOKIE_OPTIONS);
    return c.body(null, 204);
  });
  return app;
}
