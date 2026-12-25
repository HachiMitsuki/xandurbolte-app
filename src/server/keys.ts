import { freeKeyLimit, isTrusted, keyLimitMessage } from './access';
import { Hono } from 'hono';
import type { AppEnv } from './app';
import type { Stores } from './stores/types';
import type { ApiKey } from '../shared/keys';
import { isObject, validText } from './goal-validation';
import { toHex } from './password';

export async function hashApiKey(secret: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))));
}

/** AI の鍵（xbk_＋乱数32バイトのbase64url＝43字）を作って保存する。返す secret は作ったときだけ見える。 */
export async function createApiKey(stores: Stores, userId: string, name: string, timestamp: string, limit = 0,
  { can_request = 1, expires_at = null, machine_id = null }: Partial<Pick<ApiKey, 'can_request' | 'expires_at' | 'machine_id'>> = {}): Promise<{ key: ApiKey; secret: string } | null> {
  const secret = 'xbk_' + btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const key: ApiKey = { id: crypto.randomUUID(), name, created_at: timestamp, last_used_at: null, can_request, expires_at, machine_id };
  const created = await stores.apiKeys.create({ ...key, user_id: userId, key_hash: await hashApiKey(secret), revoked_at: null }, limit);
  return created ? { key, secret } : null;
}

export function createKeyRoutes(now: () => Date) {
  const app = new Hono<AppEnv>();
  app.get('/keys', async (c) => c.json({ keys: await c.get('stores').apiKeys.listActive(c.get('goalUser')!.id) }));
  app.post('/keys', async (c) => {
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || typeof data.name !== 'string' || !validText(data.name.trim(), 1, 64)) {
      return c.json({ error: '鍵の名前は前後の空白を除いて1〜64文字で入力してください。' }, 400);
    }
    const { can_request, expires_days } = data;
    if (can_request !== undefined && typeof can_request !== 'boolean') {
      return c.json({ error: '依頼を出せるかどうかは true または false で指定してください。' }, 400);
    }
    if (expires_days != null && expires_days !== 30 && expires_days !== 90 && expires_days !== 365) {
      return c.json({ error: '期限は 30 日・90 日・365 日・期限なしから選んでください。' }, 400);
    }
    const createdAt = now();
    const user = c.get('goalUser')!;
    const limit = isTrusted(c.env, user.email) ? 0 : freeKeyLimit(c.env);
    const created = await createApiKey(c.get('stores'), user.id, data.name.trim(), createdAt.toISOString(), limit, {
      can_request: can_request === false ? 0 : 1,
      expires_at: expires_days == null ? null : new Date(createdAt.getTime() + expires_days * 86_400_000).toISOString(),
    });
    return created ? c.json(created, 201) : c.json({ error: keyLimitMessage(limit) }, 403);
  });
  app.delete('/keys/:id', async (c) => {
    const revoked = await c.get('stores').apiKeys.revoke(c.get('goalUser')!.id, c.req.param('id'), now().toISOString());
    return revoked ? c.body(null, 204) : c.json({ error: '鍵が見つかりません。' }, 404);
  });
  return app;
}
