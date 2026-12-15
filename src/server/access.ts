import { normalizeEmail, parseAllowedEmails } from './validation';

/** 登録まわりの判定に使う環境変数だけを取り出した形（Bindings の一部）。 */
export interface AccessEnv {
  SIGNUP_MODE?: string;
  ALLOWED_EMAILS?: string;
  SIGNUP_DAILY_LIMIT?: string;
  SIGNUP_TOTAL_LIMIT?: string;
  SIGNUP_IP_HOURLY_LIMIT?: string;
}

/** trusted でない人が作れるゴールの数・グループの数の上限（登録を開いたサーバーだけ）。 */
export const UNTRUSTED_GOAL_LIMIT = 2000;
export const UNTRUSTED_TEAM_LIMIT = 5;
export const goalLimitMessage = `作れるゴールの数の上限（${UNTRUSTED_GOAL_LIMIT} 件）に達しました。`;
export const teamLimitMessage = `作れるグループの数の上限（${UNTRUSTED_TEAM_LIMIT} 個）に達しました。`;

export const DEFAULT_SIGNUP_TOTAL_LIMIT = 200;
export const DEFAULT_SIGNUP_DAILY_LIMIT = 20;
export const DEFAULT_SIGNUP_IP_HOURLY_LIMIT = 3;

/** SIGNUP_MODE が open（前後の空白・大文字小文字は無視）のときだけ、だれでも登録できる。 */
export function isSignupOpen(env: AccessEnv | undefined): boolean {
  return (env?.SIGNUP_MODE ?? '').trim().toLowerCase() === 'open';
}

/**
 * 持ち主が費用と鍵を預けている人か。登録を開いていないサーバーでは全員 true（今までどおり）。
 * 開いているサーバーでは、許可リスト（ALLOWED_EMAILS）のメールの人だけ true。
 */
export function isTrusted(env: AccessEnv | undefined, email: string): boolean {
  return !isSignupOpen(env) || parseAllowedEmails(env?.ALLOWED_EMAILS).has(normalizeEmail(email));
}

/** 0 以上の整数の文字列（前後の空白は除く）だけ有効。形が不正なら既定値。0 は「その上限を使わない」。 */
export function readLimit(value: string | undefined, fallback: number): number {
  const text = (value ?? '').trim();
  if (!/^\d+$/.test(text)) return fallback;
  const number = Number(text);
  return Number.isSafeInteger(number) ? number : fallback;
}

/** 回線の印。生の IP は保存せず、UTC の日付を混ぜて日をまたぐと別の印にする（長く追えない）。 */
export async function signupIpHash(ip: string, now: Date): Promise<string> {
  const day = now.toISOString().slice(0, 10);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${ip}|${day}`));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, 32);
}
