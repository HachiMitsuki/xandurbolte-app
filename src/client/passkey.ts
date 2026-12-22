import type { PasskeyAssertion, PasskeyLoginOptions, PasskeyRegistration, PasskeyRegistrationOptions } from '../shared/passkey';
import { ApiError } from './api';

const TIMEOUT_MS = 5 * 60_000;

export function toBase64url(data: ArrayBuffer | Uint8Array): string {
  let text = '';
  for (const byte of new Uint8Array(data)) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
}

export function passkeySupported(): boolean {
  return typeof window !== 'undefined' && !!window.PublicKeyCredential && typeof navigator !== 'undefined' && !!navigator.credentials;
}

export class PasskeyUnsupportedError extends Error {}

/** 端末にパスキーを作らせて、サーバーへ送る形にする。 */
export async function createPasskey(options: PasskeyRegistrationOptions): Promise<Omit<PasskeyRegistration, 'name'>> {
  const credential = await navigator.credentials.create({ publicKey: {
    challenge: fromBase64url(options.challenge),
    rp: { id: options.rp_id, name: 'Yuirelay' },
    user: { id: fromBase64url(options.user.id), name: options.user.name, displayName: options.user.name },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
    excludeCredentials: options.exclude.map((id) => ({ type: 'public-key' as const, id: fromBase64url(id) })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    attestation: 'none',
    timeout: TIMEOUT_MS,
  } }) as PublicKeyCredential | null;
  const response = credential?.response as AuthenticatorAttestationResponse | undefined;
  if (!credential || !response || typeof response.getPublicKey !== 'function' || typeof response.getAuthenticatorData !== 'function'
    || typeof response.getPublicKeyAlgorithm !== 'function') throw new PasskeyUnsupportedError();
  const publicKey = response.getPublicKey();
  if (!publicKey) throw new PasskeyUnsupportedError();
  return {
    id: toBase64url(credential.rawId), client_data: toBase64url(response.clientDataJSON),
    auth_data: toBase64url(response.getAuthenticatorData()), public_key: toBase64url(publicKey), alg: response.getPublicKeyAlgorithm(),
  };
}

/** この住所のパスキーを端末に選ばせて、サーバーへ送る形にする。 */
export async function getPasskey(options: PasskeyLoginOptions): Promise<PasskeyAssertion> {
  const credential = await navigator.credentials.get({ publicKey: {
    challenge: fromBase64url(options.challenge), rpId: options.rp_id, userVerification: 'required', timeout: TIMEOUT_MS,
  } }) as PublicKeyCredential | null;
  if (!credential) throw new PasskeyUnsupportedError();
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    id: toBase64url(credential.rawId), client_data: toBase64url(response.clientDataJSON),
    auth_data: toBase64url(response.authenticatorData), signature: toBase64url(response.signature),
    user_handle: response.userHandle ? toBase64url(response.userHandle) : null,
  };
}

export function passkeyErrorMessage(cause: unknown, action: 'login' | 'register'): string {
  if (cause instanceof ApiError) return cause.message;
  if (cause instanceof PasskeyUnsupportedError) return action === 'register' ? 'このブラウザでは登録できません。' : 'このブラウザではパスキーでログインできません。';
  const name = cause instanceof Error ? cause.name : '';
  if (name === 'NotAllowedError') return '取り消されたか、時間切れになりました。もう一度お試しください。';
  if (name === 'InvalidStateError' && action === 'register') return 'この端末のパスキーは、もう登録してあります。';
  return '処理に失敗しました。もう一度お試しください。';
}
