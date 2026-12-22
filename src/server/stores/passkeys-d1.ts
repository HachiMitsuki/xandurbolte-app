import type { D1Database } from '@cloudflare/workers-types';
import { toBase64url } from '../passkey';
import { PASSKEYS_PER_USER, usedChallengeCutoff } from './passkeys-memory';
import type { PasskeyRecord, PasskeyStore } from './types';

export function createD1PasskeyStore(db: D1Database): PasskeyStore {
  const readSecret = () => db.prepare('SELECT secret FROM passkey_secret WHERE id = 1').first<{ secret: string }>();
  return {
    async secret() {
      // ログイン前の窓口から呼ばれるので、あるときは読むだけにする。
      const existing = await readSecret();
      if (existing) return existing.secret;
      await db.prepare('INSERT OR IGNORE INTO passkey_secret (id, secret) VALUES (1, ?)')
        .bind(toBase64url(crypto.getRandomValues(new Uint8Array(32)))).run();
      return (await readSecret())!.secret;
    },
    async list(userId) {
      return (await db.prepare('SELECT * FROM passkeys WHERE user_id = ? ORDER BY created_at, id').bind(userId).all<PasskeyRecord>()).results;
    },
    find: (id) => db.prepare('SELECT * FROM passkeys WHERE id = ?').bind(id).first<PasskeyRecord>(),
    async add(p) {
      // 数えることと足すことを 1 つの文で行う（同時に足しても上限を超えない）。
      const result = await db.prepare(`INSERT INTO passkeys (id, user_id, rp_id, name, alg, public_key, sign_count, backup_eligible, created_at, last_used_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL WHERE (SELECT COUNT(*) FROM passkeys WHERE user_id = ?) < ? ON CONFLICT(id) DO NOTHING`)
        .bind(p.id, p.user_id, p.rp_id, p.name, p.alg, p.public_key, p.sign_count, p.backup_eligible, p.created_at, p.user_id, PASSKEYS_PER_USER).run();
      if (result.meta.changes === 1) return 'created';
      return await db.prepare('SELECT 1 AS ok FROM passkeys WHERE id = ?').bind(p.id).first() ? 'duplicate' : 'limit';
    },
    async remove(userId, id) {
      return (await db.prepare('DELETE FROM passkeys WHERE user_id = ? AND id = ?').bind(userId, id).run()).meta.changes === 1;
    },
    async use(read, signCount, now) {
      return (await db.prepare(`UPDATE passkeys SET sign_count = ?, last_used_at = ?
        WHERE id = ? AND user_id = ? AND rp_id = ? AND public_key = ? AND (sign_count < ? OR (sign_count = 0 AND ? = 0))`)
        .bind(signCount, now, read.id, read.user_id, read.rp_id, read.public_key, signCount, signCount).run()).meta.changes === 1;
    },
    async consumeChallenge(hash, expiresAt, now) {
      const results = await db.batch([
        db.prepare('DELETE FROM passkey_used_challenges WHERE expires_at <= ?').bind(usedChallengeCutoff(now)),
        db.prepare('INSERT OR IGNORE INTO passkey_used_challenges (hash, expires_at) VALUES (?, ?)').bind(hash, expiresAt),
      ]);
      return results[1]!.meta.changes === 1;
    },
  };
}
