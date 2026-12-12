import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from '../src/server/password';

describe('パスワード', () => {
  const password = 'test-password-only';

  it('平文と異なる32バイトのハッシュ、16バイトの塩、100000回を保存する', async () => {
    const stored = await hashPassword(password);
    expect(stored.hash).not.toBe(password);
    expect(stored.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(stored.salt).toMatch(/^[a-f0-9]{32}$/);
    expect(stored.iterations).toBe(100_000);
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
    const salt = Uint8Array.from(stored.salt.match(/.{2}/g)!, (part) => Number.parseInt(part, 16));
    const derived = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100_000 }, key, 256);
    const hex = Array.from(new Uint8Array(derived), (byte) => byte.toString(16).padStart(2, '0')).join('');
    expect(stored.hash).toBe(hex);
  });

  it('正しいパスワードだけが照合を通る', async () => {
    const stored = await hashPassword(password);
    expect(await verifyPassword(password, stored)).toBe(true);
    expect(await verifyPassword('wrong-password-only', stored)).toBe(false);
  });

  it('同じパスワードでも毎回異なる塩とハッシュになる', async () => {
    const first = await hashPassword(password);
    const second = await hashPassword(password);
    expect(first.salt).not.toBe(second.salt);
    expect(first.hash).not.toBe(second.hash);
  });

  it('破損した保存形式は照合を通さない', async () => {
    const stored = await hashPassword(password);
    expect(await verifyPassword(password, { ...stored, hash: 'invalid' })).toBe(false);
    expect(await verifyPassword(password, { ...stored, iterations: 0 })).toBe(false);
  });
});
