import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createApp } from '../src/server/app';
import { hashPassword } from '../src/server/password';
import { createSession } from '../src/server/session';
import { createMemoryStores } from '../src/server/stores/memory';
import type { Stores } from '../src/server/stores/types';
import { attestedCredential, derToRaw, fromBase64url, toBase64url } from '../src/server/passkey';
import type { PasskeyAssertion, PasskeyRegistration } from '../src/shared/passkey';
import { ApiError } from '../src/client/api';
import {
  createPasskey, fromBase64url as clientDecode, getPasskey, passkeyErrorMessage, passkeySupported, PasskeyUnsupportedError,
  toBase64url as clientEncode,
} from '../src/client/passkey';
import { PasskeySettings } from '../src/client/PasskeySettings';
import { sqliteStores } from './today-sqlite';

const origin = 'https://yuirelay.pages.dev';
const rpId = 'yuirelay.pages.dev';
const otherOrigin = 'https://xandurbolte.pages.dev';
const otherRp = 'xandurbolte.pages.dev';
const password = 'correct horse battery';
const passwordHash = await hashPassword(password);
const loginError = 'このパスキーではログインできませんでした。';

type Bytes = Uint8Array<ArrayBuffer>;
const utf8 = (text: string): Bytes => new TextEncoder().encode(text);
const join = (...parts: (Uint8Array | number[])[]): Bytes => Uint8Array.from(parts.flatMap((p) => [...p]));
const digest = async (data: Bytes) => new Uint8Array(await crypto.subtle.digest('SHA-256', data));
const uint32 = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const flip = (value: string) => { const bytes = fromBase64url(value, 5000)!; bytes[bytes.length - 1]! ^= 1; return toBase64url(bytes); };

/** WebCrypto の署名（r‖s）を、端末が返すのと同じ DER に直す。 */
function toDer(raw: Uint8Array): Bytes {
  const integer = (part: Uint8Array) => {
    let start = 0;
    while (start < part.length - 1 && part[start] === 0) start++;
    const value = [...part.slice(start)];
    if (value[0]! & 0x80) value.unshift(0);
    return [2, value.length, ...value];
  };
  const body = [...integer(raw.slice(0, 32)), ...integer(raw.slice(32))];
  return Uint8Array.from([0x30, body.length, ...body]);
}

interface Change {
  origin?: string; rpId?: string; type?: string; flags?: number; crossOrigin?: unknown; topOrigin?: string; count?: number; challenge?: string;
  /** 登録の auth_data に入れる COSE 鍵（と、その後ろ）。 */
  cose?: Uint8Array;
}

/** CBOR の先頭（種類と数）を最短の書き方で作る。 */
const cborHead = (major: number, n: number) => n < 24 ? [(major << 5) | n]
  : n < 256 ? [(major << 5) | 24, n] : [(major << 5) | 25, n >> 8, n & 255];
const cborItem = (value: number | Uint8Array) => typeof value !== 'number' ? [...cborHead(2, value.length), ...value]
  : value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
const coseMap = (entries: [number, number | Uint8Array][]): Bytes =>
  join(cborHead(5, entries.length), ...entries.map(([key, value]) => [...cborItem(key), ...cborItem(value)]));

/** 端末が auth_data に入れるのと同じ COSE 公開鍵の項目。 */
async function coseEntries(key: CryptoKey, alg: -7 | -257): Promise<[number, number | Uint8Array][]> {
  const jwk = await crypto.subtle.exportKey('jwk', key) as { x?: string; y?: string; n?: string; e?: string };
  const value = (text: string | undefined) => fromBase64url(text, 1000)!;
  return alg === -7 ? [[1, 2], [3, -7], [-1, 1], [-2, value(jwk.x)], [-3, value(jwk.y)]]
    : [[1, 3], [3, -257], [-1, value(jwk.n)], [-2, value(jwk.e)]];
}

