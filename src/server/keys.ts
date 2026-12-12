import { Hono } from 'hono';
import type { AppEnv } from './app';
import type { ApiKey } from '../shared/keys';
import { isObject, validText } from './goal-validation';
import { toHex } from './password';

export async function hashApiKey(secret: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))));
}

export function createKeyRoutes(now: () => Date) {
  const app = new Hono<AppEnv>();
  app.get('/keys', async (c) => c.json({ keys: await c.get('stores').apiKeys.listActive(c.get('goalUser')!.id) }));
  app.post('/keys', async (c) => {
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || typeof data.name !== 'string' || !validText(data.name.trim(), 1, 64)) {
      return c.json({ error: '鍵の名前は前後の空白を除いて1〜64文字で入力してください。' }, 400);
    }
    const secret = 'xbk_' + btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const key: ApiKey = { id: crypto.randomUUID(), name: data.name.trim(), created_at: now().toISOString(), last_used_at: null };
    await c.get('stores').apiKeys.create({ ...key, user_id: c.get('goalUser')!.id, key_hash: await hashApiKey(secret), revoked_at: null });
    return c.json({ key, secret }, 201);
  });
  app.delete('/keys/:id', async (c) => {
    const revoked = await c.get('stores').apiKeys.revoke(c.get('goalUser')!.id, c.req.param('id'), now().toISOString());
    return revoked ? c.body(null, 204) : c.json({ error: '鍵が見つかりません。' }, 404);
  });
  return app;
}
