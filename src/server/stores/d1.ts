import type { D1Database } from '@cloudflare/workers-types';
import { createD1GrokQuestionStore } from './grok-d1';
import type { ApiKeyRecord, SessionRecord, Stores, UserRecord } from './types';
import type { ApiKey } from '../../shared/keys';
import { createD1GoalStores } from './goals-d1';
import { createD1ClaudeStores } from './claude-d1';
import { createD1LineNotificationStore } from './line-notifications';
import { createD1TeamMessageStore, createD1TeamStores } from './teams-d1';
import { createD1TeamMinutesStore } from './team-minutes-d1';
import { signupLimitCondition, signupLimitValues } from './signup-limits';

export function createD1Stores(db: D1Database): Stores {
  return {
    grokQuestions: createD1GrokQuestionStore(db),
    lineNotifications: createD1LineNotificationStore(db),
    ...createD1ClaudeStores(db),
    ...createD1GoalStores(db),
    ...createD1TeamStores(db),
    teamMessages: createD1TeamMessageStore(db),
    teamMinutes: createD1TeamMinutesStore(db),
    apiKeys: {
      async listActive(userId) {
        return (await db.prepare('SELECT id, name, created_at, last_used_at FROM api_keys WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at DESC, id')
          .bind(userId).all<ApiKey>()).results;
      },
      findActiveByHash: (hash) => db.prepare('SELECT * FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL').bind(hash).first<ApiKeyRecord>(),
      async create(key) {
        await db.prepare('INSERT INTO api_keys (id, user_id, name, key_hash, created_at, last_used_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL, NULL)')
          .bind(key.id, key.user_id, key.name, key.key_hash, key.created_at).run();
      },
      async touch(id, now) {
        await db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ? AND revoked_at IS NULL').bind(now, id).run();
      },
      async revoke(userId, id, now) {
        return (await db.prepare('UPDATE api_keys SET revoked_at = ? WHERE user_id = ? AND id = ? AND revoked_at IS NULL')
          .bind(now, userId, id).run()).meta.changes === 1;
      },
    },
    users: {
      findByEmail: (email) => db.prepare('SELECT * FROM users WHERE email = ?').bind(email).first<UserRecord>(),
      findById: (id) => db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first<UserRecord>(),
      async create(user, limits) {
        const values = [user.id, user.email, user.password_hash, user.password_salt,
          user.password_iterations, user.created_at, user.signup_ip_hash ?? null, user.terms_accepted_at ?? null];
        // 上限があるときは、数えることと足すことを 1 つの文で行う（同時の申し込みでも上限を超えない）。
        // INSERT … SELECT に ON CONFLICT を付けるときは、SELECT に WHERE が要る（SQLite の構文の決まり）。
        const result = await (limits
          ? db.prepare(`INSERT INTO users (id, email, password_hash, password_salt, password_iterations, created_at, signup_ip_hash, terms_accepted_at)
            SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${signupLimitCondition} ON CONFLICT(email) DO NOTHING`).bind(...values, ...signupLimitValues(limits))
          : db.prepare(`INSERT INTO users (id, email, password_hash, password_salt, password_iterations, created_at, signup_ip_hash, terms_accepted_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(email) DO NOTHING`).bind(...values)).run();
        return result.meta.changes === 1;
      },
      async countAll() {
        return (await db.prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>())?.n ?? 0;
      },
      async countCreatedSince(iso) {
        return (await db.prepare('SELECT COUNT(*) AS n FROM users WHERE created_at >= ?').bind(iso).first<{ n: number }>())?.n ?? 0;
      },
      async countCreatedSinceByIp(ipHash, iso) {
        return (await db.prepare('SELECT COUNT(*) AS n FROM users WHERE signup_ip_hash = ? AND created_at >= ?').bind(ipHash, iso).first<{ n: number }>())?.n ?? 0;
      },
    },
    sessions: {
      findById: (id) => db.prepare('SELECT * FROM sessions WHERE id = ?').bind(id).first<SessionRecord>(),
      async create(session) {
        await db.prepare('INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
          .bind(session.id, session.user_id, session.created_at, session.expires_at).run();
      },
      async delete(id) {
        await db.prepare('DELETE FROM sessions WHERE id = ?').bind(id).run();
      },
    },
  };
}
