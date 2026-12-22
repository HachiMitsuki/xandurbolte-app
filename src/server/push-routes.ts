import { Hono, type Context } from 'hono';
import { isPushPlatform, pushTokenMax } from '../shared/push';
import type { AppEnv } from './app';
import { isObject, validText } from './goal-validation';
import { matchesSecret } from './line-notify';
import { fcmConfig, pushFailure, pushTick, testPush } from './push';
import { sessionAuthentication } from './session-auth';
import type { Stores } from './stores/types';

export interface PushRuntime {
  background?: (task: Promise<unknown>) => void;
  fetch?: typeof fetch;
}
type PushContext = Pick<Context<AppEnv>, 'env' | 'executionCtx'> & { get(name: 'stores'): Stores };

// Cloudflare の fetch を別のオブジェクトのメソッドとして呼ぶと Illegal invocation になるため、ここで包む。
const defaultFetch: typeof fetch = (...args) => globalThis.fetch(...args);
const options = (c: PushContext, now: string, runtime: PushRuntime) =>
  ({ stores: c.get('stores'), now, config: fcmConfig(c.env), fetch: runtime.fetch ?? defaultFetch });

export function backgroundPush(c: PushContext, now: string, runtime: PushRuntime, immediate = false) {
  const task = pushTick(options(c, now, runtime), immediate).catch(pushFailure);
  try {
    if (runtime.background) runtime.background(task);
    else c.executionCtx.waitUntil(task);
  } catch { /* 実行の文脈がない環境でも、元の窓口の返事は変えない。 */ }
}

const validToken = (value: unknown): value is string => validText(value, 1, pushTokenMax) && !/\s/u.test(value);
export function createPushRoutes(now: () => Date, runtime: PushRuntime) {
  const app = new Hono<AppEnv>();
  const timestamp = () => now().toISOString();
  app.onError((_error, c) => {
    pushFailure();
    return c.json({ error: '通知の処理を完了できませんでした。' }, 503);
  });
  app.post('/tick', async (c) => {
    const secret = c.env?.PUSH_TICK_SECRET;
    if (!secret?.trim()) return c.json({ error: '見回りの設定がありません。' }, 503);
    const bearer = /^Bearer (\S+)$/i.exec(c.req.header('Authorization') ?? '')?.[1];
    if (!bearer || !await matchesSecret(bearer, secret)) {
      c.header('WWW-Authenticate', 'Bearer');
      return c.json({ error: '合言葉を確認してください。' }, 401);
    }
    return c.json(await pushTick(options(c, timestamp(), runtime)));
  });

  app.use('*', sessionAuthentication(now));
  app.use('*', async (c, next) => {
    await next();
    if (c.res.ok) backgroundPush(c, timestamp(), runtime);
  });
  app.post('/devices', async (c) => {
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || !isPushPlatform(data.platform) || !validToken(data.token)) {
      return c.json({ error: '端末の種類と通知の宛先を確認してください。' }, 400);
    }
    const device = await c.get('stores').pushes.registerDevice(c.get('goalUser')!.id, data.platform, data.token, timestamp());
    if (!device) return c.json({ error: 'この端末の通知は、別のアカウントで受け取っています。そのアカウントでログアウトしてから、もう一度ためしてください。' }, 409);
    return c.json(device, 201);
  });
  app.post('/devices/remove', async (c) => {
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || !validToken(data.token)) return c.json({ error: '通知の宛先を確認してください。' }, 400);
    await c.get('stores').pushes.removeDevice(c.get('goalUser')!.id, data.token, timestamp());
    return c.body(null, 204);
  });
  app.get('/inbox', async (c) => {
    const limit = Number(c.req.query('limit') ?? 30);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) return c.json({ error: '件数は 1〜50 で指定してください。' }, 400);
    return c.json(await c.get('stores').pushes.listUnseen(c.get('goalUser')!.id, limit));
  });
  app.post('/seen', async (c) => {
    const data: unknown = await c.req.json().catch(() => null);
    const invalid = () => c.json({ error: '知らせの番号を 50 件まで、または依頼の ID を指定してください。' }, 400);
    if (!isObject(data)) return invalid();
    const { seqs, request_id: requestId } = data;
    if (seqs !== undefined && (!Array.isArray(seqs) || seqs.length > 50 || !seqs.every((n) => Number.isSafeInteger(n) && n > 0))) return invalid();
    if (requestId !== undefined && (!validText(requestId, 1, 200) || !requestId.trim())) return invalid();
    if (!seqs?.length && !requestId) return invalid();
    const marked = await c.get('stores').pushes.markSeen(c.get('goalUser')!.id, { seqs, requestId }, timestamp());
    return c.json({ marked });
  });
  app.get('/status', async (c) => {
    const status = await c.get('stores').pushes.status(c.get('goalUser')!.id, timestamp());
    return c.json({ configured: !!fcmConfig(c.env), ...status });
  });
  app.post('/test', async (c) => c.json(await testPush(options(c, timestamp(), runtime), c.get('goalUser')!.id)));
  return app;
}
