import type { ClaudeRequest, RequestVia } from './claude-requests';

export interface SignedRequest {
  payload: string;
  signature: string;
  key_id: string;
}
export interface SignerOffer {
  id: string;
  name: string;
  kty: 'RSA';
  n: string;
  e: string;
  key_id: string;
  created_at: string;
}
export type OfferSummary = Omit<SignerOffer, 'kty' | 'n' | 'e'> & { fingerprint: string };
export interface SigningDraft extends Pick<ClaudeRequest, 'goal_id' | 'requested_by' | 'text' | 'check_command' | 'model' | 'effort' | 'created_at'> {
  request_id: string;
  kind: 'request' | 'reply';
  account_id: string;
  target: string;
  machine_name: string;
  goal_title: string;
  team: { id: string; name: string } | null;
  request_text: string;
  /** 返事だけ: 署名済みの元の依頼の payload（そのままの文字列）。新しい依頼では null。 */
  request_payload: string | null;
  /**
   * 今回署名する文（text）を書いた人と口。依頼なら requested_by と同じ人、返事なら返事を書いた人（依頼した人と別のことがある）。
   * 署名の画面は、口が app でなければ「AI などが書いた文」と注意を出す。署名には入らない表示用の記録（docs §3）。
   * unknown は口の記録が無い返事（この欄ができる前の物）。
   */
  written_by: string;
  written_via: RequestVia | 'unknown';
}
/** 書いた人の記録が無い返事に出す名前。 */
export const unknownWriter = '（記録がありません）';

/** 文字列（UTF-8）の SHA-256 を小文字の 16 進 64 字で。返事の request_sha256 に使う（docs §2）。 */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export const signerKeyId = (n: string, e: string): Promise<string> => sha256Hex('xandurbolte-signer-v1:' + n + ':' + e);
export const signerFingerprint = (id: string) => id.slice(0, 20).toUpperCase().match(/.{4}/g)!.join('-');

// 余りのビットも含めて、同じ値には 1 通りの表記だけを許す。
function unsignedBytes(value: string, max: number): string | null {
  if (value.length > Math.ceil(max * 4 / 3) || value.length % 4 === 1 || !/^[\w-]+$/.test(value)) return null;
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const bytes = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, '='));
  return bytes.charCodeAt(0) !== 0 && btoa(bytes).replace(/=+$/, '') === base64 ? bytes : null;
}
// e は 65537（AQAB）だけ。e を変えれば n を変えずに key_id（指紋）を何通りでも作れてしまうため（docs §1）。
export function validSignerKey(n: string, e: string): boolean {
  const modulus = unsignedBytes(n, 512);
  return !!modulus && modulus.length >= 256 && e === 'AQAB';
}
