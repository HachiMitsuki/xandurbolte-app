import { MemoryAccount, removeOwned } from './account-memory';
import { toBase64url } from '../passkey';
import type { PasskeyStore, UserRecord } from './types';

export const PASSKEYS_PER_USER = 10;
/** 期限が切れて 1 分たった使用済みの合言葉を消す（期限ぎりぎりの要求が重なっても、記録が先に消えないように）。 */
export const usedChallengeCutoff = (now: string) => new Date(Date.parse(now) - 60_000).toISOString();

export function createMemoryPasskeyStore(users: Map<string, UserRecord>, account = new MemoryAccount()): PasskeyStore {
  const { passkeys } = account;
  account.cleanup.push(({ id }) => removeOwned(passkeys, id));
  const used = new Map<string, string>();
  let secret: string | null = null;
  return {
    async secret() { return secret ??= toBase64url(crypto.getRandomValues(new Uint8Array(32))); },
    async list(userId) {
      return [...passkeys.values()].filter((p) => p.user_id === userId)
        .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)).map((p) => ({ ...p }));
    },
    async find(id) { const p = passkeys.get(id); return p ? { ...p } : null; },
    // 数えてから足すまで await をはさまない（D1 版の 1 文と同じ）。
    async add(passkey) {
      if (!users.has(passkey.user_id)) throw new Error('Unknown user ID');
      if (passkeys.has(passkey.id)) return 'duplicate';
      if ([...passkeys.values()].filter((p) => p.user_id === passkey.user_id).length >= PASSKEYS_PER_USER) return 'limit';
      passkeys.set(passkey.id, { ...passkey });
      return 'created';
    },
    async remove(userId, id) {
      return passkeys.get(id)?.user_id === userId && passkeys.delete(id);
    },
    async use(read, signCount, now) {
      const p = passkeys.get(read.id);
      if (!p || p.user_id !== read.user_id || p.rp_id !== read.rp_id || p.public_key !== read.public_key
        || !(p.sign_count < signCount || (p.sign_count === 0 && signCount === 0))) return false;
      p.sign_count = signCount;
      p.last_used_at = now;
      return true;
    },
    async consumeChallenge(hash, expiresAt, now) {
      const cutoff = usedChallengeCutoff(now);
      for (const [key, expires] of used) if (expires <= cutoff) used.delete(key);
      if (used.has(hash)) return false;
      used.set(hash, expiresAt);
      return true;
    },
  };
}
