import type { D1Database } from '@cloudflare/workers-types';
import type { AdminGoal, AdminRequest, AdminViewLog } from '../../shared/admin';
import type { AdminUserRow, Stores } from './types';

// ownedLiveGoals の owned_personal と同じく、本人の消していない個人の根から子だけをたどる。
// 一覧では、同意のある人に限ってその行の ID を使う。
const personal = (owner: '?' | 'u.id') => `WITH RECURSIVE personal(id, user_id, updated_at) AS (
  SELECT id, user_id, updated_at FROM goals
  WHERE user_id = ${owner} AND parent_id IS NULL AND deleted_at IS NULL AND team_id IS NULL
  UNION
  SELECT g.id, g.user_id, g.updated_at FROM personal p CROSS JOIN goals g
  WHERE g.user_id = p.user_id AND g.parent_id = p.id AND g.deleted_at IS NULL AND g.team_id IS NULL
)`;

export function createD1AdminStores(db: D1Database): Pick<Stores, 'terms' | 'adminViews'> {
  const consentedAt = async (userId: string, version: string) =>
    (await db.prepare('SELECT consented_at FROM terms_consents WHERE user_id = ? AND version = ?')
      .bind(userId, version).first<{ consented_at: string }>())?.consented_at ?? null;
  return {
    terms: {
      consentedAt,
      async consent(userId, version, now, via) {
        await db.prepare(`INSERT INTO terms_consents (user_id, version, consented_at, via)
          VALUES (?, ?, ?, ?) ON CONFLICT(user_id, version) DO NOTHING`).bind(userId, version, now, via).run();
        const first = await consentedAt(userId, version);
        if (first === null) throw new Error('Missing consent');
        return first;
      },
    },
    adminViews: {
      async listUsers({ excludeId, version, activity, limit, offset }) {
        const last = activity ? `CASE WHEN c.consented_at IS NOT NULL THEN
          (${personal('u.id')} SELECT MAX(updated_at) FROM personal) END` : 'NULL';
        return (await db.prepare(`SELECT u.id, u.email, u.created_at, c.consented_at, ${last} AS last_goal_at
          FROM users u LEFT JOIN terms_consents c ON c.user_id = u.id AND c.version = ?
          WHERE u.id <> ? ORDER BY last_goal_at DESC, u.created_at DESC, u.id LIMIT ? OFFSET ?`)
          .bind(version, excludeId, limit, offset).all<AdminUserRow>()).results;
      },
      findUser: (id, version) => db.prepare(`SELECT u.id, u.email, c.consented_at FROM users u
        LEFT JOIN terms_consents c ON c.user_id = u.id AND c.version = ? WHERE u.id = ?`)
        .bind(version, id).first<Pick<AdminUserRow, 'id' | 'email' | 'consented_at'>>(),
      async listGoals(userId, limit, offset) {
        return (await db.prepare(`${personal('?')}
          SELECT g.id, g.title, g.ideal, g.body, g.status, g.completed_at, g.created_at, g.updated_at
          FROM personal p JOIN goals g ON g.id = p.id ORDER BY g.updated_at DESC, g.id LIMIT ? OFFSET ?`)
          .bind(userId, limit, offset).all<AdminGoal>()).results;
      },
      async listRequests(userId, limit, offset) {
        return (await db.prepare(`${personal('?')}
          SELECT r.id, g.title AS goal_title, r.text, r.pending_text, r.result, r.error, r.status,
            r.created_at, r.started_at, r.finished_at
          FROM claude_requests r JOIN personal p ON p.id = r.goal_id JOIN goals g ON g.id = p.id
          JOIN machines m ON m.id = r.machine_id
          WHERE r.user_id = ? AND m.user_id = ? ORDER BY r.created_at DESC, r.id LIMIT ? OFFSET ?`)
          .bind(userId, userId, userId, limit, offset).all<AdminRequest>()).results;
      },
      async log(entry) {
        const result = await db.prepare(`INSERT INTO admin_view_logs (admin_user_id, target_user_id, what, item_ids, viewed_at)
          VALUES (?, ?, ?, ?, ?)`).bind(entry.admin_user_id, entry.target_user_id, entry.what, JSON.stringify(entry.item_ids), entry.viewed_at).run();
        if (result.meta.changes !== 1) throw new Error('Missing admin view log');
      },
      async listLogs(limit) {
        const { results } = await db.prepare(`SELECT l.id, l.target_user_id, u.email AS target_email, l.what, l.item_ids, l.viewed_at
          FROM admin_view_logs l LEFT JOIN users u ON u.id = l.target_user_id ORDER BY l.id DESC LIMIT ?`)
          .bind(limit).all<Omit<AdminViewLog, 'item_ids'> & { item_ids: string }>();
        return results.map((row) => ({ ...row, item_ids: JSON.parse(row.item_ids) as string[] }));
      },
    },
  };
}
