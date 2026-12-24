import { Hono, type Context } from 'hono';
import { setCookie } from 'hono/cookie';
import type { SessionUser } from '../shared/auth';
import type { PasskeyLoginOptions, PasskeyRegistrationOptions, PasskeyView } from '../shared/passkey';
import type { AppEnv, Bindings } from './app';
import { isObject, validText } from './goal-validation';
import {
  attestedCredential, checkChallenge, createChallenge, fromBase64url, PASSKEY_LIMITS,
  readAuthData, readClientData, samePublicKey, toBase64url, verifyAssertion,
} from './passkey';
import { checkPassword, waitMessage } from './password-check';
import { createSession, SESSION_COOKIE, SESSION_COOKIE_OPTIONS, SESSION_MAX_AGE } from './session';
import { sessionAuthentication } from './session-auth';
import { PASSKEYS_PER_USER } from './stores/passkeys-memory';
import type { PasskeyRecord, UserRecord } from './stores/types';

const loginFailed = 'このパスキーではログインできませんでした。';
const registerFailed = 'パスキーを登録できませんでした。もう一度お試しください。';
const invalidBody = '送られた内容が正しくありません。';
const limitReached = `パスキーは ${PASSKEYS_PER_USER} 件までです。使っていない物を消してください。`;

/** 本文が、決まった欄だけを持つオブジェクトなら返す（余分な欄があれば null）。 */
export async function readBody(c: Context<AppEnv>, keys: string[]): Promise<Record<string, unknown> | null> {
  const data: unknown = await c.req.json().catch(() => null);
  return isObject(data) && Object.keys(data).every((k) => keys.includes(k)) ? data : null;
}

/** パスキーは住所ごと。RP ID はホスト名、origin は今の住所。 */
const site = (c: Context<AppEnv>) => {
  const { hostname, origin } = new URL(c.req.url);
  return { rpId: hostname, origin };
};
const userHandle = (userId: string) => toBase64url(new TextEncoder().encode(userId));
const view = ({ id, name, rp_id, created_at, last_used_at }: PasskeyRecord): PasskeyView => ({ id, name, rp_id, created_at, last_used_at });

type AssertionPurpose = 'login' | 'reset' | 'admin';
export const assertionFields = ['id', 'client_data', 'auth_data', 'signature', 'user_handle'];

export async function assertionOptions(c: Context<AppEnv>, now: () => Date, purpose: AssertionPurpose) {
  const { rpId } = site(c);
  const options: PasskeyLoginOptions = {
    challenge: await createChallenge(await c.get('stores').passkeys.secret(), purpose, rpId, now()), rp_id: rpId,
  };
  return options;
}

/** ログイン・パスワードの作り直し・管理者の本人確認は、合言葉の用途だけを分ける。 */
export async function verifyPasskey(c: Context<AppEnv>, now: () => Date, purpose: AssertionPurpose, data: Record<string, unknown>) {
  const id = fromBase64url(data.id, PASSKEY_LIMITS.credentialId);
  const clientData = fromBase64url(data.client_data, PASSKEY_LIMITS.clientData);
  const authData = fromBase64url(data.auth_data, PASSKEY_LIMITS.authData);
  const signature = fromBase64url(data.signature, PASSKEY_LIMITS.signature);
  if (!id || !clientData || !authData || !signature) return null;
  const stores = c.get('stores'), { rpId, origin } = site(c), time = now();
  const passkey = await stores.passkeys.find(toBase64url(id));
  if (!passkey || passkey.rp_id !== rpId || data.user_handle !== userHandle(passkey.user_id)) return null;
  const challenge = readClientData(clientData, 'webauthn.get', origin);
  if (challenge === null) return null;
  const checked = await checkChallenge(await stores.passkeys.secret(), purpose, rpId, challenge, time);
  if (!checked) return null;
  const auth = await readAuthData(authData, rpId);
  const publicKey = fromBase64url(passkey.public_key, PASSKEY_LIMITS.publicKey);
  // 写しを作れる鍵かどうか（BE）は、登録のときから変わらない。
  if (!auth || auth.backupEligible !== passkey.backup_eligible) return null;
  if (!publicKey || !await verifyAssertion(publicKey, passkey.alg, signature, authData, clientData)) return null;
  // 署名の回数: どちらかが 0 でなければ、前より大きいこと（鍵の写しが使われた疑いを断る）。
  if ((passkey.sign_count !== 0 || auth.signCount !== 0) && !(auth.signCount > passkey.sign_count)) return null;
  if (!await stores.passkeys.consumeChallenge(checked.hash, checked.expires_at, time.toISOString())) return null;
  // 同時に来た 2 つや、読んだあとの登録し直しは、条件つきの 1 文でも確かめる。
  if (!await stores.passkeys.use(passkey, auth.signCount, time.toISOString())) return null;
  const user = await stores.users.findById(passkey.user_id);
  return user ? { user, time } : null;
}

