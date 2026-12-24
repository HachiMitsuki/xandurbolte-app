// パスキー（WebAuthn）の暗号とバイト列の部品。ライブラリは使わず WebCrypto だけで書く。

type Bytes = Uint8Array<ArrayBuffer>;
const encoder = new TextEncoder();

export const CHALLENGE_MS = 5 * 60_000;
export const PASSKEY_LIMITS = { clientData: 2000, authData: 2000, publicKey: 1200, signature: 1100, credentialId: 1023 } as const;
export type PasskeyAlg = -7 | -257;

export function toBase64url(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * base64url（= なし）を読む。1〜max バイトでなければ null。
 * 読んだ物を書き直して同じ文字列にならない物（余りのビットが 0 でない等）は断る（同じ値の別の書き方を許さない）。
 */
export function fromBase64url(value: unknown, max: number): Bytes | null {
  if (typeof value !== 'string' || !value || value.length > Math.ceil(max * 4 / 3) || value.length % 4 === 1
    || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const bytes = Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  return bytes.length <= max && toBase64url(bytes) === value ? bytes : null;
}

export async function sha256(data: Bytes): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}

function concat(...parts: Uint8Array[]): Bytes {
  const result = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.length; }
  return result;
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i]);

const hmacKey = (secret: string) => crypto.subtle.importKey('raw', encoder.encode(secret),
  { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
/** 署名する中身は「用途|rp_id|」＋ 乱数 16 バイト ＋ 期限 8 バイト。 */
const challengeMessage = (purpose: string, rpId: string, body: Uint8Array) => concat(encoder.encode(`${purpose}|${rpId}|`), body);

/** 表に書かずに確かめられる合言葉。乱数 16 ＋ 期限（ms・8・大きい方が先）＋ HMAC 32。 */
export async function createChallenge(secret: string, purpose: string, rpId: string, now: Date, ms = CHALLENGE_MS): Promise<string> {
  const body = new Uint8Array(24);
  crypto.getRandomValues(body.subarray(0, 16));
  new DataView(body.buffer).setBigUint64(16, BigInt(now.getTime() + ms));
  const mac = await crypto.subtle.sign('HMAC', await hmacKey(secret), challengeMessage(purpose, rpId, body));
  return toBase64url(concat(body, new Uint8Array(mac)));
}

/** 長さ・HMAC・期限が合えば、使用済みの記録に使うハッシュと期限を返す。 */
export async function checkChallenge(secret: string, purpose: string, rpId: string, challenge: unknown, now: Date):
  Promise<{ hash: string; expires_at: string } | null> {
  const bytes = fromBase64url(challenge, 56);
  if (!bytes || bytes.length !== 56) return null;
  const body = bytes.slice(0, 24);
  // verify は時間差の出ない比べ方をする。
  if (!await crypto.subtle.verify('HMAC', await hmacKey(secret), bytes.slice(24), challengeMessage(purpose, rpId, body))) return null;
  const expires = Number(new DataView(body.buffer).getBigUint64(16));
  if (!(expires > now.getTime())) return null;
  return { hash: toBase64url(await sha256(bytes)), expires_at: new Date(expires).toISOString() };
}

/** client_data を読み、type・origin が合い、別サイトへの埋め込みでなければ中の challenge（未確認）を返す。 */
export function readClientData(bytes: Bytes, type: 'webauthn.create' | 'webauthn.get', origin: string): string | null {
  let data: unknown;
  try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes)); } catch { return null; }
  if (data === null || typeof data !== 'object') return null;
  const c = data as { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  // 埋め込みは許していないので、topOrigin の欄がある物と、crossOrigin が「無い・false」でない物は断る。
  return c.type === type && c.origin === origin && !('topOrigin' in c) && (c.crossOrigin === undefined || c.crossOrigin === false)
    && typeof c.challenge === 'string' ? c.challenge : null;
}

/** 旗は UP(0x01) と UV(0x04) の両方が要る。BE(0x08) でないのに BS(0x10) なのは矛盾なので断る。 */
export async function readAuthData(bytes: Bytes, rpId: string):
  Promise<{ flags: number; signCount: number; backupEligible: 0 | 1 } | null> {
  if (bytes.length < 37 || !sameBytes(bytes.subarray(0, 32), await sha256(new Uint8Array(encoder.encode(rpId))))) return null;
  const flags = bytes[32]!;
  if ((flags & 0x05) !== 0x05 || (flags & 0x18) === 0x10) return null;
  return { flags, signCount: new DataView(bytes.buffer, bytes.byteOffset).getUint32(33), backupEligible: flags & 0x08 ? 1 : 0 };
}

type CoseKey = Map<number, number | Bytes>;

/**
 * COSE の鍵に要る形だけを読む CBOR の読み手。定義長の map（0〜16 項目）・キーは整数・値は整数かバイト列。
 * 整数と長さは最短の書き方だけ。同じキーが 2 回・範囲外・不定長・ほかの型は null。
 */
