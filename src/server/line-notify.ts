import { Hono } from 'hono';
import type { AppEnv } from './app';
import { isObject } from './goal-validation';
import type { LineNotificationKind, LineNotificationStore } from './stores/types';

const limitNotice = '（DAI の通知が 1 時間に 20 通を超えたので、ここから 1 時間は LINE に送りません。Discord の「公式line」を見てください）';

export async function matchesSecret(received: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([received, expected].map(async (value) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)))));
  // SHA-256 always returns 32 bytes. Compare every byte without an early return.
  let difference = 0;
  for (let i = 0; i < 32; i++) difference |= left![i]! ^ right![i]!;
  return difference === 0;
}

async function push(fetchLine: typeof fetch, token: string, to: string, text: string):
  Promise<{ status: 'sent' | 'failed'; line_status: number | null }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<Response>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error('LINE timeout')); }, 10_000);
    });
    const response = await Promise.race([fetchLine('https://api.line.me/v2/bot/message/push', {
      method: 'POST', redirect: 'manual', signal: controller.signal,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Line-Retry-Key': crypto.randomUUID() },
      body: JSON.stringify({ to, messages: [{ type: 'text', text }] }),
    }), timeout]);
    return { status: response.ok ? 'sent' : 'failed', line_status: response.status };
  } catch (error) {
    // Never log the exception message, stack, or LINE response body: they may contain secrets.
    const error_name = error instanceof Error ? error.name : 'unknown';
    console.error({ status: 'failed', line_status: null, error_name });
    return { status: 'failed', line_status: null };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function createLineNotifyRoutes(now: () => Date, fetchLine: typeof fetch) {
  const app = new Hono<AppEnv>();
  // Store failures also bypass the general error logger, which accepts free-form messages.
  app.onError((_error, c) => {
    console.error({ status: 'failed', line_status: null });
    return c.json({ error: '通知の処理を完了できませんでした。' }, 503);
  });
  app.post('/line', async (c) => {
    const secret = c.env?.LINE_NOTIFY_SHARED_SECRET;
    const token = c.env?.LINE_DAI_CHANNEL_ACCESS_TOKEN;
    const to = c.env?.LINE_NOTIFY_TO_USER_ID;
    if (!secret?.trim() || !token?.trim() || !to?.trim()) {
      return c.json({ error: 'LINE 通知の設定が不足しています。' }, 503);
    }
    const bearer = /^Bearer (\S+)$/i.exec(c.req.header('Authorization') ?? '')?.[1];
    if (!bearer || !await matchesSecret(bearer, secret)) {
      c.header('WWW-Authenticate', 'Bearer');
      return c.json({ error: '合言葉を確認してください。' }, 401);
    }
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || typeof data.event_key !== 'string'
      || !/^[A-Za-z0-9_-]{8,64}$/.test(data.event_key) || data.event_key.trim() !== data.event_key
      || (data.kind !== 'handoff' && data.kind !== 'held') || typeof data.text !== 'string') {
      return c.json({ error: 'event_key・kind・text を確認してください。' }, 400);
    }
    const text = data.text.trim();
    if ([...text].length < 1 || [...text].length > 4500) {
      return c.json({ error: '通知の文は前後の空白を除いて1〜4500文字で指定してください。' }, 400);
    }
    const store: LineNotificationStore = c.get('stores').lineNotifications;
    const timestamp = now().toISOString();
    const reservation = await store.reserve(data.event_key, data.kind, timestamp);
    if (reservation === 'duplicate') return c.json({ status: 'duplicate' });
    const send = async (eventKey: string, kind: LineNotificationKind, message: string) => {
      const result = await push(fetchLine, token, to, message);
      await store.finish(eventKey, result.status);
      console.info({ kind, ...result });
      return result;
    };
    if (reservation === 'skipped_limit') {
      console.info({ kind: data.kind, status: 'skipped_limit', line_status: null });
      const noticeKey = `limit_${crypto.randomUUID()}`;
      if (await store.reserveLimitNotice(noticeKey, timestamp)) await send(noticeKey, 'limit_notice', limitNotice);
      return c.json({ status: 'limited' }, 429);
    }
    const result = await send(data.event_key, data.kind, text);
    return result.status === 'sent' ? c.body(null, 204) : c.json(result, 502);
  });
  return app;
}
