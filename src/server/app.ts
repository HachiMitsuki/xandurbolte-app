import { checkBody, jsonRequired } from './body-limit';
import { Hono, type MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { D1Database } from '@cloudflare/workers-types';
import type { AuthConfig, PublicUser, SessionUser } from '../shared/auth';
import { termsVersion } from '../shared/terms';
import {
  DEFAULT_SIGNUP_DAILY_LIMIT, DEFAULT_SIGNUP_IP_HOURLY_LIMIT, DEFAULT_SIGNUP_TOTAL_LIMIT,
  isSignupOpen, isTrusted, readLimit, signupIpHash,
} from './access';
import { hashPassword } from './password';
import { turnstileKeys, verifyTurnstile } from './turnstile';
import { checkPassword, loginWaitMessage } from './password-check';
import { createAccountRoutes } from './account-routes';
import { createPasswordRoutes } from './password-routes';
import { createPasswordSession, createSession, hashSessionToken, SESSION_COOKIE, SESSION_COOKIE_OPTIONS, SESSION_MAX_AGE, validSessionToken } from './session';
import { createD1Stores } from './stores/d1';
import type { SignupLimits, Stores, UserRecord, UserStore } from './stores/types';
import { parseAllowedEmails, readCredentials } from './validation';
import { createSigningRoutes } from './request-signing';
import { createPasskeyRoutes } from './passkey-routes';
import { createAdminRoutes } from './admin-routes';
import { createTermsRoutes } from './terms-routes';
import { createTutorialRoutes } from './tutorial-routes';
import { createGoalRoutes } from './goals';
import { createUpdateRoutes } from './update';
import { createMcpRoutes } from './mcp';
import { createOAuthRoutes, isOAuthRegistrationOpen } from './oauth';
import { GROK_WAIT_MS } from './grok';
import { createMachineRoutes } from './machine';
import { createMachineConnectRoutes } from './machine-connect';
import { createLineNotifyRoutes } from './line-notify';
import { createPushRoutes, type PushRuntime } from './push-routes';
import { dailyLimitMessage, logUnexpectedError } from './database-errors';
import { ensureMigrations } from './auto-migrate';
import { isObject } from './goal-validation';
import type { AiBinding } from './transcribe';
import { displayNameError, invalidInvitation, invitationTokenHash, readTeamText } from './teams';

export interface Bindings {
  DB: D1Database;
  AUTO_MIGRATE?: string;
  /** 管理者 1 人の利用者 ID。未設定・空白なら切。メールは本人の物か確かめていないので、
   * メールで決めると、同じアドレスで先に登録した人が管理者になれてしまう。 */
  ADMIN_VIEW_USER_ID?: string;
  XAI_API_KEY?: string;
  GROKBOT_WEBHOOK_URL?: string;
  GROKBOT_WEBHOOK_KEY?: string;
  GROKBOT_OWNER_USER_ID?: string;
  XAI_MODEL?: string;
  GROK_DAILY_LIMIT?: string;
  ALLOWED_EMAILS?: string;
  /** open のときだけ、だれでも登録できる（規約への同意つき）。未設定・ほかの値は今までどおり許可リストか招待だけ。 */
  SIGNUP_MODE?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  /** 1 日（直近 24 時間）に受け付ける新しい登録の数（既定 20・0 は上限なし）。 */
  SIGNUP_DAILY_LIMIT?: string;
  /** 受け付ける登録の合計（既定 200・0 は上限なし）。 */
  SIGNUP_TOTAL_LIMIT?: string;
  /** 同じ回線から 1 時間に受け付ける登録の数（既定 3・0 は上限なし）。 */
  SIGNUP_IP_HOURLY_LIMIT?: string;
  /** open のときだけ OAuth アプリの自動登録を受け付ける。既定は閉じる。 */
  OAUTH_REGISTRATION?: string;
  /** 同じ回線から 1 時間に受け付ける OAuth アプリの登録数（既定 10・0 は上限なし）。 */
  OAUTH_REGISTRATION_IP_HOURLY_LIMIT?: string;
  /** CIMD として許す client_id の一覧（カンマか空白で区切る。未設定・空白だけなら ChatGPT のみ）。 */
  OAUTH_CIMD_ALLOWED?: string;
  /** 無料の人（許可リスト外）が作れるゴールの数（既定 100・0 は上限なし。登録を開いたときだけ効く）。 */
  FREE_GOAL_LIMIT?: string;
  /** 無料の人（許可リスト外）が作れるグループの数（既定 3・0 は上限なし。登録を開いたときだけ効く）。 */
  FREE_TEAM_LIMIT?: string;
  FREE_KEY_LIMIT?: string;
  FREE_MACHINE_LIMIT?: string;
  FREE_REQUEST_HOURLY_LIMIT?: string;
  UPDATE_GITHUB_TOKEN?: string;
  UPDATE_REPO_URL?: string;
  /** 合わせる枝の名前（既定 release。先行の枝 next を受け取る本番だけ next にする）。 */
  UPDATE_BRANCH?: string;
  /** パソコンをつなぐ鍵（xbc_）の有効な分数（1〜1440 の整数・既定 30）。 */
  MACHINE_CONNECT_CODE_MINUTES?: string;
  LINE_NOTIFY_SHARED_SECRET?: string;
  FCM_SERVICE_ACCOUNT_JSON?: string;
  PUSH_TICK_SECRET?: string;
  LINE_DAI_CHANNEL_ACCESS_TOKEN?: string;
  LINE_NOTIFY_TO_USER_ID?: string;
  /** Workers AI（議事録の文字起こし）。無ければ文字起こしは 503。 */
  AI?: AiBinding;
}
export type AppEnv = { Bindings: Bindings; Variables: { stores: Stores; goalUser?: PublicUser } };
const publicUser = ({ id, email }: UserRecord): PublicUser => ({ id, email });
/** 登録・ログイン・me の応答用。trusted は持ち主が費用と鍵を預けている人かどうか。 */
const sessionUser = (env: Bindings | undefined, user: UserRecord): SessionUser => ({ ...publicUser(user), trusted: isTrusted(env, user.email),
  connect_goal_id: user.connect_goal_id ?? null, connect_goal_offered: !!user.connect_goal_offered_at,
  tutorial_step: user.tutorial_step ?? null });
const invalidCredentials = 'メールアドレスまたはパスワードが正しくありません。';

const signupLimitErrors = {
  total: { error: 'いま新しい登録は受け付けていません。', status: 403 },
  daily: { error: '今日の新しい登録の受け付けは上限に達しました。明日もう一度お試しください。', status: 429 },
  ip: { error: '短い間に登録が集中しています。1 時間ほどしてからもう一度お試しください。', status: 429 },
} as const;
/** どの登録の上限に達しているか（順番は 合計 → 1 日 → 同じ回線）。どれにも達していなければ null。 */
async function signupLimitHit(users: UserStore, limits: SignupLimits): Promise<keyof typeof signupLimitErrors | null> {
  if (limits.total > 0 && await users.countAll() >= limits.total) return 'total';
  if (limits.daily > 0 && await users.countCreatedSince(limits.dailySince) >= limits.daily) return 'daily';
  if (limits.hourly > 0 && limits.ipHash && await users.countCreatedSinceByIp(limits.ipHash, limits.hourlySince) >= limits.hourly) return 'ip';
  return null;
}

export function createApp(options: PushRuntime & { stores?: Stores; now?: () => Date; grokWaitMs?: number; grokPollMs?: number } = {}) {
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
  // 登録を閉じているときは本文も読まず、D1 の自動移行より先に断る。
  app.post('/oauth/register', async (c, next) => {
    if (!isOAuthRegistrationOpen(c.env)) {
      c.header('Cache-Control', 'no-store');
      c.header('X-Content-Type-Options', 'nosniff');
      return c.json({ error: 'access_denied', error_description: 'このサーバーは自動の登録を受け付けていません。' }, 403);
    }
    await next();
  });
  app.use('/oauth/*', migrate);
  // /oauth は人のブラウザと AI アプリが直接来る。/api の Origin・Content-Type の確かめは当てず、各窓口で確かめる。
  app.use('/oauth/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    // この2つは各窓口の送信元・形式の確認直後に大きさを測る。
    if (c.req.method !== 'POST' || !['/oauth/authorize', '/oauth/token'].includes(c.req.path)) {
      const rejected = await checkBody(c);
      if (rejected) return rejected;
    }
    c.set('stores', options.stores ?? createD1Stores(c.env.DB));
    await next();
  });

  app.use('/api/*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    const method = c.req.method;
    let requireEmpty = false;
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      const origin = c.req.header('Origin');
      if (origin !== undefined && origin !== new URL(c.req.url).origin) {
        return c.json({ error: 'この送信元からの操作は許可されていません。' }, 403);
      }
      const contentType = c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase();
      const emptyTick = method === 'POST' && c.req.path === '/api/push/tick' && !c.req.raw.body;
      if (!emptyTick && contentType !== 'application/json') {
        if (method !== 'DELETE') return jsonRequired(c);
        requireEmpty = true;
      }
    }
    const rejected = await checkBody(c, requireEmpty);
    if (rejected) return rejected;
    c.set('stores', options.stores ?? createD1Stores(c.env.DB));
    await next();
  });

  app.get('/api/auth/config', (c) => {
    const config: AuthConfig = { signup: isSignupOpen(c.env) ? 'open' : 'restricted', terms_url: '/legal.html' };
    const keys = config.signup === 'open' && turnstileKeys(c.env);
    if (keys) config.turnstile_site_key = keys.siteKey;
    return c.json(config);
  });

  app.post('/api/auth/register', async (c) => {
    const data: unknown = await c.req.json<unknown>().catch(() => null);
    const credentials = readCredentials(data);
    if (!credentials) return c.json({ error: 'メールアドレスと10〜200文字のパスワードを入力してください。' }, 400);
    // 登録を開いているサーバーだけの追加の確認。開いていなければ、以降も今までと同じ。
    const open = isSignupOpen(c.env);
    if (open && !(isObject(data) && data.accept_terms === true)) {
      return c.json({ error: '利用規約とプライバシーの案内に同意してください。' }, 400);
    }
    // 招待リンク付きの登録だけは、許可リストに無いメールでも通す。招待が無ければ今までどおり。
    const invite = isObject(data) && data.invite !== undefined && data.invite !== null ? data.invite : undefined;
    const displayName = invite === undefined ? null : readTeamText((data as Record<string, unknown>).display_name);
    if (invite !== undefined && (typeof invite !== 'string' || !displayName)) return c.json(displayNameError, 400);
    const stores = c.get('stores');
    const inviteHash = typeof invite === 'string' ? await invitationTokenHash(invite) : null;
    if (typeof invite === 'string' && (!inviteHash || !await stores.teams.findUsableInvitation(inviteHash, now().toISOString()))) {
      return c.json(invalidInvitation, 404);
    }
    if (invite === undefined && !open && !parseAllowedEmails(c.env.ALLOWED_EMAILS).has(credentials.email)) {
      return c.json({ error: 'このメールアドレスでの登録は許可されていません。' }, 403);
    }
    const timestamp = now();
    const ip = open ? c.req.header('CF-Connecting-IP')?.trim() : undefined;
    const ipHash = ip ? await signupIpHash(ip, timestamp) : null;
    // 上限は、許可リストのメールの人には掛けない。順番は 合計 → 1 日 → 同じ回線。
    // ここで先に数えるのは、上限に達しているときにパスワードの処理（重い）をしないため。
    // 上限を本当に守るのは、ユーザーを作る 1 回の書き込み（数えることと足すことが 1 つ）。
    const limits: SignupLimits | null = open && !parseAllowedEmails(c.env.ALLOWED_EMAILS).has(credentials.email) ? {
      total: readLimit(c.env.SIGNUP_TOTAL_LIMIT, DEFAULT_SIGNUP_TOTAL_LIMIT),
      daily: readLimit(c.env.SIGNUP_DAILY_LIMIT, DEFAULT_SIGNUP_DAILY_LIMIT),
      dailySince: new Date(timestamp.getTime() - 24 * 3600_000).toISOString(),
      hourly: readLimit(c.env.SIGNUP_IP_HOURLY_LIMIT, DEFAULT_SIGNUP_IP_HOURLY_LIMIT),
      hourlySince: new Date(timestamp.getTime() - 3600_000).toISOString(),
      ipHash,
    } : null;
    const limitResponse = async () => {
      const hit = limits ? await signupLimitHit(stores.users, limits) : null;
      return hit ? c.json({ error: signupLimitErrors[hit].error }, signupLimitErrors[hit].status) : null;
    };
    const early = await limitResponse();
    if (early) return early;
    // 一度しか使えないので、入力・招待・上限を確かめてから送る。
    const keys = open && turnstileKeys(c.env);
    if (keys) {
      const result = await verifyTurnstile({
        secretKey: keys.secretKey, token: isObject(data) ? data.turnstile_token : undefined,
        ip, hostname: new URL(c.req.url).hostname, fetch: options.fetch ?? fetch,
      });
      if (result === 'rejected') return c.json({ error: '人間かどうかの確かめが済んでいないか、期限が切れました。もう一度確かめてから登録してください。' }, 403);
      if (result === 'unavailable') return c.json({ error: '人間かどうかの確かめが、いまできません。少し待ってからもう一度お試しください。' }, 503);
    }
    const password = await hashPassword(credentials.password);
    const user: UserRecord = {
      id: crypto.randomUUID(), email: credentials.email, password_hash: password.hash,
      password_salt: password.salt, password_iterations: password.iterations, created_at: timestamp.toISOString(), tutorial_step: 1,
      ...(open ? { signup_ip_hash: ipHash, terms_accepted_at: timestamp.toISOString() } : {}),
    };
    const duplicate = { error: 'このメールアドレスはすでに登録されています。' };
    if (inviteHash && displayName) {
      // ユーザー作成・招待の消費・メンバー追加は1回のbatch。重複メールと上限では招待を消費しない。
      const registered = await stores.teams.registerWithInvitation(user, inviteHash, displayName, user.created_at, limits);
      if (registered !== 'created') {
        // 作れなかった理由は、上限 → 重複 → 招待の順に決める（先に数えたときと同じ順）。
        const limited = await limitResponse();
        if (limited) return limited;
        return registered === 'duplicate' ? c.json(duplicate, 409) : c.json(invalidInvitation, 404);
      }
    } else if (!await stores.users.create(user, limits)) return await limitResponse() ?? c.json(duplicate, 409);
    // 古い画面での登録には、今の版への同意を付けない。記録できなかったときもログイン後に知らせる。
    if (open && isObject(data) && data.terms_version === termsVersion) {
      try { await stores.terms.consent(user.id, termsVersion, user.created_at, 'signup'); }
      catch { logUnexpectedError(new Error('Signup consent could not be saved')); }
    }
    const token = await createSession(stores.sessions, user.id, now());
    setCookie(c, SESSION_COOKIE, token, { ...SESSION_COOKIE_OPTIONS, maxAge: SESSION_MAX_AGE });
    return c.json({ user: sessionUser(c.env, user) }, 201);
  });

  app.post('/api/auth/login', async (c) => {
    const credentials = readCredentials(await c.req.json<unknown>().catch(() => null));
    if (!credentials) return c.json({ error: 'メールアドレスと10〜200文字のパスワードを入力してください。' }, 400);
    const stores = c.get('stores');
    const user = await stores.users.findByEmail(credentials.email);
    const checked = await checkPassword(c, now(), { email: credentials.email }, user, credentials.password);
    if (typeof checked === 'number') return c.json({ error: loginWaitMessage(checked) }, 429, { 'Retry-After': String(checked) });
    const token = user && checked === 'ok' ? await createPasswordSession(stores.sessions, user, now()) : null;
    if (!user || !token) return c.json({ error: invalidCredentials }, 401);
    setCookie(c, SESSION_COOKIE, token, { ...SESSION_COOKIE_OPTIONS, maxAge: SESSION_MAX_AGE });
    return c.json({ user: sessionUser(c.env, user) });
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
    return c.json({ user: sessionUser(c.env, user) });
  });

  // Keep the common API checks, then handle this Bearer-only route before session routes.
  app.route('/api/notify', createLineNotifyRoutes(now, options.fetch ?? fetch));
  app.route('/api/push', createPushRoutes(now, options));
  app.route('/api/update', createUpdateRoutes(now, options.fetch ?? fetch));
  app.route('/api', createSigningRoutes(now));
  app.route('/api', createPasskeyRoutes(now, sessionUser));
  app.route('/api', createAccountRoutes(now));
  app.route('/api', createPasswordRoutes(now, sessionUser));
  app.route('/api', createAdminRoutes(now));
  app.route('/api', createTermsRoutes(now));
  app.route('/api', createTutorialRoutes(now));
  app.route('/api', createGoalRoutes(now, options));
  app.route('/api/machine', createMachineRoutes(now, options));
  // ログインも鍵も要らない（つなぐ鍵がその代わり）。/api/machine/* の鍵の確かめの外に置く。
  app.route('/api/machine-connect', createMachineConnectRoutes(now));
  app.route('/', createMcpRoutes(now, options.stores, {
    fetch: options.fetch ?? ((...args) => globalThis.fetch(...args)), grokWaitMs: options.grokWaitMs ?? GROK_WAIT_MS,
    grokPollMs: options.grokPollMs, background: options.background,
  }));
  app.route('/', createOAuthRoutes(now, options.fetch ?? ((...args) => globalThis.fetch(...args))));
  app.notFound((c) => c.json({ error: '指定された窓口が見つかりません。' }, 404));
  app.onError((error, c) => {
    logUnexpectedError(error);
    const limit = dailyLimitMessage(error);
    return c.json({ error: limit ?? '処理に失敗しました。しばらくしてからもう一度お試しください。' }, limit ? 503 : 500);
  });
  return app;
}