export function createPasskeyRoutes(now: () => Date, sessionUser: (env: Bindings | undefined, user: UserRecord) => SessionUser) {
  const app = new Hono<AppEnv>();
  const authenticate = sessionAuthentication(now);
  for (const path of ['/passkeys', '/passkeys/*']) {
    app.use(path, async (c, next) => {
      if (c.req.header('Authorization')) return c.json({ error: 'ログインした画面から操作してください。' }, 401);
      return authenticate(c, next);
    });
  }

  app.get('/passkeys', async (c) => {
    const passkeys = await c.get('stores').passkeys.list(c.get('goalUser')!.id);
    return c.json({ rp_id: site(c).rpId, passkeys: passkeys.map(view) });
  });

  // 盗まれたログインだけでパスキーを足されて居座られないように、今のパスワードを確かめる。
  app.post('/passkeys/options', async (c) => {
    const data = await readBody(c, ['password']);
    if (!data || typeof data.password !== 'string') return c.json({ error: invalidBody }, 400);
    const stores = c.get('stores'), { id } = c.get('goalUser')!, { rpId } = site(c);
    const user = await stores.users.findById(id);
    // 401 はログインが切れた意味に取られるので、パスワード違いは 403。
    const checked = user && data.password.length <= 200 ? await checkPassword(c, now(), { userId: id }, user, data.password) : 'wrong';
    if (typeof checked === 'number') return c.json({ error: waitMessage(checked) }, 429, { 'Retry-After': String(checked) });
    if (!user || checked !== 'ok') return c.json({ error: 'パスワードが正しくありません。' }, 403);
    // 端末に使えない鍵を作らせないように、全部の住所を合わせた件数を先に確かめる。
    const rows = await stores.passkeys.list(id);
    if (rows.length >= PASSKEYS_PER_USER) return c.json({ error: limitReached }, 400);
    const challenge = await createChallenge(await stores.passkeys.secret(), `register:${id}`, rpId, now());
    const exclude = rows.filter((row) => row.rp_id === rpId).map((row) => row.id);
    const options: PasskeyRegistrationOptions = { challenge, rp_id: rpId, user: { id: userHandle(id), name: user.email }, exclude };
    return c.json(options);
  });

  app.post('/passkeys', async (c) => {
    const data = await readBody(c, ['name', 'id', 'client_data', 'auth_data', 'public_key', 'alg']);
    if (!data || typeof data.name !== 'string' || !validText(data.name.trim(), 1, 60)) {
      return c.json({ error: '名前を 1〜60 字で入力してください。' }, 400);
    }
    const failed = () => c.json({ error: registerFailed }, 400);
    const { alg } = data;
    const id = fromBase64url(data.id, PASSKEY_LIMITS.credentialId);
    const clientData = fromBase64url(data.client_data, PASSKEY_LIMITS.clientData);
    const authData = fromBase64url(data.auth_data, PASSKEY_LIMITS.authData);
    const publicKey = fromBase64url(data.public_key, PASSKEY_LIMITS.publicKey);
    if (!id || !clientData || !authData || !publicKey || (alg !== -7 && alg !== -257)) return failed();
    const stores = c.get('stores'), userId = c.get('goalUser')!.id, { rpId, origin } = site(c), time = now();
    const challenge = readClientData(clientData, 'webauthn.create', origin);
    if (challenge === null) return failed();
    const checked = await checkChallenge(await stores.passkeys.secret(), `register:${userId}`, rpId, challenge, time);
    if (!checked) return failed();
    const auth = await readAuthData(authData, rpId);
    const attested = auth && attestedCredential(authData, auth.flags);
    if (!auth || !attested || toBase64url(attested.id) !== data.id) return failed();
    // 別送の公開鍵が、端末が auth_data に入れた鍵と同じことを確かめる。
    if (!await samePublicKey(publicKey, alg, attested.cose)) return failed();
    // ほかの確かめが全部通ってから、合言葉を使用済みにする。
    if (!await stores.passkeys.consumeChallenge(checked.hash, checked.expires_at, time.toISOString())) return failed();
    const passkey: PasskeyRecord = {
      id: toBase64url(id), user_id: userId, rp_id: rpId, name: data.name.trim(), alg, public_key: toBase64url(publicKey),
      sign_count: auth.signCount, backup_eligible: auth.backupEligible, created_at: time.toISOString(), last_used_at: null,
    };
    const added = await stores.passkeys.add(passkey);
    if (added === 'duplicate') return c.json({ error: 'このパスキーは、もう登録してあります。' }, 409);
    if (added === 'limit') return c.json({ error: limitReached }, 400);
    return c.json({ passkey: view(passkey) }, 201);
  });

  app.delete('/passkeys/:id', async (c) => {
    const removed = await c.get('stores').passkeys.remove(c.get('goalUser')!.id, c.req.param('id'));
    return removed ? c.body(null, 204) : c.json({ error: 'パスキーが見つかりません。' }, 404);
  });

  // ここから下はログイン前の窓口。合言葉は表に書かない（だれでも叩けるため）。
  app.post('/auth/passkey/options', async (c) => {
    const data = await readBody(c, []);
    if (!data) return c.json({ error: invalidBody }, 400);
    return c.json(await assertionOptions(c, now, 'login'));
  });

  app.post('/auth/passkey', async (c) => {
    const data = await readBody(c, assertionFields);
    if (!data) return c.json({ error: invalidBody }, 400);
    // 失敗は理由を分けない（どの鍵が登録してあるかを外から調べられないように）。
    const verified = await verifyPasskey(c, now, 'login', data);
    if (!verified) return c.json({ error: loginFailed }, 401);
    const { user, time } = verified;
    const token = await createSession(c.get('stores').sessions, user.id, time);
    setCookie(c, SESSION_COOKIE, token, { ...SESSION_COOKIE_OPTIONS, maxAge: SESSION_MAX_AGE });
    return c.json({ user: sessionUser(c.env, user) });
  });

  return app;
}
