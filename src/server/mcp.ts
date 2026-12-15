import { Hono } from 'hono';
import type { AppEnv } from './app';
import type { Stores } from './stores/types';
import { createD1Stores } from './stores/d1';
import { hashApiKey } from './keys';
import { isObject } from './goal-validation';
import { callTool, InvalidToolArguments, mcpTools, readToolCall, ToolFailure } from './mcp-tools';
import { dailyLimitMessage, logUnexpectedError } from './database-errors';
import { RecordFailure } from './team-records';
import { freeGoalLimit, isSignupOpen, isTrusted } from './access';
import { GROK_BOT_POLL_MS, GROK_DEFAULT_DAILY_LIMIT, GROK_DEFAULT_MODEL, GROK_WAIT_MS } from './grok';

const protocols = ['2025-06-18', '2025-03-26', '2024-11-05'];
export function createMcpRoutes(now: () => Date, injectedStores?: Stores, options: { fetch: typeof fetch; grokWaitMs: number; grokPollMs?: number } = {
  fetch: (...args) => globalThis.fetch(...args), grokWaitMs: GROK_WAIT_MS,
}) {
  const app = new Hono<AppEnv>();
  app.all('/mcp', async (c) => {
    c.header('Content-Type', 'application/json');
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    if (c.req.method !== 'POST') {
      c.header('Allow', 'POST');
      return c.json({ error: 'POST を使用してください。' }, 405);
    }
    const origin = c.req.header('Origin');
    if (origin !== undefined && origin !== new URL(c.req.url).origin) return c.json({ error: 'この送信元からの操作は許可されていません。' }, 403);
    const unauthorized = () => { c.header('WWW-Authenticate', 'Bearer'); return c.json({ error: '有効な鍵を指定してください。' }, 401); };
    const secret = /^Bearer (xbk_[A-Za-z0-9_-]{43})$/i.exec(c.req.header('Authorization') ?? '')?.[1];
    if (!secret) return unauthorized();
    const stores = injectedStores ?? createD1Stores(c.env.DB);
    const key = await stores.apiKeys.findActiveByHash(await hashApiKey(secret));
    if (!key) return unauthorized();
    const user = await stores.users.findById(key.user_id);
    if (!user) return unauthorized();
    const timestamp = now().toISOString();
    await stores.apiKeys.touch(key.id, timestamp);
    const error = (id: string | number | null, code: number, message: string) => c.json({ jsonrpc: '2.0', id, error: { code, message } });
    let data: unknown;
    try { data = await c.req.json(); }
    catch { return error(null, -32700, 'JSONを読み取れません。'); }
    if (!isObject(data) || data.jsonrpc !== '2.0' || typeof data.method !== 'string'
      || ('id' in data && data.id !== null && typeof data.id !== 'string' && !(typeof data.id === 'number' && Number.isFinite(data.id)))
      || ('params' in data && !isObject(data.params) && !Array.isArray(data.params))) {
      return error(null, -32600, 'JSON-RPC 2.0のリクエストを1件ずつ送ってください。');
    }
    const id = data.id as string | number | null | undefined ?? null;
    const notification = !('id' in data);
    const success = (result: unknown) => notification ? c.body(null, 202) : c.json({ jsonrpc: '2.0', id, result });
    const failure = (code: number, message: string) => notification ? c.body(null, 202) : error(id, code, message);
    if (data.method.startsWith('notifications/')) return c.body(null, 202);
    if (data.method === 'initialize') {
      if (!isObject(data.params)) return failure(-32602, '初期化の引数を指定してください。');
      const requested = data.params.protocolVersion;
      return success({ protocolVersion: typeof requested === 'string' && protocols.includes(requested) ? requested : protocols[0],
        capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'xandurbolte', version: '1.0.0' } });
    }
    if (data.method === 'ping') return success({});
    if (data.method === 'tools/list') return success({ tools: mcpTools });
    if (data.method !== 'tools/call') return failure(-32601, 'このmethodはありません。');
    try {
      const { name, args } = readToolCall(data.params);
      const model = c.env?.XAI_MODEL?.trim() ?? '';
      const botUrl = c.env?.GROKBOT_WEBHOOK_URL?.trim();
      const botKey = c.env?.GROKBOT_WEBHOOK_KEY?.trim();
      const botOwnerUserId = c.env?.GROKBOT_OWNER_USER_ID?.trim();
      const limit = c.env?.GROK_DAILY_LIMIT?.trim() ?? '';
      const dailyLimit = /^\d+$/.test(limit) && Number.isSafeInteger(Number(limit)) && Number(limit) >= 1 && Number(limit) <= 200
        ? Number(limit) : GROK_DEFAULT_DAILY_LIMIT;
      let waitUntil: ((p: Promise<unknown>) => void) | undefined;
      try {
        const ctx = c.executionCtx;
        waitUntil = (p) => ctx.waitUntil(p);
      } catch { /* app.request のテストには executionCtx が無い。 */ }
      const trusted = isTrusted(c.env, user.email);
      const result = await callTool(stores, user, key.name, timestamp, name, args, { goalLimit: isSignupOpen(c.env) && !trusted ? freeGoalLimit(c.env) : 0, grok: {
        apiAllowed: trusted,
        apiKey: c.env?.XAI_API_KEY, model: /^[a-z0-9][a-z0-9.\-]{0,63}$/.test(model) ? model : GROK_DEFAULT_MODEL,
        botUrl: botUrl?.startsWith('https://') ? botUrl : undefined, botKey: botKey || undefined,
        botOwnerUserId: botOwnerUserId || undefined,
        dailyLimit, fetch: options.fetch, waitMs: options.grokWaitMs, pollMs: options.grokPollMs ?? GROK_BOT_POLL_MS, waitUntil,
      } });
      return success({ content: [{ type: 'text', text: JSON.stringify(result) }] });
    } catch (cause) {
      if (cause instanceof InvalidToolArguments) return failure(-32602, cause.message);
      const known = cause instanceof ToolFailure || cause instanceof RecordFailure;
      if (!known) {
        // DBの例外にも質問・答えが含まれる可能性があるため、Grokでは自由文を記録しない。
        if (isObject(data.params) && ['ask_grok', 'get_grok_reply', 'answer_grok_question'].includes(data.params.name as string)) {
          console.error({ grok_status: null, error_name: 'StorageError' });
        } else logUnexpectedError(cause);
      }
      const message = known ? (cause as Error).message
        : dailyLimitMessage(cause) ?? '道具の処理に失敗しました。しばらくしてからもう一度お試しください。';
      return success({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error: message }) }] });
    }
  });
  return app;
}
