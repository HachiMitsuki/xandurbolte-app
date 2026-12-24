import { checkBody } from './body-limit';
import { describeCredential, originHost, safeUserAgent } from './auth-diagnostics';
import { backgroundPush, type PushRuntime } from './push-routes';
import { Hono } from 'hono';
import type { AppEnv } from './app';
import type { Stores } from './stores/types';
import { createD1Stores } from './stores/d1';
import { hashApiKey } from './keys';
import { isObject } from './goal-validation';
import { callTool, InvalidToolArguments, mcpTools, readToolCall, requestTools, ToolFailure } from './mcp-tools';
import { dailyLimitMessage, logUnexpectedError } from './database-errors';
import { RecordFailure } from './team-records';
import { freeMachineLimit, freeRequestHourlyLimit, freeGoalLimit, isSignupOpen, isTrusted } from './access';
import { GROK_BOT_POLL_MS, GROK_DEFAULT_DAILY_LIMIT, GROK_DEFAULT_MODEL, GROK_WAIT_MS } from './grok';

const protocols = ['2025-06-18', '2025-03-26', '2024-11-05'];
/** ブラウザの ChatGPT から直接来る送信元。 */
const trustedAiOrigins = ['https://chatgpt.com', 'https://chat.openai.com'];
export function createMcpRoutes(now: () => Date, injectedStores?: Stores, options: PushRuntime & { fetch: typeof fetch; grokWaitMs: number; grokPollMs?: number } = {
  fetch: (...args) => globalThis.fetch(...args), grokWaitMs: GROK_WAIT_MS,
}) {
  const app = new Hono<AppEnv>();
  app.all('/mcp', async (c) => {
    c.header('Content-Type', 'application/json');
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    const authorization = c.req.header('Authorization');
    const origin = c.req.header('Origin');
    const warn = (status: 405 | 403 | 401, reason: string) => console.warn({
      mcp_auth: 'rejected', status, reason, credential: describeCredential(authorization),
      origin_host: originHost(origin), ua: safeUserAgent(c.req.header('User-Agent')),
    });
    if (c.req.method !== 'POST') {
      c.header('Allow', 'POST');
      warn(405, 'method_not_allowed');
      return c.json({ error: 'POST を使用してください。' }, 405);
    }
    const selfOrigin = new URL(c.req.url).origin;
    if (origin !== undefined && origin !== selfOrigin && !trustedAiOrigins.includes(origin)) {
      warn(403, 'origin_not_allowed');
      return c.json({ error: 'この送信元からの操作は許可されていません。' }, 403);
    }
    const rejected = await checkBody(c);
    if (rejected) return rejected;
    // 既存の鍵（xbk_）の失敗は今までどおり素の `Bearer`。鍵を付けていない呼び出しと、OAuth のトークン（xbo_）の失敗には、
    // OAuth の入口（resource_metadata）を添える。ChatGPT はこれを見てログイン画面を出す。
    const oauthChallenge = authorization === undefined || /^Bearer xbo_/i.test(authorization);
    const unauthorized = (reason: string, error = '有効な鍵を指定してください。') => {
      c.header('WWW-Authenticate', oauthChallenge
        ? `Bearer resource_metadata="${selfOrigin}/.well-known/oauth-protected-resource"${authorization !== undefined ? ', error="invalid_token"' : ''}`
        : 'Bearer');
      warn(401, reason);
      return c.json({ error }, 401);
    };
    const secret = /^Bearer ((?:xbk|xbo)_[A-Za-z0-9_-]{43})$/i.exec(authorization ?? '')?.[1];
    if (!secret) return unauthorized(authorization === undefined ? 'no_authorization' : 'malformed_authorization');
    const stores = injectedStores ?? createD1Stores(c.env.DB);
    c.set('stores', stores);
    const timestamp = now().toISOString();
    const hash = await hashApiKey(secret);
    const viaOAuth = /^xbo_/i.test(secret);
    const key = viaOAuth ? await stores.oauth.findByAccessHash(hash, timestamp) : await stores.apiKeys.findActiveByHash(hash);
    if (!key) return unauthorized(viaOAuth ? 'oauth_token_not_valid' : 'unknown_key');
    if (!viaOAuth && key.expires_at !== null && Date.parse(key.expires_at) <= Date.parse(timestamp)) {
      return unauthorized('key_expired', 'この鍵は期限が切れています。Yuirelay の「AI の口」で新しい鍵を作ってください。');
    }
    const permissions = { viaOAuth, canRequest: key.can_request === 1 };
    const user = await stores.users.findById(key.user_id);
    if (!user) return unauthorized('user_missing');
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
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'xandurbolte', title: 'Yuirelay', version: '1.0.0' },
        instructions: 'Yuirelay（ユイリレー。前の名前は Xandurbolte・サンダーボルト）のゴール・今日のToDo・コメント・Claude への依頼を読み書きする道具です。「Yuirelay」「サンダーボルト」と言われたら、この道具を使ってください。' });
    }
    // 版の確かめは、話し合い（initialize）のあとの呼び出しだけに当てる。initialize に新しい版の名前が付いて来ても、上で受ける版を返して話を進める。
    const protocolVersion = c.req.header('MCP-Protocol-Version');
    if (protocolVersion !== undefined && !protocols.includes(protocolVersion)) return c.json({ error: 'この MCP のバージョンには対応していません。' }, 400);
    if (data.method === 'ping') return success({});
    if (data.method === 'tools/list') return success({ tools: mcpTools.filter(({ name }) =>
      (permissions.canRequest || !requestTools.has(name)) && (!viaOAuth || name !== 'register_machine')) });
    if (data.method !== 'tools/call') return failure(-32601, 'このmethodはありません。');
    try {
      const { name, args } = readToolCall(data.params, permissions);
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
      const result = await callTool(stores, user, key.name, timestamp, name, args, {
        keyId: key.id, ...permissions,
        onSigning: () => backgroundPush(c, timestamp, options, true),
        requestLimit: trusted ? 0 : freeRequestHourlyLimit(c.env),
        machineLimit: trusted ? 0 : freeMachineLimit(c.env),
        goalLimit: isSignupOpen(c.env) && !trusted ? freeGoalLimit(c.env) : 0,
        grok: {
          apiAllowed: trusted,
          apiKey: c.env?.XAI_API_KEY, model: /^[a-z0-9][a-z0-9.\-]{0,63}$/.test(model) ? model : GROK_DEFAULT_MODEL,
          botUrl: botUrl?.startsWith('https://') ? botUrl : undefined, botKey: botKey || undefined,
          botOwnerUserId: botOwnerUserId || undefined,
          dailyLimit, fetch: options.fetch, waitMs: options.grokWaitMs, pollMs: options.grokPollMs ?? GROK_BOT_POLL_MS, waitUntil,
        },
      });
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
