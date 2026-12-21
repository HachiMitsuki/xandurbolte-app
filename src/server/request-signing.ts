import { Hono } from 'hono';
import { isSessionId, type ClaudeRequest } from '../shared/claude-requests';
import { sha256Hex, signerFingerprint, signerKeyId, validSignerKey, type SignedRequest, type SignerOffer } from '../shared/request-signing';
import type { AppEnv } from './app';
import { requestComment } from './claude-service';
import { isObject, validDate, validText } from './goal-validation';
import { sessionAuthentication } from './session-auth';

// 署名の照合は受け取り役が行う。端末が署名した文字列は書き直さない。
/** requestSha256: 返事のとき、署名済みの元の依頼の payload の SHA-256（readSignature の呼び手が sha256Hex で作る）。 */
export function readSignature(data: unknown, r: ClaudeRequest, now: Date, requestSha256: string | null = null): SignedRequest | null {
  if (r.status !== 'signing' || !isObject(data) || Object.keys(data).some((k) => !['payload', 'signature', 'key_id'].includes(k))) return null;
  const { payload, signature, key_id } = data;
  if (typeof payload !== 'string' || payload.length > 20000 ||
      typeof signature !== 'string' || !/^[A-Za-z0-9_-]{300,700}$/.test(signature) || signature.length % 4 === 1 ||
      typeof key_id !== 'string' || !/^[0-9a-f]{64}$/i.test(key_id)) return null;
  let p: unknown;
  try { p = JSON.parse(payload); } catch { return null; }
  // 新しい「どれでも」の依頼だけ any。返事は依頼が動いたパソコン（signingDraft と同じ）。
  const target = r.pending_text === null && r.target === 'any' ? 'any' : r.machine_id;
  if (!isObject(p) || p.v !== 1 || p.request_id !== r.id || p.account_id !== r.user_id ||
      p.target !== target || typeof p.signed_at !== 'string' ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(p.signed_at) ||
      !validDate(p.signed_at.slice(0, 10)) || !(Math.abs(Date.parse(p.signed_at) - now.getTime()) <= 600000)) return null;
  if (r.pending_text === null) {
    if (p.kind !== 'request' || p.goal_id !== r.goal_id || p.text !== r.text || p.check_command !== r.check_command ||
        p.model !== r.model || p.effort !== r.effort) return null;
  } else if (p.kind !== 'reply' || p.text !== r.pending_text || !isSessionId(p.reply_id) ||
      requestSha256 === null || p.request_sha256 !== requestSha256) return null;
  return { payload, signature, key_id };
}

function summary({ id, name, key_id, created_at }: SignerOffer) {
  return { id, name, key_id, fingerprint: signerFingerprint(key_id), created_at };
}

export function createSigningRoutes(now: () => Date) {
  const app = new Hono<AppEnv>();
  const authenticate = sessionAuthentication(now);
  for (const path of ['/signing', '/signing/*', '/signer-offers', '/signer-offers/*', '/claude-requests/:id/signature']) {
    app.use(path, async (c, next) => {
      if (c.req.header('Authorization')) return c.json({ error: 'ログインした画面から操作してください。' }, 401);
      return authenticate(c, next);
    });
  }
  app.get('/signing', async (c) => c.json({ required: await c.get('stores').signing.required(c.get('goalUser')!.id) }));
  app.put('/signing', async (c) => {
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || Object.keys(data).length !== 1 || typeof data.required !== 'boolean') {
      return c.json({ error: '署名を求めるかどうかを選んでください。' }, 400);
    }
    await c.get('stores').signing.setRequired(c.get('goalUser')!.id, data.required);
    return c.json({ required: data.required });
  });
  app.get('/signing/drafts', async (c) => c.json({ drafts: await c.get('stores').signing.drafts(c.get('goalUser')!.id) }));
  app.post('/claude-requests/:id/signature', async (c) => {
    const stores = c.get('stores'), user = c.get('goalUser')!;
    const request = await stores.claudeRequests.findVisible(user.id, c.req.param('id'));
    if (!request) return c.json({ error: '依頼が見つかりません。' }, 404);
    const data: unknown = await c.req.json().catch(() => null);
    // 返事の署名は元の依頼の署名に結ぶ（別の依頼の文を見せて返事に押させる差し替えを防ぐ・docs §2）。
    const original = request.pending_text !== null && request.signed_request !== null
      ? await sha256Hex((JSON.parse(request.signed_request) as SignedRequest).payload) : null;
    const time = now(), signed = readSignature(data, request, time, original);
    if (!signed) return c.json({ error: '署名待ちの内容や時刻と合いません。もう一度、内容を確かめて署名してください。' }, 400);
    const fingerprint = signerFingerprint(signed.key_id);
    const comment = requestComment(user, request.goal_id, `署名を受け取りました（端末 ${fingerprint}・パソコンで確かめます）`, time.toISOString(), null);
    if (!await stores.signing.accept(request, signed, comment)) return c.json({ error: '依頼が変わりました。開き直してください。' }, 400);
    return c.json({ fingerprint });
  });
  app.post('/signer-offers', async (c) => {
    const data: unknown = await c.req.json().catch(() => null);
    if (!isObject(data) || Object.keys(data).some((k) => !['name', 'kty', 'n', 'e'].includes(k))
        || !validText(data.name, 1, 60) || !data.name.trim() || data.kty !== 'RSA'
        || typeof data.n !== 'string' || typeof data.e !== 'string' || !validSignerKey(data.n, data.e)) {
      return c.json({ error: '端末の名前か署名の見本が正しくありません。' }, 400);
    }
    const offer: SignerOffer = { id: crypto.randomUUID(), name: data.name.trim(), kty: 'RSA', n: data.n, e: data.e,
      key_id: await signerKeyId(data.n, data.e), created_at: now().toISOString() };
    await c.get('stores').signing.addOffer(c.get('goalUser')!.id, offer);
    return c.json({ offer: summary(offer) }, 201);
  });
  app.get('/signer-offers', async (c) => {
    const offers = await c.get('stores').signing.offers(c.get('goalUser')!.id, now().toISOString());
    return c.json({ offers: offers.map(summary) });
  });
  app.delete('/signer-offers/:id', async (c) => {
    const removed = await c.get('stores').signing.deleteOffer(c.get('goalUser')!.id, c.req.param('id'));
    return removed ? c.body(null, 204) : c.json({ error: '見本が見つかりません。' }, 404);
  });
  return app;
}
