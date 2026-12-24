import type { Context } from 'hono';
import { ipBucket } from './access';
import type { AppEnv } from './app';
import { fromBase64url } from './passkey';
import { PASSWORD_ITERATIONS, toHex, verifyPassword } from './password';
import type { UserRecord } from './stores/types';

/** だれのパスワードを確かめるか。ログイン前はメール、ログイン中はユーザー。別に数えるので、外から失敗を重ねられてもログイン中の人のパスワード変更は止まらない。 */
export type PasswordOwner = { email: string } | { userId: string };
/** ok: 合っている。wrong: 違う（相手がいないときも同じ）。数字: 失敗が続いたので確かめていない（次に試せるまでの秒数）。 */
export type PasswordCheck = 'ok' | 'wrong' | number;

/** 確かめる前に 1 回分を数える。上限なら待つ秒数、通れば合っていたときに数を戻す関数を返す。 */
export async function reserveAttempt(c: Context<AppEnv>, now: Date, owner: PasswordOwner | 'recovery') {
  const { passkeys, passwordAttempts } = c.get('stores');
  const key = await crypto.subtle.importKey('raw', fromBase64url(await passkeys.secret(), 32)!, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mark = async (kind: string, value: string) =>
    toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`password-${kind}|${value}`)))).slice(0, 32);
  const ip = ipBucket(c.req.header('CF-Connecting-IP'));
  const attempt = {
    who_hash: owner === 'recovery' ? await mark('recovery', ip)
      : 'email' in owner ? await mark('email', owner.email) : await mark('user', owner.userId),
    ip_hash: await mark('ip', ip), created_at: now.toISOString(),
  };
  const reserved = await passwordAttempts.reserve(attempt);
  if ('retryAt' in reserved) return Math.max(1, Math.ceil((Date.parse(reserved.retryAt) - now.getTime()) / 1000));
  return () => passwordAttempts.clear(attempt, reserved.id);
}

export async function checkPassword(c: Context<AppEnv>, now: Date, owner: PasswordOwner, user: UserRecord | null, password: string): Promise<PasswordCheck> {
  const clear = await reserveAttempt(c, now, owner);
  if (typeof clear === 'number') return clear;
  // 存在しないメールも同じ回数の PBKDF2 を通す。これは認証用の秘密値ではない。
  const matches = await verifyPassword(password, {
    hash: user?.password_hash ?? '0'.repeat(64), salt: user?.password_salt ?? '0'.repeat(32),
    iterations: user?.password_iterations ?? PASSWORD_ITERATIONS,
  });
  if (!user || !matches) return 'wrong';
  await clear();
  return 'ok';
}
export const waitMessage = (seconds: number, name = 'パスワード') =>
  `${name}の間違いが続いたので、いまは確かめを止めています。あと ${Math.ceil(seconds / 60)} 分ほどしてから、もう一度お試しください。`;
/** ログインの前の窓口で出す文。パスキーのログインは止めないので、そちらを案内する。 */
export const loginWaitMessage = (seconds: number) => `${waitMessage(seconds)}パスキーを登録してあれば、サイトのトップを開いて「パスキーでログイン」を押すと、いまも入れます。`;