/** にせの端末。本物と同じ形の auth_data・client_data・署名を作る。 */
async function device(alg: -7 | -257 = -7, modulusLength = 2048, exponent = [1, 0, 1]) {
  const algorithm = alg === -7 ? { name: 'ECDSA', namedCurve: 'P-256' }
    : { name: 'RSASSA-PKCS1-v1_5', modulusLength, publicExponent: new Uint8Array(exponent), hash: 'SHA-256' };
  const pair = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify']) as CryptoKeyPair;
  const publicKey = toBase64url(new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey) as ArrayBuffer));
  const entries = await coseEntries(pair.publicKey, alg);
  const cose = coseMap(entries);
  const credentialId = crypto.getRandomValues(new Uint8Array(32));
  const id = toBase64url(credentialId);
  let count = 0;
  const clientData = (type: string, challenge: string, change: Change) => utf8(JSON.stringify({
    type: change.type ?? type, challenge: change.challenge ?? challenge, origin: change.origin ?? origin,
    crossOrigin: 'crossOrigin' in change ? change.crossOrigin : false, topOrigin: change.topOrigin,
  }));
  const authData = async (flags: number, change: Change, tail: number[] = []) =>
    join(await digest(utf8(change.rpId ?? rpId)), [change.flags ?? flags], uint32(change.count ?? count), tail);
  return {
    id, publicKey, cose, entries,
    async register(challenge: string, change: Change = {}, name = '端末'): Promise<PasskeyRegistration> {
      const attested = [...new Uint8Array(16), 0, credentialId.length, ...credentialId, ...(change.cose ?? cose)];
      return { name, id, client_data: toBase64url(clientData('webauthn.create', challenge, change)),
        auth_data: toBase64url(await authData(0x45, change, attested)), public_key: publicKey, alg };
    },
    async login(challenge: string, userId: string, change: Change = {}): Promise<PasskeyAssertion> {
      if (change.count !== undefined) count = change.count;
      const client = clientData('webauthn.get', challenge, change);
      const auth = await authData(0x05, change);
      const signed = new Uint8Array(await crypto.subtle.sign(alg === -7 ? { name: 'ECDSA', hash: 'SHA-256' } : algorithm,
        pair.privateKey, join(auth, await digest(client))));
      return { id, client_data: toBase64url(client), auth_data: toBase64url(auth),
        signature: toBase64url(alg === -7 ? toDer(signed) : signed), user_handle: toBase64url(utf8(userId)) };
    },
  };
}

