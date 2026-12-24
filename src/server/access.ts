import { normalizeEmail, parseAllowedEmails } from './validation';

/** 登録まわりの判定に使う環境変数だけを取り出した形（Bindings の一部）。 */
export interface AccessEnv {
  ADMIN_VIEW_USER_ID?: string;
  SIGNUP_MODE?: string;
  ALLOWED_EMAILS?: string;
  SIGNUP_DAILY_LIMIT?: string;
  SIGNUP_TOTAL_LIMIT?: string;
  SIGNUP_IP_HOURLY_LIMIT?: string;
  FREE_GOAL_LIMIT?: string;
  FREE_TEAM_LIMIT?: string;
  FREE_KEY_LIMIT?: string;
  FREE_MACHINE_LIMIT?: string;
  FREE_REQUEST_HOURLY_LIMIT?: string;
}

/**
 * 無料の人（許可リストに入っていない人）が作れるゴールの数・グループの数の上限（登録を開いたサーバーだけ）。
 * 環境変数 FREE_GOAL_LIMIT・FREE_TEAM_LIMIT で変えられ、0 は「その上限を使わない」。
 */
export const DEFAULT_FREE_GOAL_LIMIT = 100;
export const DEFAULT_FREE_TEAM_LIMIT = 3;
export const freeGoalLimit = (env: AccessEnv | undefined): number => readLimit(env?.FREE_GOAL_LIMIT, DEFAULT_FREE_GOAL_LIMIT);
export const freeTeamLimit = (env: AccessEnv | undefined): number => readLimit(env?.FREE_TEAM_LIMIT, DEFAULT_FREE_TEAM_LIMIT);
/** 上限（0 は使わない）に、いまの数が達しているか。 */
export const reachedLimit = (count: number, limit: number): boolean => limit > 0 && count >= limit;
export const goalLimitMessage = (limit: number): string => `無料で作れるゴールは ${limit} 件までです。いらないゴールを消すと、また作れます。`;
export const teamLimitMessage = (limit: number): string => `無料で作れるグループは ${limit} 個までです。いらないグループを消すと、また作れます。`;

export const DEFAULT_FREE_REQUEST_HOURLY_LIMIT = 30;
export const freeRequestHourlyLimit = (env: AccessEnv | undefined): number => readLimit(env?.FREE_REQUEST_HOURLY_LIMIT, DEFAULT_FREE_REQUEST_HOURLY_LIMIT);
export const requestLimitMessage = (limit: number) => `1 時間に出せる依頼は ${limit} 件までです。少し待ってからもう一度お試しください。`;

export const DEFAULT_FREE_KEY_LIMIT = 30;
export const DEFAULT_FREE_MACHINE_LIMIT = 10;
export const freeKeyLimit = (env: AccessEnv | undefined): number => readLimit(env?.FREE_KEY_LIMIT, DEFAULT_FREE_KEY_LIMIT);
export const freeMachineLimit = (env: AccessEnv | undefined): number => readLimit(env?.FREE_MACHINE_LIMIT, DEFAULT_FREE_MACHINE_LIMIT);
export const keyLimitMessage = (limit: number) => `無料で作れる鍵は ${limit} 本までです。使っていない鍵を取り消すと、また作れます。`;
export const machineLimitMessage = (limit: number) => `無料でつなげるパソコンは ${limit} 台までです。使っていないパソコンを外すと、またつなげます。`;

export function canUpdate(env: AccessEnv | undefined, email: string): boolean {
  const allowed = parseAllowedEmails(env?.ALLOWED_EMAILS);
  return allowed.size ? allowed.has(normalizeEmail(email)) : !isSignupOpen(env);
}

export const DEFAULT_SIGNUP_TOTAL_LIMIT = 200;
export const DEFAULT_SIGNUP_DAILY_LIMIT = 20;
export const DEFAULT_SIGNUP_IP_HOURLY_LIMIT = 3;

/** SIGNUP_MODE が open（前後の空白・大文字小文字は無視）のときだけ、だれでも登録できる。 */
export function isSignupOpen(env: AccessEnv | undefined): boolean {
  return (env?.SIGNUP_MODE ?? '').trim().toLowerCase() === 'open';
}

/** 管理者の画面を使える 1 人。未設定・空白だけなら切。 */
export const adminViewUserId = (env: AccessEnv | undefined): string | null => env?.ADMIN_VIEW_USER_ID?.trim() || null;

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

/** IPv6 は同じ /64 でまとめる。ヘッダーのない要求にも共通の上限を掛ける。 */
export function ipBucket(ip: string | undefined): string {
  const value = ip?.trim() || 'unknown';
  if (!value.includes(':')) return value;
  const address = value.split('%', 1)[0]!;
  if (!/^[0-9a-f:.]+$/i.test(address)) return value;
  // URL で IPv6 を検証し、小文字・先頭のゼロなしの形にそろえてから :: を展開する。
  let canonical: string;
  try { canonical = new URL(`https://[${address}]/`).hostname.slice(1, -1); } catch { return value; }
  const [left, right] = canonical.split('::');
  const groups = left ? left.split(':') : [];
  if (right !== undefined) {
    const tail = right ? right.split(':') : [];
    groups.push(...Array(8 - groups.length - tail.length).fill('0'), ...tail);
  }
  return groups.slice(0, 4).join(':') + '::/64';
}

/** 回線の印。生の IP は保存せず、UTC の日付を混ぜて日をまたぐと別の印にする（長く追えない）。 */
export async function signupIpHash(ip: string, now: Date): Promise<string> {
  const day = now.toISOString().slice(0, 10);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${ip}|${day}`));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('').slice(0, 32);
}
