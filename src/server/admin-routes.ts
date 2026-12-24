import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import type { AdminGoal, AdminPage, AdminRequest, AdminUser, AdminUserState, AdminViewLog } from '../shared/admin';
import { termsDateText, termsInEffect, termsVersion } from '../shared/terms';
import { adminViewUserId } from './access';
import type { AppEnv } from './app';
import { checkChallenge, createChallenge } from './passkey';
import { assertionFields, assertionOptions, readBody, verifyPasskey } from './passkey-routes';
import { checkPassword, waitMessage } from './password-check';
import { hashSessionToken, SESSION_COOKIE } from './session';
import { sessionAuthentication } from './session-auth';

const ADMIN_VIEW_MS = 15 * 60_000;
const invalidBody = { error: '送られた内容が正しくありません。' };
const isAdmin = (c: Context<AppEnv>) => adminViewUserId(c.env) === c.get('goalUser')!.id;
const stateOf = (consent: string | null, active: boolean): AdminUserState =>
  consent === null ? 'unnotified' : active ? 'viewable' : 'waiting';
const page = <T>(rows: T[], size: number): AdminPage<T> => ({ items: rows.slice(0, size), more: rows.length > size });
function offsetOf(c: Context<AppEnv>) {
  const values = new URL(c.req.url).searchParams.getAll('offset');
  if (!values.length) return 0;
  const value = values[0] ?? '';
  return values.length === 1 && /^\d+$/.test(value) && Number(value) <= 100000 ? Number(value) : null;
}

function log(c: Context<AppEnv>, time: Date, what: AdminViewLog['what'], target_user_id: string | null = null, item_ids: string[] = []) {
  return c.get('stores').adminViews.log({ admin_user_id: c.get('goalUser')!.id, target_user_id, what, item_ids, viewed_at: time.toISOString() });
}

// ログインが替わると、同じ管理者でも前の印では開けない。
async function signing(c: Context<AppEnv>) {
  const sessionId = await hashSessionToken(getCookie(c, SESSION_COOKIE)!);
  return { secret: await c.get('stores').passkeys.secret(), purpose: `admin-view:${sessionId}`, rpId: new URL(c.req.url).hostname };
}

async function unlock(c: Context<AppEnv>, time: Date) {
  const { secret, purpose, rpId } = await signing(c);
  const token = await createChallenge(secret, purpose, rpId, time, ADMIN_VIEW_MS);
  await log(c, time, 'unlock');
  return c.json({ token, expires_at: new Date(time.getTime() + ADMIN_VIEW_MS).toISOString() });
}

export function createAdminRoutes(now: () => Date) {
  const app = new Hono<AppEnv>();
  const authenticate = sessionAuthentication(now);
  const session: MiddlewareHandler<AppEnv> = async (c, next) => {
    if (c.req.header('Authorization') !== undefined) return c.json({ error: 'ログインした画面から操作してください。' }, 401);
    // 書き込みの送り元は全体の確かめ（app.ts）が見る。ここでは読むだけの窓口でも、別のページからは断る。
    const origin = c.req.header('Origin');
    if (origin !== undefined && origin !== new URL(c.req.url).origin) {
      return c.json({ error: 'この送信元からの操作は許可されていません。' }, 403);
    }
    return authenticate(c, next);
  };
  app.all('/admin', session, (c) => c.notFound());
  app.use('/admin/*', session);
  app.get('/admin/status', (c) => c.req.method === 'GET' ? c.json({ admin: isAdmin(c) }) : c.notFound());
  app.use('/admin/*', async (c, next) => {
    if (!isAdmin(c)) return c.notFound();
    await next();
  });

  app.post('/admin/unlock', async (c) => {
    const data = await readBody(c, ['password']);
    if (!data || typeof data.password !== 'string') return c.json(invalidBody, 400);
    const userId = c.get('goalUser')!.id;
    const user = await c.get('stores').users.findById(userId);
    const checked = user && data.password.length <= 200 ? await checkPassword(c, now(), { userId }, user, data.password) : 'wrong';
    if (typeof checked === 'number') return c.json({ error: waitMessage(checked) }, 429, { 'Retry-After': String(checked) });
    if (checked !== 'ok') return c.json({ error: 'パスワードが正しくありません。' }, 403);
    return unlock(c, now());
  });
  app.post('/admin/unlock/options', async (c) => {
    if (!await readBody(c, [])) return c.json(invalidBody, 400);
    return c.json(await assertionOptions(c, now, 'admin'));
  });
  app.post('/admin/unlock/passkey', async (c) => {
    const data = await readBody(c, assertionFields);
    if (!data) return c.json(invalidBody, 400);
    const verified = await verifyPasskey(c, now, 'admin', data);
    if (!verified || verified.user.id !== c.get('goalUser')!.id) return c.json({ error: 'このパスキーでは開けませんでした。' }, 403);
    return unlock(c, now());
  });

  const unlocked: MiddlewareHandler<AppEnv> = async (c, next) => {
    if (c.req.method !== 'GET') return c.notFound();
    const { secret, purpose, rpId } = await signing(c);
    if (!await checkChallenge(secret, purpose, rpId, c.req.header('X-Admin-View'), now())) {
      return c.json({ error: '確かめてから時間がたちました。もう一度、本人確認をしてください。', unlock: true }, 403);
    }
    await next();
  };
  app.get('/admin/users', unlocked, async (c) => {
    const offset = offsetOf(c);
    if (offset === null) return c.json(invalidBody, 400);
    const time = now(), in_effect = termsInEffect(time);
    await log(c, time, 'users');
    const rows = await c.get('stores').adminViews.listUsers({
      excludeId: c.get('goalUser')!.id, version: termsVersion, activity: in_effect, limit: 51, offset,
    });
    const users = rows.map<AdminUser>(({ id, email, created_at, consented_at, last_goal_at }) => {
      const state = stateOf(consented_at, in_effect);
      return { id, email, created_at, state, last_goal_at: state === 'viewable' ? last_goal_at : null };
    });
    return c.json({ terms_date: termsDateText, in_effect, page: page(users, 50) });
  });
  for (const what of ['goals', 'requests'] as const) {
    app.get(`/admin/users/:id/${what}`, unlocked, async (c) => {
      const offset = offsetOf(c);
      if (offset === null) return c.json(invalidBody, 400);
      const views = c.get('stores').adminViews, id = c.req.param('id')!;
      const user = id === c.get('goalUser')!.id ? null : await views.findUser(id, termsVersion);
      if (!user) return c.json({ error: '使用者が見つかりません。' }, 404);
      const time = now();
      if (stateOf(user.consented_at, termsInEffect(time)) !== 'viewable') {
        return c.json({ error: 'この人の中身は、規約の知らせに同意し、改定日を過ぎるまで出せません。' }, 403);
      }
      const shown = page<AdminGoal | AdminRequest>(what === 'goals'
        ? await views.listGoals(id, 21, offset) : await views.listRequests(id, 21, offset), 20);
      // 返す前に、どのゴールや依頼を出すかを残す。記録できなければここで止まり、中身は返らない。
      await log(c, time, what, id, shown.items.map((item) => item.id));
      return c.json(shown);
    });
  }
  app.get('/admin/logs', unlocked, async (c) => c.json({ logs: await c.get('stores').adminViews.listLogs(100) }));
  app.all('/admin/*', (c) => c.notFound());
  return app;
}