describe.each(['memory', 'D1 SQL'] as const)('パスキー (%s)', (kind) => {
  let fixture: ReturnType<typeof sqliteStores> | undefined, stores: Stores, app: ReturnType<typeof createApp>;
  let now: Date, cookie: string, other: string;

  beforeEach(async () => {
    now = new Date('2026-12-22T00:00:00.000Z');
    fixture = kind === 'D1 SQL' ? sqliteStores() : undefined;
    stores = fixture?.stores ?? createMemoryStores();
    app = createApp({ stores, now: () => now });
    for (const id of ['owner', 'other']) {
      await stores.users.create({ id, email: `${id}@example.com`, password_hash: passwordHash.hash, password_salt: passwordHash.salt,
        password_iterations: passwordHash.iterations, created_at: now.toISOString() });
    }
    cookie = 'xb_session=' + await createSession(stores.sessions, 'owner', now);
    other = 'xb_session=' + await createSession(stores.sessions, 'other', now);
  });
  afterEach(() => fixture?.close());

  const send = (path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}, base = origin) =>
    app.request(`${base}/api/${path}`, { method, headers: { Origin: base, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const api = (path: string, method = 'GET', body?: unknown, who = cookie, base = origin) => send(path, method, body, { Cookie: who }, base);

  async function registerChallenge(who = cookie, base = origin): Promise<string> {
    const response = await api('passkeys/options', 'POST', { password }, who, base);
    expect(response.status).toBe(200);
    return (await response.json()).challenge;
  }
  async function loginChallenge(base = origin): Promise<string> {
    const response = await send('auth/passkey/options', 'POST', {}, {}, base);
    expect(response.status).toBe(200);
    return (await response.json()).challenge;
  }
  const add = async (body: PasskeyRegistration, who = cookie, base = origin) => api('passkeys', 'POST', body, who, base);
  const login = (body: unknown, base = origin) => send('auth/passkey', 'POST', body, {}, base);
  async function registered(alg: -7 | -257 = -7) {
    const key = await device(alg);
    expect((await add(await key.register(await registerChallenge()))).status).toBe(201);
    return key;
  }
  async function rejected(response: Response) {
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: loginError });
    expect(response.headers.get('Set-Cookie')).toBeNull();
  }
  async function notAdded(response: Response) {
    expect(response.status).toBe(400);
    expect(await stores.passkeys.list('owner')).toEqual([]);
  }

  it.each([-7, -257] as const)('alg %i: 登録 → ログイン → クッキーで me が 200', async (alg) => {
    const key = await registered(alg);
    const listed = await (await api('passkeys')).json();
    expect(listed).toEqual({ rp_id: rpId, passkeys: [{ id: key.id, name: '端末', rp_id: rpId, created_at: now.toISOString(), last_used_at: null }] });
    const response = await login(await key.login(await loginChallenge(), 'owner'));
    expect(response.status).toBe(200);
    expect((await response.json()).user).toMatchObject({ id: 'owner', email: 'owner@example.com' });
    const set = response.headers.get('Set-Cookie')!;
    expect(set).toMatch(/^xb_session=[A-Za-z0-9_-]{43};/);
    for (const flag of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']) expect(set).toContain(flag);
    const me = await api('auth/me', 'GET', undefined, set.split(';')[0]!);
    expect(me.status).toBe(200);
    expect((await me.json()).user.id).toBe('owner');
    expect((await stores.passkeys.find(key.id))?.last_used_at).toBe(now.toISOString());
  });

  it('options の中身: 利用者の印・メール・同じ住所の登録済み', async () => {
    const key = await registered();
    const body = await (await api('passkeys/options', 'POST', { password })).json();
    expect(body).toMatchObject({ rp_id: rpId, user: { id: toBase64url(utf8('owner')), name: 'owner@example.com' }, exclude: [key.id] });
    const elsewhere = await (await api('passkeys/options', 'POST', { password }, cookie, otherOrigin)).json();
    expect(elsewhere).toMatchObject({ rp_id: otherRp, exclude: [] });
  });

  it('ログイン: 別の origin・別の住所で登録した鍵・type 違いは断る', async () => {
    const key = await registered();
    await rejected(await login(await key.login(await loginChallenge(), 'owner', { origin: otherOrigin })));
    await rejected(await login(await key.login(await loginChallenge(otherOrigin), 'owner', { origin: otherOrigin, rpId: otherRp }), otherOrigin));
    await rejected(await login(await key.login(await loginChallenge(), 'owner', { rpId: otherRp })));
    await rejected(await login(await key.login(await loginChallenge(), 'owner', { type: 'webauthn.create' })));
    for (const crossOrigin of [true, 'false', 'true', 0, null]) {
      await rejected(await login(await key.login(await loginChallenge(), 'owner', { crossOrigin })));
    }
    await rejected(await login(await key.login(await loginChallenge(), 'owner', { topOrigin: origin })));
    // crossOrigin の欄が無い応答は通る。
    expect((await login(await key.login(await loginChallenge(), 'owner', { crossOrigin: undefined }))).status).toBe(200);
  });

  it('BE なしの BS は断る。BE は登録のときと同じでなければ断る', async () => {
    const key = await device();
    await notAdded(await add(await key.register(await registerChallenge(), { flags: 0x55 })));
    const single = await registered();
    await rejected(await login(await single.login(await loginChallenge(), 'owner', { flags: 0x15 })));
    await rejected(await login(await single.login(await loginChallenge(), 'owner', { flags: 0x0d })));
    const synced = await device();
    expect((await add(await synced.register(await registerChallenge(), { flags: 0x4d }))).status).toBe(201);
    expect((await stores.passkeys.find(synced.id))?.backup_eligible).toBe(1);
    expect((await stores.passkeys.find(single.id))?.backup_eligible).toBe(0);
    await rejected(await login(await synced.login(await loginChallenge(), 'owner', { flags: 0x05 })));
    for (const flags of [0x0d, 0x1d]) {
      expect((await login(await synced.login(await loginChallenge(), 'owner', { flags }))).status).toBe(200);
    }
  });

  it.each([-7, -257] as const)('alg %i: auth_data の鍵が空・別の鍵・alg 違い・余り・キーの重複なら登録を断る', async (alg) => {
    const key = await device(alg), another = await device(alg);
    const wrongAlg = coseMap(key.entries.map(([k, v]) => [k, k === 3 ? (alg === -7 ? -257 : -7) : v]));
    const wrongType = coseMap(key.entries.map(([k, v]) => [k, k === 1 ? (alg === -7 ? 3 : 2) : v]));
    for (const cose of [Uint8Array.of(0xa0), another.cose, wrongAlg, wrongType, join(key.cose, [0]),
      coseMap([...key.entries, key.entries[0]!]), key.cose.slice(0, -1)]) {
      await notAdded(await add(await key.register(await registerChallenge(), { cose })));
    }
    // 別送の公開鍵だけを別の鍵にしても断る。
    await notAdded(await add({ ...await key.register(await registerChallenge()), public_key: another.publicKey }));
    // ED があるのに後ろが無ければ断り、あれば中を読まずに通す。
    await notAdded(await add(await key.register(await registerChallenge(), { flags: 0xc5 })));
    expect((await add(await key.register(await registerChallenge(), { flags: 0xc5, cose: join(key.cose, [0xa0]) }))).status).toBe(201);
  });

  it('登録: RS256 の公開指数が 65537 でなければ断る', async () => {
    const key = await device(-257, 2048, [3]);
    await notAdded(await add(await key.register(await registerChallenge())));
  });

  it('読んだあとで同じ id が登録し直されたら、use は false', async () => {
    const key = await registered();
    const read = (await stores.passkeys.find(key.id))!;
    const another = await device();
    for (const change of [{ public_key: another.publicKey }, { user_id: 'other' }, { rp_id: otherRp }]) {
      const current = (await stores.passkeys.find(key.id))!;
      expect(await stores.passkeys.remove(current.user_id, key.id)).toBe(true);
      expect(await stores.passkeys.add({ ...read, ...change })).toBe('created');
      expect(await stores.passkeys.use(read, 1, now.toISOString())).toBe(false);
      expect(await stores.passkeys.find(key.id)).toMatchObject({ sign_count: 0, last_used_at: null });
    }
  });

  it('ログイン: UV なし・UP なしは断る', async () => {
    const key = await registered();
    await rejected(await login(await key.login(await loginChallenge(), 'owner', { flags: 0x01 })));
    await rejected(await login(await key.login(await loginChallenge(), 'owner', { flags: 0x04 })));
  });

  it('ログイン: 期限切れ・登録用・別の住所用・手を加えた合言葉は断る', async () => {
    const key = await registered();
    const expired = await loginChallenge();
    now = new Date(now.getTime() + 5 * 60_000);
    await rejected(await login(await key.login(expired, 'owner')));
    await rejected(await login(await key.login(await registerChallenge(), 'owner')));
    await rejected(await login(await key.login(await loginChallenge(otherOrigin), 'owner')));
    await rejected(await login(await key.login(flip(await loginChallenge()), 'owner')));
    await rejected(await login(await key.login(toBase64url(new Uint8Array(56)), 'owner')));
  });

  it('ログイン: 合言葉は 1 回だけ（同時でも 1 つだけ通る）', async () => {
    const key = await registered();
    const body = await key.login(await loginChallenge(), 'owner');
    expect((await login(body)).status).toBe(200);
    await rejected(await login(body));
    const twice = await key.login(await loginChallenge(), 'owner');
    expect((await Promise.all([login(twice), login(twice)])).map((r) => r.status).sort()).toEqual([200, 401]);
  });

  it('ログイン: 署名の 1 ビット違い・user_handle の違いとなし・知らない credential は断る', async () => {
    for (const alg of [-7, -257] as const) {
      const key = await registered(alg);
      const body = await key.login(await loginChallenge(), 'owner');
      await rejected(await login({ ...body, signature: flip(body.signature) }));
      await rejected(await login({ ...body, user_handle: toBase64url(utf8('other')) }));
      await rejected(await login({ ...body, user_handle: '' }));
      await rejected(await login({ ...body, user_handle: null }));
      await rejected(await login({ ...body, user_handle: undefined }));
      await rejected(await login({ ...body, id: toBase64url(new Uint8Array(32)) }));
      // 断った要求は合言葉を使わないので、正しい中身はまだ通る。
      expect((await login(body)).status).toBe(200);
    }
  });

  it('ログイン: 署名の回数が戻った・同じままは断る', async () => {
    const key = await registered();
    expect((await login(await key.login(await loginChallenge(), 'owner', { count: 5 }))).status).toBe(200);
    for (const count of [5, 4, 0]) await rejected(await login(await key.login(await loginChallenge(), 'owner', { count })));
    expect((await login(await key.login(await loginChallenge(), 'owner', { count: 6 }))).status).toBe(200);
    expect((await stores.passkeys.find(key.id))?.sign_count).toBe(6);
  });

  it('署名の回数は保管の側でも 1 つの書き込みで確かめる', async () => {
    const key = await registered();
    const at = now.toISOString(), read = (await stores.passkeys.find(key.id))!;
    expect(await stores.passkeys.use(read, 0, at)).toBe(true);
    expect(await stores.passkeys.use(read, 3, at)).toBe(true);
    for (const count of [3, 2, 0]) expect(await stores.passkeys.use(read, count, at)).toBe(false);
  });

  it('ログイン: 長すぎる欄・余りビットのある base64url・形の崩れた DER は断る', async () => {
    const key = await registered();
    const body = await key.login(await loginChallenge(), 'owner');
    for (const [field, size] of [['client_data', 2001], ['auth_data', 2001], ['signature', 1101], ['id', 1024]] as const) {
      await rejected(await login({ ...body, [field]: toBase64url(new Uint8Array(size)) }));
    }
    for (const field of ['id', 'client_data', 'auth_data', 'signature'] as const) {
      await rejected(await login({ ...body, [field]: body[field] + '=' }));
    }
    // 32 バイトの ID は最後の字の下 2 ビットが余り。立てると同じ値の別の書き方になる。
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const spare = body.id.slice(0, -1) + alphabet[alphabet.indexOf(body.id.at(-1)!) + 1];
    await rejected(await login({ ...body, id: spare }));
    const der = fromBase64url(body.signature, 1100)!;
    await rejected(await login({ ...body, signature: toBase64url(join(der, [0])) }));
    await rejected(await login({ ...body, signature: toBase64url(fromBase64url(body.signature, 1100)!.slice(0, -1)) }));
    expect((await login(body)).status).toBe(200);
  });

  it('登録: origin・rp_id・type・UP・UV・AT・crossOrigin の違いは断る', async () => {
    const key = await device();
    for (const change of [{ origin: otherOrigin }, { rpId: otherRp }, { type: 'webauthn.get' }, { flags: 0x41 }, { flags: 0x44 },
      { flags: 0x05 }, { crossOrigin: true }]) {
      await notAdded(await add(await key.register(await registerChallenge(), change)));
    }
  });

  it('登録: 期限切れ・ログイン用・ほかの人の合言葉は断る。使い回しも断る', async () => {
    const key = await device();
    const expired = await registerChallenge();
    now = new Date(now.getTime() + 5 * 60_000);
    await notAdded(await add(await key.register(expired)));
    await notAdded(await add(await key.register(await loginChallenge())));
    await notAdded(await add(await key.register(await registerChallenge(other))));
    const challenge = await registerChallenge();
    expect((await add(await key.register(challenge))).status).toBe(201);
    const second = await device();
    expect((await add(await second.register(challenge))).status).toBe(400);
    expect(await stores.passkeys.list('owner')).toHaveLength(1);
  });

  it('登録: alg が決まり以外・鍵の種類違い・短い RSA・読めない鍵・ID 違いは断る', async () => {
    const key = await device();
    const rsa = await device(-257);
    const short = await device(-257, 1024);
    const body = async () => key.register(await registerChallenge());
    for (const alg of [-8, -35, 0, '-7']) await notAdded(await api('passkeys', 'POST', { ...await body(), alg }));
    await notAdded(await add({ ...await body(), alg: -257 }));
    await notAdded(await add({ ...await body(), public_key: rsa.publicKey }));
    await notAdded(await add(await short.register(await registerChallenge())));
    await notAdded(await add({ ...await body(), public_key: toBase64url(new Uint8Array(91)) }));
    await notAdded(await add({ ...await body(), id: rsa.id }));
    for (const [field, size] of [['id', 1024], ['client_data', 2001], ['auth_data', 2001], ['public_key', 1201]] as const) {
      await notAdded(await add({ ...await body(), [field]: toBase64url(new Uint8Array(size)) }));
    }
    const short36 = await body();
    await notAdded(await add({ ...short36, auth_data: toBase64url(fromBase64url(short36.auth_data, 2000)!.slice(0, 36)) }));
    const cut = await body();
    await notAdded(await add({ ...cut, auth_data: toBase64url(fromBase64url(cut.auth_data, 2000)!.slice(0, 60)) }));
  });

  it('登録: 名前は 1〜60 字・余分な欄は 400', async () => {
    const key = await device();
    for (const name of ['', '   ', 'あ'.repeat(61)]) await notAdded(await add(await key.register(await registerChallenge(), {}, name)));
    await notAdded(await api('passkeys', 'POST', { ...await key.register(await registerChallenge()), extra: 1 }));
    expect((await add(await key.register(await registerChallenge(), {}, 'あ'.repeat(60)))).status).toBe(201);
    expect((await api('passkeys/options', 'POST', { password, extra: 1 })).status).toBe(400);
    expect((await send('auth/passkey/options', 'POST', { extra: 1 })).status).toBe(400);
    expect((await login({ ...await key.login(await loginChallenge(), 'owner'), extra: 1 })).status).toBe(400);
  });

  it('パスワード違いの options は 403。ログインは切れない', async () => {
    for (const wrong of ['wrong password!', '', 'x'.repeat(201)]) {
      const response = await api('passkeys/options', 'POST', { password: wrong });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'パスワードが正しくありません。' });
    }
    expect((await api('passkeys/options', 'POST', {})).status).toBe(400);
    expect((await api('auth/me')).status).toBe(200);
  });

  it('同じ credential ID は 409、11 件目は 400（同時に足しても 10 件まで）', async () => {
    const first = await registered();
    expect((await add(await first.register(await registerChallenge()))).status).toBe(409);
    // ほかの人の行にある ID でも同じ（持ち主は入れ替わらない）。
    expect((await add(await first.register(await registerChallenge(other)), other)).status).toBe(409);
    expect((await stores.passkeys.find(first.id))?.user_id).toBe('owner');
    for (let i = 1; i < 9; i++) await registered();
    const early = await registerChallenge(); // 10 件になる前にもらった合言葉
    const keys = [await device(), await device()];
    const bodies = [await keys[0]!.register(await registerChallenge()), await keys[1]!.register(await registerChallenge())];
    expect((await Promise.all(bodies.map((body) => add(body)))).map((r) => r.status).sort()).toEqual([201, 400]);
    const response = await add(await (await device()).register(early));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toContain('10 件まで');
    expect(await stores.passkeys.list('owner')).toHaveLength(10);
    // 10 件あれば合言葉を出さない（別の住所でも同じ）。パスワードの確かめが先。
    for (const base of [origin, otherOrigin]) {
      const options = await api('passkeys/options', 'POST', { password }, cookie, base);
      expect(options.status).toBe(400);
      expect(await options.json()).toEqual({ error: 'パスキーは 10 件までです。使っていない物を消してください。' });
    }
    expect((await api('passkeys/options', 'POST', { password: 'wrong password!' })).status).toBe(403);
  });

  it('消す: 他人の物は 404。自分の物は 204 でログインできなくなる', async () => {
    const key = await registered();
    expect((await api('passkeys/' + key.id, 'DELETE', undefined, other)).status).toBe(404);
    expect((await (await api('passkeys', 'GET', undefined, other)).json()).passkeys).toEqual([]);
    expect(await stores.passkeys.find(key.id)).not.toBeNull();
    expect((await api('passkeys/' + key.id, 'DELETE')).status).toBe(204);
    await rejected(await login(await key.login(await loginChallenge(), 'owner')));
    expect((await api('passkeys/' + key.id, 'DELETE')).status).toBe(404);
  });

  it('ログインなし・AI の鍵では /api/passkeys を使えない', async () => {
    const key = await registered();
    const created = await (await api('keys', 'POST', { name: 'AI' })).json();
    const routes = [['passkeys', 'GET'], ['passkeys/options', 'POST', { password }], ['passkeys', 'POST', {}], ['passkeys/' + key.id, 'DELETE']] as const;
    for (const [path, method, body] of routes) {
      expect((await send(path, method, body)).status).toBe(401);
      expect((await send(path, method, body, { Authorization: 'Bearer ' + created.secret })).status).toBe(401);
      expect((await send(path, method, body, { Authorization: 'Bearer ' + created.secret, Cookie: cookie })).status).toBe(401);
    }
    expect(await stores.passkeys.list('owner')).toHaveLength(1);
  });

  it('別の送信元からの POST は 403（ログイン前の窓口も）', async () => {
    for (const path of ['auth/passkey/options', 'auth/passkey']) {
      expect((await send(path, 'POST', {}, { Origin: 'https://evil.example' })).status).toBe(403);
    }
  });

  it('ログイン前の options は何度呼んでも、増えるのは秘密の 1 行だけ', async () => {
    if (!fixture) {
      const secret = await stores.passkeys.secret();
      await loginChallenge();
      expect(await stores.passkeys.secret()).toBe(secret);
      return;
    }
    const counts = () => Object.fromEntries(fixture!.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      .map(({ name }) => [String(name), Number(fixture!.sqlite.prepare(`SELECT COUNT(*) AS n FROM "${String(name)}"`).get()!.n)]));
    const before = counts();
    const challenges = new Set<string>();
    for (let i = 0; i < 5; i++) challenges.add(await loginChallenge());
    expect(challenges.size).toBe(5);
    expect(counts()).toEqual({ ...before, passkey_secret: 1 });
  });

  it('期限の切れた使用済みの合言葉は消える', async () => {
    const key = await registered();
    now = new Date(now.getTime() + 10 * 60_000);
    expect((await login(await key.login(await loginChallenge(), 'owner'))).status).toBe(200);
    if (fixture) expect(fixture.sqlite.prepare('SELECT COUNT(*) AS n FROM passkey_used_challenges').get()!.n).toBe(1);
  });

  it('使用済みの記録は期限の 1 分後まで残り、そのあと消える', async () => {
    const expires = '2026-12-22T00:05:00.000Z';
    const consume = (at: string) => stores.passkeys.consumeChallenge('hash', expires, at);
    expect(await consume('2026-12-22T00:00:00.000Z')).toBe(true);
    expect(await consume('2026-12-22T00:05:59.999Z')).toBe(false);
    // もう一度使える＝消えている。
    expect(await consume('2026-12-22T00:06:00.000Z')).toBe(true);
  });
});

