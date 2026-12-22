import { toHex } from './password';
import type { SessionRecord, SessionStore, UserRecord } from './stores/types';

export const SESSION_COOKIE = 'xb_session';
export const SESSION_MAX_AGE = 30 * 24 * 60 * 60;
export const SESSION_COOKIE_OPTIONS = {
  httpOnly: true, secure: true, sameSite: 'Lax', path: '/',
} as const;

export async function hashSessionToken(token: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))));
}

export function validSessionToken(token: string | undefined): token is string {
  return typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token);
}

export async function newSession(userId: string, now: Date): Promise<{ token: string; session: SessionRecord }> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return { token, session: {
    id: await hashSessionToken(token), user_id: userId, created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + SESSION_MAX_AGE * 1000).toISOString(),
  } };
}

export async function createSession(store: SessionStore, userId: string, now: Date): Promise<string> {
  const { token, session } = await newSession(userId, now);
  await store.create(session);
  return token;
}

/** パスワードを確かめたあとのログイン。確かめている間にパスワードが変わっていたら、作らずに null（前のパスワードで入れないように）。 */
export async function createPasswordSession(store: SessionStore, read: UserRecord, now: Date): Promise<string | null> {
  const { token, session } = await newSession(read.id, now);
  return await store.create(session, read.password_hash) ? token : null;
}
