import type { D1Database } from '@cloudflare/workers-types';
import { createD1GrokQuestionStore } from './grok-d1';
import type { ApiKeyRecord, SessionRecord, Stores, UserRecord } from './types';
import type { ApiKey } from '../../shared/keys';
import { createD1GoalStores, ownedLiveCount, ownedLiveGoals, personalGoalInsertSql, personalGoalValues } from './goals-d1';
import { createD1ClaudeStores } from './claude-d1';
import { createD1PushStore } from './push-d1';
import { createD1LineNotificationStore } from './line-notifications';
import { createD1TeamMessageStore, createD1TeamStores } from './teams-d1';
import { createD1TeamMinutesStore } from './team-minutes-d1';
import { createD1OAuthStore } from './oauth-d1';
import { createD1PasskeyStore } from './passkeys-d1';
import { createD1PasswordAttemptStore } from './password-attempts';
import { signupLimitCondition, signupLimitValues } from './signup-limits';

export function createD1Stores(db: D1Database): Stores {
  return {
    pushes: createD1PushStore(db),
    grokQuestions: createD1GrokQuestionStore(db),
    lineNotifications: createD1LineNotificationStore(db),
    ...createD1ClaudeStores(db),
    ...createD1GoalStores(db),
    ...createD1TeamStores(db),
    teamMessages: createD1TeamMessageStore(db),
    teamMinutes: createD1TeamMinutesStore(db),
    oauth: createD1OAuthStore(db),
    passkeys: createD1PasskeyStore(db),
    passwordAttempts: createD1PasswordAttemptStore(db),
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
        const results = await db.batch([
          db.prepare('UPDATE api_keys SET revoked_at = ? WHERE user_id = ? AND id = ? AND revoked_at IS NULL')
            .bind(now, userId, id),
          db.prepare(`UPDATE machines SET revoked_at = ?
            WHERE user_id = ? AND created_by_key_id = ? AND revoked_at IS NULL AND changes() = 1`)
            .bind(now, userId, id),
        ]);
        return results[0]!.meta.changes === 1;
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
      async changePassword(readHash, next, session) {
        // 新しいハッシュは毎回違う（塩が乱数）ので、この書き込みで替わったときだけ、後ろの 2 つが働く。
        const changed = 'EXISTS (SELECT 1 FROM users WHERE id = ? AND password_hash = ?)';
        const results = await db.batch([
          db.prepare('UPDATE users SET password_hash = ?, password_salt = ?, password_iterations = ? WHERE id = ? AND password_hash = ?')
            .bind(next.hash, next.salt, next.iterations, session.user_id, readHash),
          db.prepare(`DELETE FROM sessions WHERE user_id = ? AND ${changed}`).bind(session.user_id, session.user_id, next.hash),
          db.prepare(`INSERT INTO sessions (id, user_id, created_at, expires_at) SELECT ?, ?, ?, ? WHERE ${changed}`)
            .bind(session.id, session.user_id, session.created_at, session.expires_at, session.user_id, next.hash),
        ]);
        return results[0]!.meta.changes === 1;
      },
      async offerConnectGoal(goal, goalLimit, mode) {
        // 条件・ゴールの追加・users の更新を 1 回の batch で行う（同時に 2 回来ても 1 件。負けた側は条件に合わず何も足さない）。
        const gate = mode === 'offer'
          ? 'EXISTS (SELECT 1 FROM users WHERE id = ? AND connect_goal_offered_at IS NULL)'
          : `EXISTS (SELECT 1 FROM users WHERE id = ?) AND NOT EXISTS (SELECT 1 FROM goals WHERE deleted_at IS NULL
              AND id = (SELECT connect_goal_id FROM users WHERE id = ?))`;
        const gateValues = mode === 'offer' ? [goal.user_id] : [goal.user_id, goal.user_id];
        const insert = goalLimit > 0
          ? db.prepare(`${ownedLiveGoals} ${personalGoalInsertSql} WHERE ${gate} AND ${ownedLiveCount} < ?`)
            .bind(goal.user_id, ...personalGoalValues(goal), ...gateValues, goalLimit)
          : db.prepare(`${personalGoalInsertSql} WHERE ${gate}`).bind(...personalGoalValues(goal), ...gateValues);
        // 時刻の記録は、足せたときも上限で足せなかったときも書く（offer のときだけ。毎回作ろうとしないため）。
        const record = mode === 'offer'
          ? db.prepare(`UPDATE users SET connect_goal_offered_at = ?,
              connect_goal_id = CASE WHEN EXISTS (SELECT 1 FROM goals WHERE id = ? AND user_id = ?) THEN ? ELSE connect_goal_id END
              WHERE id = ? AND connect_goal_offered_at IS NULL`).bind(goal.created_at, goal.id, goal.user_id, goal.id, goal.user_id)
          : db.prepare(`UPDATE users SET connect_goal_id = ?, connect_goal_offered_at = COALESCE(connect_goal_offered_at, ?)
              WHERE id = ? AND EXISTS (SELECT 1 FROM goals WHERE id = ? AND user_id = ?)`).bind(goal.id, goal.created_at, goal.user_id, goal.id, goal.user_id);
        const [inserted, recorded] = await db.batch([insert, record]);
        if (inserted!.meta.changes === 1) return 'created';
        // 足せなかった理由。offer で時刻を書けたのは上限（先に用意済みなら書けない）。recreate は上限か、今のゴールがあるか。
        if (mode === 'offer') return recorded!.meta.changes === 1 ? 'limited' : 'exists';
        return (await db.prepare('SELECT 1 AS ok FROM goals WHERE deleted_at IS NULL AND id = (SELECT connect_goal_id FROM users WHERE id = ?)')
          .bind(goal.user_id).first()) ? 'exists' : 'limited';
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
      async create(session, readHash) {
        const values = [session.id, session.user_id, session.created_at, session.expires_at];
        const result = await (readHash === undefined
          ? db.prepare('INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind(...values)
          : db.prepare(`INSERT INTO sessions (id, user_id, created_at, expires_at) SELECT ?, ?, ?, ?
            WHERE EXISTS (SELECT 1 FROM users WHERE id = ? AND password_hash = ?)`).bind(...values, session.user_id, readHash)).run();
        return result.meta.changes === 1;
      },
      async delete(id) {
        await db.prepare('DELETE FROM sessions WHERE id = ?').bind(id).run();
      },
    },
  };
}