it('DER は決まりどおりの形だけを読む', () => {
  const pad = (...tail: number[]) => [...new Array<number>(32 - tail.length).fill(0), ...tail];
  const der = (r: number[], s: number[]) => Uint8Array.from([0x30, r.length + s.length + 4, 2, r.length, ...r, 2, s.length, ...s]);
  expect([...derToRaw(der([1], [0, 0x80]))!]).toEqual([...pad(1), ...pad(0x80)]);
  const full = new Array<number>(32).fill(0xff);
  expect([...derToRaw(der([0, ...full], [0, ...full]))!]).toEqual([...full, ...full]);
  const good = der([1, 2], [3, 4]);
  const bad: Uint8Array[] = [
    Uint8Array.from([...good, 0]), // 後ろの余り
    Uint8Array.from([0x30, good.length - 1, ...good.slice(2), 0]), // 中の余り
    der([0x80], [1]), der([1], [0x80]), // 負の数
    der([0, 1], [1]), der([1], [0, 0x7f]), // 余分な 0
    der(new Array<number>(33).fill(1), [1]), der([0, ...full, 1], [1]), // 長すぎ
    der([], [1, 2]), Uint8Array.from([0x31, ...good.slice(1)]), Uint8Array.from([0x30, 0x81, good.length - 2, ...good.slice(2)]),
    good.slice(0, -1), new Uint8Array(0),
  ];
  for (const value of bad) expect(derToRaw(value), [...value].join(',')).toBeNull();
});

