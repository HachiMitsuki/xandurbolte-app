import { freeMachineLimit, freeKeyLimit, isSignupOpen, isTrusted, machineLimitMessage } from './access';
import { Hono } from 'hono';
import type { AppEnv, Bindings } from './app';
import { isObject, validText } from './goal-validation';
import { createApiKey, hashApiKey } from './keys';
import { logUnexpectedError } from './database-errors';
import { newMachineSecret } from './claude-service';

export const DEFAULT_CONNECT_CODE_MINUTES = 30;
export const invalidConnectCode = { error: 'このつなぐ鍵は使えません。Yuirelay の画面で、指示文をもう一度コピーしてください。' };
const duplicateName = { error: '同じ名前のパソコンがあります。別の名前にしてください。' };
const badBody = { error: 'つなぐ鍵と、前後の空白を除いて1〜64文字のパソコンの名前を指定してください。' };

/** つなぐ鍵の有効な分数。1〜1440 の整数だけ。無い・おかしい値は 30。 */
export function connectCodeMinutes(env: Pick<Bindings, 'MACHINE_CONNECT_CODE_MINUTES'> | undefined): number {
  const value = env?.MACHINE_CONNECT_CODE_MINUTES;
  if (typeof value !== 'string' || !/^[0-9]{1,4}$/.test(value.trim())) return DEFAULT_CONNECT_CODE_MINUTES;
  const minutes = Number(value.trim());
  return minutes >= 1 && minutes <= 1440 ? minutes : DEFAULT_CONNECT_CODE_MINUTES;
}
/** つなぐ鍵。`xbc_`＋乱数32バイトのbase64url（43字）。作ったときだけ返し、保存するのは SHA-256 の 16 進だけ。 */
export async function newConnectCode(): Promise<{ code: string; hash: string }> {
  const code = 'xbc_' + btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return { code, hash: await hashApiKey(code) };
}

/** ログインも xbm_ も要らない窓口。つなぐ鍵を、パソコンの鍵に引き換える。 */
export function createMachineConnectRoutes(now: () => Date) {
  const app = new Hono<AppEnv>();
  app.post('/', async (c) => {
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || Object.keys(data).some((k) => k !== 'code' && k !== 'name' && k !== 'ai_key') || typeof data.name !== 'string' || !validText(data.name.trim(), 1, 64)
      || (data.ai_key !== undefined && typeof data.ai_key !== 'boolean')) {
      return c.json(badBody, 400);
    }
    if (typeof data.code !== 'string' || !/^xbc_[A-Za-z0-9_-]{43}$/.test(data.code)) return c.json(invalidConnectCode, 404);
    const timestamp = now().toISOString(), secret = newMachineSecret(), name = data.name.trim();
    // 件数と上限は「パソコンを足す」（registerMachine）と同じ初めの値（0016_any_machine の既定と同じ）。
    const machine = { id: crypto.randomUUID(), name, created_at: timestamp, last_seen_at: null, paused: 0 as const, revoked_at: null, running_count: 0, capacity: 1, box: 0 as const, vouch: 0 as const };
    const codes = c.get('stores').machineConnectCodes;
    const hash = await hashApiKey(data.code);
    const email = isSignupOpen(c.env) ? await codes.ownerEmail(hash, timestamp) : '';
    if (email === null) return c.json(invalidConnectCode, 404);
    const trusted = isTrusted(c.env, email);
    const limit = trusted ? 0 : freeMachineLimit(c.env);
    const result = await codes.redeem(hash, { ...machine, key_hash: await hashApiKey(secret) }, timestamp, limit);
    if (result === 'limited') return c.json({ error: machineLimitMessage(limit) }, 403);
    if (result === 'invalid') return c.json(invalidConnectCode, 404);
    if (result === 'duplicate') return c.json(duplicateName, 409);
    // 受け取り役が AI の口（MCP）も一緒に設定できるよう、頼まれたときだけ AI の鍵も 1 本作って返す。
    // 失敗してもパソコンはもうできているので、鍵なしで 201（受け取り役が mcp-failed を知らせる）。
    let aiKey: string | undefined;
    if (data.ai_key === true) {
      try {
        const stores = c.get('stores');
        const created = await stores.machines.findActiveByHash(await hashApiKey(secret));
        const label = [...name].slice(0, 64 - [...'受け取り役（）'].length).join('');
        // 受け取り役は鍵を取り直せず、期限を付けると黙って止まる。
        if (created) aiKey = (await createApiKey(stores, created.user_id, `受け取り役（${label}）`, timestamp, trusted ? 0 : freeKeyLimit(c.env), { can_request: 0, expires_at: null, machine_id: created.id }))?.secret;
      } catch (error) { logUnexpectedError(error); }
    }
    return c.json({ machine: { id: machine.id, name }, secret, ...(aiKey ? { ai_key: aiKey } : {}) }, 201);
  });
  return app;
}
