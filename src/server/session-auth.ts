import type { MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import type { AppEnv } from './app';
import { hashSessionToken, SESSION_COOKIE, validSessionToken } from './session';

/** ゴールと更新の窓口で、同じセッション・有効期限・ユーザーを確かめる。 */
export function sessionAuthentication(now: () => Date): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (c.get('goalUser')) return next();
    const token = getCookie(c, SESSION_COOKIE);
    if (!validSessionToken(token)) return c.json({ error: 'ログインしてください。' }, 401);
    const stores = c.get('stores');
    const session = await stores.sessions.findById(await hashSessionToken(token));
    if (!session) return c.json({ error: 'ログインしてください。' }, 401);
    if (!(Date.parse(session.expires_at) > now().getTime())) {
      await stores.sessions.delete(session.id);
      return c.json({ error: 'ログインしてください。' }, 401);
    }
    const user = await stores.users.findById(session.user_id);
    if (!user) return c.json({ error: 'ログインしてください。' }, 401);
    c.set('goalUser', { id: user.id, email: user.email });
    await next();
  };
}