function readCoseKey(bytes: Bytes, start: number): { cose: CoseKey; end: number } | null {
  let offset = start;
  /** 先頭の 1 バイトの種類（上位 3 ビット）と、続く数。 */
  const head = (): { major: number; value: number } | null => {
    const first = bytes[offset++];
    if (first === undefined) return null;
    const major = first >> 5, info = first & 0x1f;
    if (info < 24) return { major, value: info };
    if (info > 26) return null;
    const size = 1 << (info - 24);
    if (offset + size > bytes.length) return null;
    let value = 0;
    for (let i = 0; i < size; i++) value = value * 256 + bytes[offset++]!;
    return value >= [24, 0x100, 0x10000][info - 24]! ? { major, value } : null;
  };
  const map = head();
  if (!map || map.major !== 5 || map.value > 16) return null;
  const item = (): number | Bytes | null => {
    const next = head();
    if (!next) return null;
    if (next.major === 0) return next.value;
    if (next.major === 1) return -1 - next.value;
    if (next.major !== 2 || offset + next.value > bytes.length) return null;
    return bytes.slice(offset, offset += next.value);
  };
  const cose: CoseKey = new Map();
  for (let i = 0; i < map.value; i++) {
    const key = item();
    if (typeof key !== 'number' || cose.has(key)) return null;
    const value = item();
    if (value === null) return null;
    cose.set(key, value);
  }
  return { cose, end: offset };
}

/** 登録の auth_data（旗 AT）に入っている credential ID と COSE 公開鍵。形が合わなければ null。 */
export function attestedCredential(bytes: Bytes, flags: number): { id: Bytes; cose: CoseKey } | null {
  // rpIdHash 32 + 旗 1 + 回数 4 + AAGUID 16 + 長さ 2
  if (!(flags & 0x40) || bytes.length < 55) return null;
  const length = new DataView(bytes.buffer, bytes.byteOffset).getUint16(53);
  if (length < 1 || length > PASSKEY_LIMITS.credentialId || bytes.length < 55 + length) return null;
  const key = readCoseKey(bytes, 55 + length);
  // 鍵の後ろに余りがあってよいのは、拡張の旗 ED(0x80) があるときだけ（中は読まない）。
  if (!key || (flags & 0x80 ? key.end >= bytes.length : key.end !== bytes.length)) return null;
  return { id: bytes.slice(55, 55 + length), cose: key.cose };
}

/** SPKI の公開鍵を読む。ES256 は P-256、RS256 は 2048 ビット以上。読めなければ null。 */
export async function importPublicKey(spki: Bytes, alg: PasskeyAlg, extractable = false) {
  try {
    const key = await crypto.subtle.importKey('spki', spki,
      alg === -7 ? { name: 'ECDSA', namedCurve: 'P-256' } : { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, extractable, ['verify']);
    if (alg === -257 && !((key.algorithm as unknown as { modulusLength: number }).modulusLength >= 2048)) return null;
    return key;
  } catch { return null; }
}

/** 別送の公開鍵（SPKI）と、auth_data の中の COSE 鍵が同じ鍵か。RS256 の公開指数は 65537 だけ。 */
export async function samePublicKey(spki: Bytes, alg: PasskeyAlg, cose: CoseKey): Promise<boolean> {
  const key = await importPublicKey(spki, alg, true);
  if (!key) return false;
  const jwk = await crypto.subtle.exportKey('jwk', key) as { x?: string; y?: string; n?: string; e?: string };
  /** COSE のバイト列が JWK の値（base64url）と同じか。 */
  const same = (label: number, expected: string | undefined) => {
    const value = cose.get(label);
    return value instanceof Uint8Array && toBase64url(value) === expected;
  };
  // COSE の番号: 1=kty、3=alg。EC は -1=crv・-2=x・-3=y、RSA は -1=n・-2=e。
  if (cose.get(3) !== alg) return false;
  if (alg === -7) return cose.get(1) === 2 && cose.get(-1) === 1 && same(-2, jwk.x) && same(-3, jwk.y);
  return cose.get(1) === 3 && same(-1, jwk.n) && jwk.e === 'AQAB' && same(-2, jwk.e);
}

/**
 * ES256 の署名（DER の SEQUENCE{INTEGER r, INTEGER s}）を r‖s の 64 バイトに直す。
 * DER の決まりどおりの形だけを受ける（余り・負の数・長すぎ・余分な 0 は null）。
 */
export function derToRaw(der: Uint8Array): Bytes | null {
  // P-256 の署名は全体が 72 バイトまでなので、長さは 1 バイトの書き方だけ。
  if (der.length < 8 || der.length > 72 || der[0] !== 0x30 || der[1] !== der.length - 2) return null;
  const raw = new Uint8Array(64);
  let offset = 2;
  for (const end of [32, 64]) {
    const length = der[offset + 1];
    if (der[offset] !== 0x02 || length === undefined || length < 1 || length > 33 || offset + 2 + length > der.length) return null;
    let value = der.subarray(offset + 2, offset + 2 + length);
    if (value[0]! & 0x80) return null;
    if (value[0] === 0 && length > 1) {
      if (!(value[1]! & 0x80)) return null;
      value = value.subarray(1);
    }
    if (value.length > 32) return null;
    raw.set(value, end - value.length);
    offset += 2 + length;
  }
  return offset === der.length ? raw : null;
}

/** 署名の対象は auth_data ‖ SHA-256(client_data)。 */
export async function verifyAssertion(spki: Bytes, alg: PasskeyAlg, signature: Bytes, authData: Bytes, clientData: Bytes): Promise<boolean> {
  const key = await importPublicKey(spki, alg);
  const value = alg === -7 ? derToRaw(signature) : signature;
  if (!key || !value) return false;
  return crypto.subtle.verify(alg === -7 ? { name: 'ECDSA', hash: 'SHA-256' } : { name: 'RSASSA-PKCS1-v1_5' },
    key, value, concat(authData, await sha256(clientData)));
}
