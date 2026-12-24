import type { D1Database } from '@cloudflare/workers-types';
import type { AccountDeletionInfo } from '../../shared/account';
import type { UserStore } from './types';

const blocking = `SELECT t.id, t.name, count(*) AS members FROM teams t
  JOIN team_members me ON me.team_id=t.id AND me.user_id=?1 AND me.role='admin'
  JOIN team_members other ON other.team_id=t.id AND other.user_id<>?1
  WHERE t.deleted_at IS NULL GROUP BY t.id HAVING sum(other.role='admin')=0`;
const alone = `SELECT t.id, t.name FROM teams t
  WHERE NOT EXISTS (SELECT 1 FROM team_members WHERE team_id=t.id AND user_id<>?1)
    AND (t.created_by=?1 OR (t.deleted_at IS NULL AND EXISTS
      (SELECT 1 FROM team_members WHERE team_id=t.id AND user_id=?1)))`;
const removedTeams = `SELECT id FROM (${alone})`;
const removedGoals = `(team_id IS NULL AND user_id=?1) OR team_id IN (${removedTeams})`;
// 削除済みでメンバーが空のまま残る場合だけ、元の作成者に戻す。
const successor = (team: string) => `coalesce((SELECT m.user_id FROM team_members m
  WHERE m.team_id=${team} AND m.user_id<>?1
  ORDER BY (m.role='admin') DESC, m.joined_at, m.user_id LIMIT 1),
  (SELECT t.created_by FROM teams t WHERE t.id=${team} AND t.created_by<>?1))`;

export function accountMethods(db: D1Database): Pick<UserStore, 'deletionInfo' | 'deleteAccount'> {
  const blockers = async (id: string) => (await db.prepare(blocking).bind(id)
    .all<AccountDeletionInfo['blocking_teams'][number]>()).results;
  return {
    async deletionInfo(id) {
      const [row, sole, blocking_teams] = await Promise.all([
        db.prepare(`SELECT
          (SELECT count(*) FROM goals WHERE user_id=?1 AND team_id IS NULL AND deleted_at IS NULL) goals,
          (SELECT count(*) FROM goal_comments WHERE user_id=?1 AND deleted_at IS NULL) comments,
          (SELECT count(*) FROM team_messages WHERE user_id=?1 AND deleted_at IS NULL) messages,
          (SELECT count(*) FROM machines WHERE user_id=?1 AND revoked_at IS NULL) machines,
          (SELECT count(*) FROM api_keys WHERE user_id=?1 AND revoked_at IS NULL) AS keys,
          (SELECT count(*) FROM passkeys WHERE user_id=?1) passkeys,
          count(*) requests, count(CASE WHEN status IN ('queued','signing','running','waiting') THEN 1 END) running_requests
          FROM claude_requests WHERE user_id=?1`).bind(id)
          .first<Omit<AccountDeletionInfo['counts'], 'sole_teams'> & { running_requests: number }>(),
        db.prepare(`${alone} AND t.deleted_at IS NULL`).bind(id).all<{ id: string; name: string }>(),
        blockers(id),
      ]);
      const { running_requests, ...counts } = row!;
      return { counts: { ...counts, sole_teams: sole.results }, blocking_teams, running_requests };
    },
    async deleteAccount(id, hash, now) {
      const statement = (sql: string) => db.prepare(sql).bind(id);
      try {
        await db.batch([
          // 条件が崩れたときだけ email の NOT NULL 違反を起こし、後続の文ごと取り消す。
          db.prepare(`INSERT INTO users (email) SELECT NULL WHERE
            NOT EXISTS (SELECT 1 FROM users WHERE id=?1 AND password_hash=?2)
            OR EXISTS (${blocking})`).bind(id, hash),
          statement(`UPDATE goals SET parent_id=NULL WHERE parent_id IN (SELECT id FROM goals WHERE ${removedGoals})`),
          statement(`DELETE FROM goals WHERE ${removedGoals}`),
          statement(`UPDATE team_members SET invitation_id=NULL WHERE invitation_id IN
            (SELECT id FROM team_invitations WHERE team_id IN (${removedTeams}))`),
          statement(`DELETE FROM teams WHERE id IN (${removedTeams})`),
          // 退会済みのグループも対象。所有者を替えないと users の CASCADE で共有ゴールまで消える。
          statement(`UPDATE goals SET user_id=${successor('goals.team_id')} WHERE user_id=?1 AND team_id IS NOT NULL`),
          statement(`UPDATE teams SET created_by=${successor('teams.id')} WHERE created_by=?1`),
          db.prepare(`UPDATE team_invitations SET created_by=${successor('team_invitations.team_id')},
            revoked_at=CASE WHEN used_at IS NULL THEN coalesce(revoked_at,?2) ELSE revoked_at END
            WHERE created_by=?1`).bind(id, now),
          statement('DELETE FROM users WHERE id=?1'),
        ]);
        return 'deleted';
      } catch (cause) {
        const detail = cause instanceof Error ? cause.cause : undefined;
        if (!/NOT NULL constraint failed: users\.email\b/i.test(`${cause} ${detail}`)) throw cause;
        const user = await db.prepare('SELECT password_hash FROM users WHERE id=?').bind(id).first<{ password_hash: string }>();
        if (user?.password_hash !== hash) return 'conflict';
        return (await blockers(id)).length ? 'blocked' : 'conflict';
      }
    },
  };
}
