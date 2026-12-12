import { toHex } from './password';
import type { SessionStore } from './stores/types';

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

export async function createSession(store: SessionStore, userId: string, now: Date): Promise<string> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  await store.create({
    id: await hashSessionToken(token), user_id: userId, created_at: now.toISOString(),
    expires_at: new Date(now.getTime() + SESSION_MAX_AGE * 1000).toISOString(),
  });
  return token;
}
