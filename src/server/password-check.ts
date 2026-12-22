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

/**
 * パスワードを確かめる窓口はすべてここを通す（ログイン・AI アプリの許可の画面・パスキーを足す・パスワードを変える）。
 * 先に 1 回分を数えてから確かめ、合っていたらその人・その回線の数を戻す。相手がいるかどうかは答えにも時間にも出さない。
 */
export async function checkPassword(c: Context<AppEnv>, now: Date, owner: PasswordOwner, user: UserRecord | null, password: string): Promise<PasswordCheck> {
  const { passkeys, passwordAttempts } = c.get('stores');
  const key = await crypto.subtle.importKey('raw', fromBase64url(await passkeys.secret(), 32)!, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mark = async (kind: string, value: string) =>
    toHex(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`password-${kind}|${value}`)))).slice(0, 32);
  const attempt = {
    who_hash: 'email' in owner ? await mark('email', owner.email) : await mark('user', owner.userId),
    ip_hash: await mark('ip', ipBucket(c.req.header('CF-Connecting-IP'))), created_at: now.toISOString(),
  };
  const reserved = await passwordAttempts.reserve(attempt);
  if ('retryAt' in reserved) return Math.max(1, Math.ceil((Date.parse(reserved.retryAt) - now.getTime()) / 1000));
  // 存在しないメールも同じ回数の PBKDF2 を通す。これは認証用の秘密値ではない。
  const matches = await verifyPassword(password, {
    hash: user?.password_hash ?? '0'.repeat(64), salt: user?.password_salt ?? '0'.repeat(32),
    iterations: user?.password_iterations ?? PASSWORD_ITERATIONS,
  });
  if (!user || !matches) return 'wrong';
  await passwordAttempts.clear(attempt, reserved.id);
  return 'ok';
}
export const waitMessage = (seconds: number) =>
  `パスワードの間違いが続いたので、いまは確かめを止めています。あと ${Math.ceil(seconds / 60)} 分ほどしてから、もう一度お試しください。`;
/** ログインの前の窓口で出す文。パスキーのログインは止めないので、そちらを案内する。 */
export const loginWaitMessage = (seconds: number) => `${waitMessage(seconds)}パスキーを登録してあれば、サイトのトップを開いて「パスキーでログイン」を押すと、いまも入れます。`;