it('COSE の鍵は、最短の書き方の定義長の map だけを読む', () => {
  // rpIdHash〜AAGUID の 53 バイト、長さ 1 の credential ID、そのあとに鍵。
  const read = (...cose: number[]) => attestedCredential(join(new Array<number>(53).fill(0), [0, 1, 9], cose), 0x45);
  expect([...read(0xa2, 0x01, 0x02, 0x20, 0x41, 0x07)!.cose]).toEqual([[1, 2], [-1, Uint8Array.of(7)]]);
  expect(read(0xa0)!.cose.size).toBe(0);
  for (const bad of [
    [0xa1, 0x18, 0x01, 0x02], [0xa1, 0x01, 0x19, 0x00, 0x18], [0xa1, 0x01, 0x58, 0x01, 0x00], [0xb8, 0x00], // 最短でない
    [0xbf, 0xff], [0xa1, 0x01, 0x5f, 0xff], // 不定長
    [0xa1, 0x01, 0x42, 0x00], [0xa1, 0x01], [0xa1, 0x01, 0x19, 0x01], [], // 範囲外
    [0xa1, 0x41, 0x00, 0x01], [0xa1, 0x01, 0x61, 0x61], [0xa1, 0x01, 0xf5], [0x80], // ほかの型
    [0xa2, 0x01, 0x02, 0x01, 0x02], // 同じキーが 2 回
    [0xb1, ...Array.from({ length: 17 }, (_, i) => [i, 0]).flat()], // 17 項目
  ]) expect(read(...bad), bad.join(',')).toBeNull();
});

