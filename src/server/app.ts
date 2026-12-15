import { Hono, type MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { D1Database } from '@cloudflare/workers-types';
import type { PublicUser } from '../shared/auth';
import { hashPassword, PASSWORD_ITERATIONS, verifyPassword } from './password';
import { createSession, hashSessionToken, SESSION_COOKIE, SESSION_COOKIE_OPTIONS, SESSION_MAX_AGE, validSessionToken } from './session';
import { createD1Stores } from './stores/d1';
import type { Stores, UserRecord } from './stores/types';
import { parseAllowedEmails, readCredentials } from './validation';
import { createGoalRoutes } from './goals';
import { createUpdateRoutes } from './update';
import { createMcpRoutes } from './mcp';
import { GROK_WAIT_MS } from './grok';
import { createMachineRoutes } from './machine';
import { createLineNotifyRoutes } from './line-notify';
import { dailyLimitMessage, logUnexpectedError } from './database-errors';
import { ensureMigrations } from './auto-migrate';
import { isObject } from './goal-validation';
import type { AiBinding } from './transcribe';
import { displayNameError, invalidInvitation, invitationTokenHash, readTeamText } from './teams';

export interface Bindings {
  DB: D1Database;
  AUTO_MIGRATE?: string;
  XAI_API_KEY?: string;
  GROKBOT_WEBHOOK_URL?: string;
  GROKBOT_WEBHOOK_KEY?: string;
  GROKBOT_OWNER_USER_ID?: string;
  XAI_MODEL?: string;
  GROK_DAILY_LIMIT?: string;
  ALLOWED_EMAILS?: string;
  UPDATE_GITHUB_TOKEN?: string;
  UPDATE_REPO_URL?: string;
  /** 合わせる枝の名前（既定 release。先行の枝 next を受け取る本番だけ next にする）。 */
  UPDATE_BRANCH?: string;
  LINE_NOTIFY_SHARED_SECRET?: string;
  LINE_DAI_CHANNEL_ACCESS_TOKEN?: string;
  LINE_NOTIFY_TO_USER_ID?: string;
  /** Workers AI（議事録の文字起こし）。無ければ文字起こしは 503。 */
  AI?: AiBinding;
}
export type AppEnv = { Bindings: Bindings; Variables: { stores: Stores; goalUser?: PublicUser } };
const publicUser = ({ id, email }: UserRecord): PublicUser => ({ id, email });
const invalidCredentials = 'メールアドレスまたはパスワードが正しくありません。';

export function createApp(options: { stores?: Stores; now?: () => Date; fetch?: typeof fetch; grokWaitMs?: number; grokPollMs?: number } = {}) {
  const app = new Hono<AppEnv>();
  const now = options.now ?? (() => new Date());

  const migrate: MiddlewareHandler<AppEnv> = async (c, next) => {
    if (!options.stores) {
      if (!c.env.DB) {
        c.header('Cache-Control', 'no-store');
        c.header('X-Content-Type-Options', 'nosniff');
        return c.json({ error: 'データベースがつながっていません。Cloudflare の設定で D1 を「DB」の名前でつなぎ、もう一度公開してください（SETUP.md）。' }, 503);
      }
      try {
        await ensureMigrations(c.env);
      } catch {
        // D1 errors can include SQL or stored values; log only a fixed diagnostic.
        logUnexpectedError(new Error('Automatic database migration failed'));
        c.header('Cache-Control', 'no-store');
        c.header('X-Content-Type-Options', 'nosniff');
        return c.json({ error: '表の更新に失敗しました。しばらくしてからもう一度お試しください。' }, 503);
      }
    }
    await next();
  };
  app.use('/api/*', migrate);
  app.use('/mcp', migrate);

  app.use('/api/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(c.req.method)) {
      const origin = c.req.header('Origin');
      if (origin !== undefined && origin !== new URL(c.req.url).origin) {
        return c.json({ error: 'この送信元からの操作は許可されていません。' }, 403);
      }
      const contentType = c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase();
      const needsJson = c.req.method !== 'DELETE' || (await c.req.text()).length > 0;
      if (needsJson && contentType !== 'application/json') {
        return c.json({ error: 'Content-Type に application/json を指定してください。' }, 415);
      }
    }
    c.set('stores', options.stores ?? createD1Stores(c.env.DB));
    await next();
  });

  app.post('/api/auth/register', async (c) => {
    const data: unknown = await c.req.json<unknown>().catch(() => null);
    const credentials = readCredentials(data);
    if (!credentials) return c.json({ error: 'メールアドレスと10〜200文字のパスワードを入力してください。' }, 400);
    // 招待リンク付きの登録だけは、許可リストに無いメールでも通す。招待が無ければ今までどおり。
    const invite = isObject(data) && data.invite !== undefined && data.invite !== null ? data.invite : undefined;
    const displayName = invite === undefined ? null : readTeamText((data as Record<string, unknown>).display_name);
    if (invite !== undefined && (typeof invite !== 'string' || !displayName)) return c.json(displayNameError, 400);
    const stores = c.get('stores');
    const inviteHash = typeof invite === 'string' ? await invitationTokenHash(invite) : null;
    if (typeof invite === 'string' && (!inviteHash || !await stores.teams.findUsableInvitation(inviteHash, now().toISOString()))) {
      return c.json(invalidInvitation, 404);
    }
    if (invite === undefined && !parseAllowedEmails(c.env.ALLOWED_EMAILS).has(credentials.email)) {
      return c.json({ error: 'このメールアドレスでの登録は許可されていません。' }, 403);
    }
    const password = await hashPassword(credentials.password);
    const user: UserRecord = {
      id: crypto.randomUUID(), email: credentials.email, password_hash: password.hash,
      password_salt: password.salt, password_iterations: password.iterations, created_at: now().toISOString(),
    };
    const duplicate = { error: 'このメールアドレスはすでに登録されています。' };
    if (inviteHash && displayName) {
      // ユーザー作成・招待の消費・メンバー追加は1回のbatch。重複メールでは招待を消費しない。
      const registered = await stores.teams.registerWithInvitation(user, inviteHash, displayName, user.created_at);
      if (registered === 'duplicate') return c.json(duplicate, 409);
      if (registered === 'invalid') return c.json(invalidInvitation, 404);
    } else if (!await stores.users.create(user)) return c.json(duplicate, 409);
    const token = await createSession(stores.sessions, user.id, now());
    setCookie(c, SESSION_COOKIE, token, { ...SESSION_COOKIE_OPTIONS, maxAge: SESSION_MAX_AGE });
    return c.json({ user: publicUser(user) }, 201);
  });

  app.post('/api/auth/login', async (c) => {
    const credentials = readCredentials(await c.req.json<unknown>().catch(() => null));
    if (!credentials) return c.json({ error: 'メールアドレスと10〜200文字のパスワードを入力してください。' }, 400);
    const stores = c.get('stores');
    const user = await stores.users.findByEmail(credentials.email);
    // 存在しないメールも同じ回数の PBKDF2 を通す。これは認証用の秘密値ではない。
    const matches = await verifyPassword(credentials.password, {
      hash: user?.password_hash ?? '0'.repeat(64), salt: user?.password_salt ?? '0'.repeat(32),
      iterations: user?.password_iterations ?? PASSWORD_ITERATIONS,
    });
    if (!user || !matches) return c.json({ error: invalidCredentials }, 401);
    const token = await createSession(stores.sessions, user.id, now());
    setCookie(c, SESSION_COOKIE, token, { ...SESSION_COOKIE_OPTIONS, maxAge: SESSION_MAX_AGE });
    return c.json({ user: publicUser(user) });
  });

  app.post('/api/auth/logout', async (c) => {
    const token = getCookie(c, SESSION_COOKIE);
    if (validSessionToken(token)) await c.get('stores').sessions.delete(await hashSessionToken(token));
    deleteCookie(c, SESSION_COOKIE, SESSION_COOKIE_OPTIONS);
    return c.body(null, 204);
  });

  app.get('/api/auth/me', async (c) => {
    const unauthorized = () => {
      deleteCookie(c, SESSION_COOKIE, SESSION_COOKIE_OPTIONS);
      return c.json({ error: 'ログインしてください。' }, 401);
    };
    const token = getCookie(c, SESSION_COOKIE);
    if (!validSessionToken(token)) return unauthorized();
    const stores = c.get('stores');
    const session = await stores.sessions.findById(await hashSessionToken(token));
    if (!session) return unauthorized();
    if (!(Date.parse(session.expires_at) > now().getTime())) {
      await stores.sessions.delete(session.id);
      return unauthorized();
    }
    const user = await stores.users.findById(session.user_id);
    if (!user) return unauthorized();
    return c.json({ user: publicUser(user) });
  });

  // Keep the common API checks, then handle this Bearer-only route before session routes.
  app.route('/api/notify', createLineNotifyRoutes(now, options.fetch ?? fetch));
  app.route('/api/update', createUpdateRoutes(now, options.fetch ?? fetch));
  app.route('/api', createGoalRoutes(now));
  app.route('/api/machine', createMachineRoutes(now));
  app.route('/', createMcpRoutes(now, options.stores, {
    fetch: options.fetch ?? ((...args) => globalThis.fetch(...args)), grokWaitMs: options.grokWaitMs ?? GROK_WAIT_MS,
    grokPollMs: options.grokPollMs,
  }));
  app.notFound((c) => c.json({ error: '指定された窓口が見つかりません。' }, 404));
  app.onError((error, c) => {
    logUnexpectedError(error);
    const limit = dailyLimitMessage(error);
    return c.json({ error: limit ?? '処理に失敗しました。しばらくしてからもう一度お試しください。' }, limit ? 503 : 500);
  });
  return app;
}