it('base64url は = なし・余りのビットが 0 の物だけ', () => {
  expect([...fromBase64url('AQ', 8)!]).toEqual([1]);
  for (const bad of ['AR', 'AQ==', 'A', '', 'A+', 'A/', ' AQ', null, 1]) expect(fromBase64url(bad, 8)).toBeNull();
  expect(fromBase64url(toBase64url(new Uint8Array(9)), 8)).toBeNull();
});

describe('画面', () => {
  afterEach(() => vi.unstubAllGlobals());
  const stubSupport = (credentials: object = {}) => {
    vi.stubGlobal('window', { PublicKeyCredential: class {} });
    vi.stubGlobal('navigator', { credentials });
  };

  it('対応なしなら案内の文を出し、足すボタンは出さない', () => {
    vi.stubGlobal('window', {});
    expect(passkeySupported()).toBe(false);
    const html = renderToStaticMarkup(createElement(PasskeySettings));
    expect(html).toContain('この画面ではパスキーを使えません。パソコンかスマホのブラウザで開いてください。');
    expect(html).not.toContain('<form');
    expect(html).toContain('パスワードでのログインは、これまでどおり使えます。');
  });
  it('対応ありなら足す欄を出す', () => {
    stubSupport();
    expect(passkeySupported()).toBe(true);
    const html = renderToStaticMarkup(createElement(PasskeySettings));
    expect(html).toContain('パスキーを足す</button>');
    expect(html).not.toContain('この画面ではパスキーを使えません');
  });
  it('画面の base64url の変換（手で書いた固定値）', () => {
    for (const [bytes, text] of [[[0xfb, 0xff], '-_8'], [[0xfb, 0xef, 0xbe], '----'], [[0xff, 0xff, 0xff], '____'],
      [[0x66], 'Zg'], [[0x66, 0x6f], 'Zm8'], [[0x66, 0x6f, 0x6f], 'Zm9v'], [[0x00], 'AA']] as const) {
      expect(clientEncode(Uint8Array.from(bytes))).toBe(text);
      expect([...clientDecode(text)]).toEqual([...bytes]);
    }
  });
  it('端末への頼み方と、返った物の変換', async () => {
    const buffer = (...values: number[]) => Uint8Array.from(values).buffer;
    const create = vi.fn(async (_options: CredentialCreationOptions) => ({ rawId: buffer(0xfb, 0xff), response: {
      clientDataJSON: buffer(0x66, 0x6f, 0x6f), getAuthenticatorData: () => buffer(0xfb, 0xef, 0xbe),
      getPublicKey: () => buffer(0xff, 0xff, 0xff), getPublicKeyAlgorithm: () => -7,
    } }));
    const get = vi.fn(async (_options: CredentialRequestOptions) => ({ rawId: buffer(0xfb, 0xff), response: {
      clientDataJSON: buffer(0x66, 0x6f, 0x6f), authenticatorData: buffer(0xfb, 0xef, 0xbe), signature: buffer(0x66), userHandle: null,
    } }));
    stubSupport({ create, get });
    expect(await createPasskey({ challenge: 'Zm8', rp_id: rpId, user: { id: 'AA', name: 'a@example.com' }, exclude: ['-_8'] }))
      .toEqual({ id: '-_8', client_data: 'Zm9v', auth_data: '----', public_key: '____', alg: -7 });
    const made = create.mock.calls[0]![0].publicKey!;
    expect(made).toMatchObject({ attestation: 'none', timeout: 300000, rp: { id: rpId },
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' } });
    expect(made.pubKeyCredParams.map((p) => p.alg)).toEqual([-7, -257]);
    expect(made.challenge).toEqual(Uint8Array.of(0x66, 0x6f));
    expect(made.user.id).toEqual(Uint8Array.of(0));
    expect(made.excludeCredentials).toEqual([{ type: 'public-key', id: Uint8Array.of(0xfb, 0xff) }]);
    expect(await getPasskey({ challenge: 'Zm8', rp_id: rpId }))
      .toEqual({ id: '-_8', client_data: 'Zm9v', auth_data: '----', signature: 'Zg', user_handle: null });
    const asked = get.mock.calls[0]![0].publicKey!;
    expect(asked).toMatchObject({ rpId, userVerification: 'required' });
    expect(asked.challenge).toEqual(Uint8Array.of(0x66, 0x6f));
    expect(asked.allowCredentials).toBeUndefined();
  });
  it('古いブラウザとエラーの文', async () => {
    stubSupport({ create: async () => ({ rawId: new ArrayBuffer(1), response: { clientDataJSON: new ArrayBuffer(1) } }) });
    await expect(createPasskey({ challenge: 'AQ', rp_id: rpId, user: { id: 'AQ', name: 'a' }, exclude: [] }))
      .rejects.toBeInstanceOf(PasskeyUnsupportedError);
    const named = (name: string) => Object.assign(new Error(), { name });
    expect(passkeyErrorMessage(new PasskeyUnsupportedError(), 'register')).toBe('このブラウザでは登録できません。');
    expect(passkeyErrorMessage(named('NotAllowedError'), 'login')).toBe('取り消されたか、時間切れになりました。もう一度お試しください。');
    expect(passkeyErrorMessage(named('InvalidStateError'), 'register')).toBe('この端末のパスキーは、もう登録してあります。');
    expect(passkeyErrorMessage(new ApiError(loginError, 401), 'login')).toBe(loginError);
  });
});
