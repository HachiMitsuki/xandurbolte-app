import type { D1Database } from '@cloudflare/workers-types';
import type { GoalSummary } from '../../shared/goals';
import type { TeamComment, TeamGoal, TeamInvitation, TeamListItem, TeamMember } from '../../shared/teams';
import type { MemberChange, Stores, TeamMembership, TeamMessageRecord, UsableInvitation } from './types';
import { filterReachableGoals } from './goal-visibility';
import { appendTodayStatement, ownedLiveCount, ownedLiveGoals, summaryColumns } from './goals-d1';
import { signupLimitCondition, signupLimitValues } from './signup-limits';

// 対象から同じグループの親だけを主キーでたどる。UNIONで循環を止める。bind は 対象、グループ、グループの順。
const teamAncestors = `WITH RECURSIVE ancestors(id, parent_id) AS (
  SELECT id, parent_id FROM goals WHERE id = ? AND team_id = ? AND deleted_at IS NULL
  UNION
  SELECT g.id, g.parent_id FROM ancestors a CROSS JOIN goals g
  WHERE g.id = a.parent_id AND g.team_id = ? AND g.deleted_at IS NULL
)`;

// PATCH で書き換えてよい欄。SQLに欄名を埋め込むので、この一覧にない名前は捨てる。
const writableColumns = new Set(['title', 'ideal', 'body', 'status', 'due_date', 'completed_at', 'assignee_user_id']);
// 対象が管理者でないか、ほかにも管理者がいるときだけ変えられる。bind はグループのID。
const keepsAdmin = `(role <> 'admin' OR (SELECT count(*) FROM team_members WHERE team_id = ? AND role = 'admin') > 1)`;

const messageColumns = 'id, team_id, seq, user_id, text, created_at, deleted_at, ai_name';

export function createD1TeamMessageStore(db: D1Database): Stores['teamMessages'] {
  const many = async (sql: string, ...values: (string | number)[]) =>
    (await db.prepare(sql).bind(...values).all<TeamMessageRecord>()).results;
  return {
    // どれも (team_id, seq) の索引の順に読み、LIMIT で止める（並べ替えのための余分な行を読まない）。
    async latest(teamId, limit) {
      return (await many(`SELECT ${messageColumns} FROM team_messages WHERE team_id = ? ORDER BY seq DESC LIMIT ?`, teamId, limit)).reverse();
    },
    after: (teamId, seq, limit) => many(`SELECT ${messageColumns} FROM team_messages WHERE team_id = ? AND seq > ? ORDER BY seq LIMIT ?`, teamId, seq, limit),
    async before(teamId, seq, limit) {
      return (await many(`SELECT ${messageColumns} FROM team_messages WHERE team_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?`, teamId, seq, limit)).reverse();
    },
    find: (teamId, id) => db.prepare(`SELECT ${messageColumns} FROM team_messages WHERE id = ? AND team_id = ?`).bind(id, teamId).first<TeamMessageRecord>(),
    async create(message) {
      const [bumped] = await db.batch([
        db.prepare('UPDATE teams SET last_message_seq = last_message_seq + 1 WHERE id = ? AND deleted_at IS NULL').bind(message.team_id),
        // 上の更新が0件（削除したグループ）なら、ここも0件になる。
        db.prepare(`INSERT INTO team_messages (id, team_id, seq, user_id, text, created_at, deleted_at, ai_name)
          SELECT ?, id, last_message_seq, ?, ?, ?, NULL, ? FROM teams WHERE id = ? AND deleted_at IS NULL`)
          .bind(message.id, message.user_id, message.text, message.created_at, message.ai_name, message.team_id),
        db.prepare(`UPDATE team_members SET last_read_seq = (SELECT last_message_seq FROM teams WHERE id = ?)
          WHERE team_id = ? AND user_id = ? AND EXISTS (SELECT 1 FROM teams WHERE id = ? AND deleted_at IS NULL)`)
          .bind(message.team_id, message.team_id, message.user_id, message.team_id),
      ]);
      if (bumped!.meta.changes !== 1) return null;
      return (await db.prepare('SELECT seq FROM team_messages WHERE id = ?').bind(message.id).first<{ seq: number }>())?.seq ?? null;
    },
    async softDelete(teamId, id, now) {
      return (await db.prepare('UPDATE team_messages SET deleted_at = ? WHERE id = ? AND team_id = ? AND deleted_at IS NULL')
        .bind(now, id, teamId).run()).meta.changes === 1;
    },
    async markRead(teamId, userId, seq) {
      await db.prepare('UPDATE team_members SET last_read_seq = ? WHERE team_id = ? AND user_id = ? AND last_read_seq < ?')
        .bind(seq, teamId, userId, seq).run();
    },
  };
}

export function createD1TeamStores(db: D1Database): Pick<Stores, 'teams' | 'teamGoals'> {
  // 条件付きの書き込みが0件だったとき、相手がいないのか最後の管理者なのかを分ける。
  const memberChange = async (teamId: string, userId: string, changed: boolean): Promise<MemberChange> => {
    if (changed) return 'ok';
    return await db.prepare('SELECT 1 FROM team_members WHERE team_id = ? AND user_id = ?').bind(teamId, userId).first() ? 'last_admin' : 'missing';
  };
  return {
    teams: {
      async listForUser(userId) {
        return (await db.prepare(`SELECT t.id, t.name, m.role, m.display_name, t.created_at, t.last_message_seq, m.last_read_seq FROM team_members m
          JOIN teams t ON t.id = m.team_id WHERE m.user_id = ? AND t.deleted_at IS NULL ORDER BY t.created_at, t.id`)
          .bind(userId).all<TeamListItem>()).results;
      },
      findMembership: (teamId, userId) => db.prepare(`SELECT m.*, t.name AS team_name, t.created_at AS team_created_at, t.last_message_seq AS team_last_message_seq
        FROM team_members m JOIN teams t ON t.id = m.team_id WHERE m.team_id = ? AND m.user_id = ? AND t.deleted_at IS NULL`)
        .bind(teamId, userId).first<TeamMembership>(),
      // ゴール・所属・グループをこの順に主キーで1行ずつ引く（CROSS JOIN で順を固定する）。
      findMembershipForGoal: (userId, goalId) => db.prepare(`SELECT m.*, t.name AS team_name, t.created_at AS team_created_at, t.last_message_seq AS team_last_message_seq
        FROM goals tg CROSS JOIN team_members m CROSS JOIN teams t
        WHERE tg.id = ? AND tg.team_id IS NOT NULL AND tg.deleted_at IS NULL
          AND m.team_id = tg.team_id AND m.user_id = ? AND t.id = tg.team_id AND t.deleted_at IS NULL`)
        .bind(goalId, userId).first<TeamMembership>(),
      async create(team, admin, limit = 0) {
        // 上限があるときは、作った人の消していないグループを数えることと足すことを 1 つの文で行う。
        // 足せなかったときは、次の文（管理者の追加）も 0 件になる。
        const [inserted] = await db.batch([
          db.prepare(`INSERT INTO teams (id, name, created_by, created_at, deleted_at) SELECT ?, ?, ?, ?, NULL
            WHERE ? = 0 OR (SELECT COUNT(*) FROM teams WHERE created_by = ? AND deleted_at IS NULL) < ?`)
            .bind(team.id, team.name, team.created_by, team.created_at, limit, team.created_by, limit),
          db.prepare(`INSERT INTO team_members (team_id, user_id, role, display_name, joined_at, invitation_id)
            SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM teams WHERE id = ?)`)
            .bind(admin.team_id, admin.user_id, admin.role, admin.display_name, admin.joined_at, admin.invitation_id, team.id),
        ]);
        return inserted!.meta.changes === 1;
      },
      async countCreatedLive(userId) {
        return (await db.prepare('SELECT COUNT(*) AS n FROM teams WHERE created_by = ? AND deleted_at IS NULL').bind(userId).first<{ n: number }>())?.n ?? 0;
      },
      async rename(teamId, name) {
        return (await db.prepare('UPDATE teams SET name = ? WHERE id = ? AND deleted_at IS NULL').bind(name, teamId).run()).meta.changes === 1;
      },
      async softDelete(teamId, now) {
        return (await db.prepare('UPDATE teams SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL').bind(now, teamId).run()).meta.changes === 1;
      },
      async listMembers(teamId, withEmail) {
        // メールアドレスは管理者に見せるときだけ読む。
        return (await db.prepare(withEmail
          ? `SELECT m.user_id, m.display_name, m.role, m.joined_at, u.email FROM team_members m JOIN users u ON u.id = m.user_id
            WHERE m.team_id = ? ORDER BY m.joined_at, m.user_id`
          : 'SELECT user_id, display_name, role, joined_at FROM team_members WHERE team_id = ? ORDER BY joined_at, user_id')
          .bind(teamId).all<TeamMember>()).results;
      },
      async setRole(teamId, userId, role) {
        // WHERE の role は書き換える前の値。
        const result = await db.prepare(`UPDATE team_members SET role = ? WHERE team_id = ? AND user_id = ? AND (? = 'admin' OR ${keepsAdmin})`)
          .bind(role, teamId, userId, role, teamId).run();
        return memberChange(teamId, userId, result.meta.changes === 1);
      },
      async removeMember(teamId, userId) {
        const result = await db.prepare(`DELETE FROM team_members WHERE team_id = ? AND user_id = ? AND ${keepsAdmin}`)
          .bind(teamId, userId, teamId).run();
        return memberChange(teamId, userId, result.meta.changes === 1);
      },
      async setDisplayName(teamId, userId, displayName) {
        return (await db.prepare('UPDATE team_members SET display_name = ? WHERE team_id = ? AND user_id = ?')
          .bind(displayName, teamId, userId).run()).meta.changes === 1;
      },
      async listInvitations(teamId) {
        return (await db.prepare(`SELECT i.id, i.role, i.created_at, i.expires_at, i.used_at, m.display_name AS used_by_name, i.revoked_at
          FROM team_invitations i LEFT JOIN team_members m ON m.team_id = i.team_id AND m.user_id = i.used_by
          WHERE i.team_id = ? ORDER BY i.created_at DESC, i.id DESC`).bind(teamId).all<TeamInvitation>()).results;
      },
      async createInvitation(invitation) {
        await db.prepare(`INSERT INTO team_invitations (id, team_id, token_hash, role, created_by, created_at, expires_at, used_at, used_by, revoked_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`)
          .bind(invitation.id, invitation.team_id, invitation.token_hash, invitation.role, invitation.created_by,
            invitation.created_at, invitation.expires_at).run();
      },
      async revokeInvitation(teamId, id, now) {
        return (await db.prepare('UPDATE team_invitations SET revoked_at = ? WHERE id = ? AND team_id = ? AND revoked_at IS NULL AND used_at IS NULL')
          .bind(now, id, teamId).run()).meta.changes === 1;
      },
      findUsableInvitation: (tokenHash, now) => db.prepare(`SELECT i.id, i.team_id, t.name AS team_name, i.role, i.expires_at
        FROM team_invitations i JOIN teams t ON t.id = i.team_id
        WHERE i.token_hash = ? AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ? AND t.deleted_at IS NULL`)
        .bind(tokenHash, now).first<UsableInvitation>(),
      async acceptInvitation(tokenHash, userId, displayName, now) {
        // 条件付きの消費が1件だったときだけ、同じbatchの次の文でメンバーを足す。
        const results = await db.batch([
          db.prepare(`UPDATE team_invitations SET used_at = ?, used_by = ?
            WHERE token_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
            AND EXISTS (SELECT 1 FROM teams t WHERE t.id = team_invitations.team_id AND t.deleted_at IS NULL)
            AND NOT EXISTS (SELECT 1 FROM team_members m WHERE m.team_id = team_invitations.team_id AND m.user_id = ?)`)
            .bind(now, userId, tokenHash, now, userId),
          db.prepare(`INSERT INTO team_members (team_id, user_id, role, display_name, joined_at, invitation_id)
            SELECT team_id, ?, role, ?, ?, id FROM team_invitations WHERE token_hash = ? AND used_by = ? AND used_at = ? AND changes() = 1`)
            .bind(userId, displayName, now, tokenHash, userId, now),
        ]);
        return results[0]!.meta.changes === 1;
      },
      async registerWithInvitation(user, tokenHash, displayName, now, limits) {
        // ユーザーは使える招待があり、メールが新しく、（limits があれば）登録の上限に達していないときだけ作る。
        // 作れたときだけ招待を消費し、メンバーを足す。上限の確かめも同じ INSERT の中で行う（同時の申し込みでも超えない）。
        const results = await db.batch([
          db.prepare(`INSERT INTO users (id, email, password_hash, password_salt, password_iterations, created_at, signup_ip_hash, terms_accepted_at, tutorial_step)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM team_invitations i JOIN teams t ON t.id = i.team_id
              WHERE i.token_hash = ? AND i.used_at IS NULL AND i.revoked_at IS NULL AND i.expires_at > ? AND t.deleted_at IS NULL)
              ${limits ? `AND ${signupLimitCondition}` : ''}
            ON CONFLICT(email) DO NOTHING`)
            .bind(user.id, user.email, user.password_hash, user.password_salt, user.password_iterations, user.created_at,
              user.signup_ip_hash ?? null, user.terms_accepted_at ?? null, user.tutorial_step ?? null, tokenHash, now, ...(limits ? signupLimitValues(limits) : [])),
          db.prepare(`UPDATE team_invitations SET used_at = ?, used_by = ?
            WHERE token_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ? AND EXISTS (SELECT 1 FROM users WHERE id = ?)`)
            .bind(now, user.id, tokenHash, now, user.id),
          db.prepare(`INSERT INTO team_members (team_id, user_id, role, display_name, joined_at, invitation_id)
            SELECT team_id, ?, role, ?, ?, id FROM team_invitations WHERE token_hash = ? AND used_by = ? AND changes() = 1`)
            .bind(user.id, displayName, now, tokenHash, user.id),
        ]);
        if (results[0]!.meta.changes === 1) return 'created';
        return await db.prepare('SELECT 1 FROM users WHERE email = ?').bind(user.email).first() ? 'duplicate' : 'invalid';
      },
    },
    teamGoals: {
      async listGoals(teamId) {
        const rows = (await db.prepare(`SELECT ${summaryColumns} FROM goals g WHERE g.team_id = ? AND g.deleted_at IS NULL`)
          .bind(teamId).all<GoalSummary>()).results;
        return filterReachableGoals(rows);
      },
      // 個人の findVisible と同じく、対象から親だけを主キーでたどる。名前は表示名を主キーで引く。
      findGoal: (teamId, id) => db.prepare(`${teamAncestors} SELECT g.*, ub.display_name AS updated_by_name, asg.display_name AS assignee_name FROM goals g
        LEFT JOIN team_members ub ON ub.team_id = g.team_id AND ub.user_id = g.updated_by_user_id
        LEFT JOIN team_members asg ON asg.team_id = g.team_id AND asg.user_id = g.assignee_user_id
        WHERE g.id = ? AND EXISTS (SELECT 1 FROM ancestors WHERE parent_id IS NULL)`)
        .bind(id, teamId, teamId, id).first<TeamGoal>(),
      async listAncestors(teamId, id) {
        return (await db.prepare(`${teamAncestors} SELECT ${summaryColumns} FROM ancestors a CROSS JOIN goals g
          WHERE g.id = a.id AND g.id <> ? AND EXISTS (SELECT 1 FROM ancestors WHERE parent_id IS NULL)`)
          .bind(id, teamId, teamId, id).all<GoalSummary>()).results;
      },
      async listChildren(teamId, parentId) {
        return (await db.prepare(`SELECT ${summaryColumns} FROM goals g
          WHERE g.team_id = ? AND g.parent_id = ? AND g.deleted_at IS NULL ORDER BY g.sort_order, g.id`)
          .bind(teamId, parentId).all<GoalSummary>()).results;
      },
      async listSubtree(teamId, id, includeCompleted, maxDepth) {
        // 個人の listSubtree と同じ形。子は (team_id, parent_id, sort_order) の索引で探す。
        return (await db.prepare(`WITH RECURSIVE subtree(id, depth) AS (
          SELECT id, 1 FROM goals WHERE id = ? AND team_id = ? AND deleted_at IS NULL AND (? = 1 OR completed_at IS NULL)
          UNION ALL
          SELECT g.id, s.depth + 1 FROM subtree s CROSS JOIN goals g
          WHERE s.depth < ? AND g.team_id = ? AND g.parent_id = s.id AND g.deleted_at IS NULL AND (? = 1 OR g.completed_at IS NULL)
        ) SELECT ${summaryColumns} FROM subtree s CROSS JOIN goals g WHERE g.id = s.id ORDER BY g.sort_order, g.id`)
          .bind(id, teamId, includeCompleted ? 1 : 0, maxDepth, teamId, includeCompleted ? 1 : 0).all<GoalSummary>()).results;
      },
      async search(teamId, query, includeCompleted, limit) {
        // 個人の searchVisible と同じく、本文はDB内で検索し、親の表示にも同じ一覧を使う。
        const rows = (await db.prepare(`SELECT ${summaryColumns},
          ((? = 1 OR g.completed_at IS NULL) AND (instr(g.title, ?) > 0 OR instr(g.ideal, ?) > 0 OR instr(g.body, ?) > 0)) AS matches_query
          FROM goals g WHERE g.team_id = ? AND g.deleted_at IS NULL`)
          .bind(includeCompleted ? 1 : 0, query, query, query, teamId).all<GoalSummary & { matches_query: number }>()).results;
        const all: GoalSummary[] = [];
        const matches: GoalSummary[] = [];
        for (const { matches_query, ...goal } of filterReachableGoals(rows)) {
          all.push(goal);
          if (matches_query && matches.length < limit) matches.push(goal);
        }
        return { matches, all };
      },
      async create(goal, limit = 0) {
        const insertSql = `INSERT INTO goals (id, user_id, team_id, parent_id, title, ideal, body, status, due_date, completed_at, sort_order,
          created_at, updated_at, deleted_at, last_ai_at, last_ai_name, assignee_user_id, updated_by_user_id)
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
            (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM goals WHERE team_id = ? AND parent_id IS ? AND deleted_at IS NULL),
            ?, ?, NULL, ?, ?, ?, ?`;
        const values = [goal.id, goal.user_id, goal.team_id, goal.parent_id, goal.title, goal.ideal, goal.body, goal.status, goal.due_date,
          goal.completed_at, goal.team_id, goal.parent_id, goal.created_at, goal.updated_at, goal.last_ai_at, goal.last_ai_name,
          goal.assignee_user_id, goal.updated_by_user_id];
        // 個人と同じく、上限があるときは作った人の数を数えることと作ることを 1 つの文で行う。
        const insert = limit > 0
          ? db.prepare(`${ownedLiveGoals} ${insertSql} WHERE ${ownedLiveCount} < ?`).bind(goal.user_id, ...values, limit)
          : db.prepare(insertSql).bind(...values);
        // 個人と同じく、親が作った人の今日のToDoにあれば子も入れる（作った人の ToDo にだけ）。
        const [inserted] = await db.batch([insert, ...(goal.parent_id === null ? [] : [appendTodayStatement(db, goal.user_id, goal.id, goal.created_at, goal.parent_id)])]);
        return inserted!.meta.changes === 1;
      },
      async update(teamId, id, patch, now, userId, source) {
        const statements = [];
        if (patch.body !== undefined) {
          // 個人と同じく、人は本文が変わるときだけ、AI は呼び出しごとに前の版を同じbatchで残し、最新20件にする。
          statements.push(db.prepare(`INSERT INTO goal_body_versions (goal_id, body, created_at, source)
            SELECT id, body, ?, ? FROM goals WHERE id = ? AND team_id = ? AND deleted_at IS NULL AND (body <> ? OR ? IS NOT NULL)`)
            .bind(now, source ?? null, id, teamId, patch.body, source ?? null));
          statements.push(db.prepare(`DELETE FROM goal_body_versions WHERE goal_id = ? AND id NOT IN (
            SELECT id FROM goal_body_versions WHERE goal_id = ? ORDER BY id DESC LIMIT 20)`)
            .bind(id, id));
        }
        const entries = Object.entries(patch).filter(([key, value]) => writableColumns.has(key) && value !== undefined);
        const stamp = source === undefined ? [] : [now, source];
        statements.push(db.prepare(`UPDATE goals SET ${entries.map(([key]) => `${key} = ?, `).join('')}${source === undefined ? '' : 'last_ai_at = ?, last_ai_name = ?, '}updated_by_user_id = ?, updated_at = ?
          WHERE id = ? AND team_id = ? AND deleted_at IS NULL`)
          .bind(...entries.map(([, value]) => value as string | null), ...stamp, userId, now, id, teamId));
        await db.batch(statements);
      },
      async move(teamId, id, parentId, orders, now, userId) {
        await db.batch([
          db.prepare('UPDATE goals SET parent_id = ?, updated_by_user_id = ?, updated_at = ? WHERE id = ? AND team_id = ? AND deleted_at IS NULL')
            .bind(parentId, userId, now, id, teamId),
          ...orders.map((order) => db.prepare('UPDATE goals SET sort_order = ?, updated_at = ? WHERE id = ? AND team_id = ? AND deleted_at IS NULL')
            .bind(order.sort_order, now, order.id, teamId)),
        ]);
      },
      async softDelete(teamId, id, now, userId) {
        await db.prepare('UPDATE goals SET deleted_at = ?, updated_by_user_id = ?, updated_at = ? WHERE id = ? AND team_id = ? AND deleted_at IS NULL')
          .bind(now, userId, now, id, teamId).run();
      },
      async listComments(teamId, goalId) {
        // 書いた人は表示名だけを返し、メールアドレスは読まない。抜けた人は null。
        return (await db.prepare(`SELECT c.id, c.goal_id, c.user_id, m.display_name, c.text, c.created_at, c.ai_name
          FROM goal_comments c LEFT JOIN team_members m ON m.team_id = ? AND m.user_id = c.user_id
          WHERE c.goal_id = ? AND c.deleted_at IS NULL ORDER BY c.created_at, c.id`).bind(teamId, goalId).all<TeamComment>()).results;
      },
      findComment: (id) => db.prepare('SELECT id, goal_id, user_id FROM goal_comments WHERE id = ? AND deleted_at IS NULL')
        .bind(id).first<Pick<TeamComment, 'id' | 'goal_id' | 'user_id'>>(),
      async createComment(comment) {
        const insert = db.prepare('INSERT INTO goal_comments (id, goal_id, user_id, text, created_at, deleted_at, ai_name) VALUES (?, ?, ?, ?, ?, NULL, ?)')
          .bind(comment.id, comment.goal_id, comment.user_id, comment.text, comment.created_at, comment.ai_name);
        if (comment.ai_name === null) { await insert.run(); return; }
        // AI のコメントは同じbatchで AI の印だけを付ける（最後に直した人・更新時刻は変えない）。
        await db.batch([insert, db.prepare('UPDATE goals SET last_ai_at = ?, last_ai_name = ? WHERE id = ? AND team_id IS NOT NULL')
          .bind(comment.created_at, comment.ai_name, comment.goal_id)]);
      },
      async softDeleteComment(userId, id, now) {
        await db.prepare('UPDATE goal_comments SET deleted_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL').bind(now, id, userId).run();
      },
      async moveFromPersonal(userId, goalId, teamId, parentId, sourceOrders, now) {
        // 1文目で起点と個人の子孫をまとめて移す（子は既存の (user_id, parent_id) 索引で探す）。
        // 権限・親の確認も同じ文に入れ、どれかが崩れていれば何も移さない。後の文は移せたときだけ効く。
        const moved = 'EXISTS (SELECT 1 FROM goals WHERE id = ? AND team_id = ?)';
        const results = await db.batch([
          db.prepare(`WITH RECURSIVE subtree(id) AS (
              SELECT id FROM goals WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND team_id IS NULL
              UNION
              SELECT g.id FROM subtree s CROSS JOIN goals g
              WHERE g.user_id = ? AND g.parent_id = s.id AND g.deleted_at IS NULL AND g.team_id IS NULL
            ) UPDATE goals SET team_id = ?, updated_by_user_id = ?, updated_at = ? WHERE id IN (SELECT id FROM subtree)
            AND EXISTS (SELECT 1 FROM team_members m JOIN teams t ON t.id = m.team_id
              WHERE m.team_id = ? AND m.user_id = ? AND m.role IN ('admin', 'editor') AND t.deleted_at IS NULL)
            AND (? IS NULL OR EXISTS (SELECT 1 FROM goals p WHERE p.id = ? AND p.team_id = ? AND p.deleted_at IS NULL))`)
            .bind(goalId, userId, userId, teamId, userId, now, teamId, userId, parentId, parentId, teamId),
          db.prepare(`UPDATE goals SET parent_id = ?, sort_order = (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM goals
              WHERE team_id = ? AND parent_id IS ? AND deleted_at IS NULL AND id <> ?)
            WHERE id = ? AND user_id = ? AND team_id = ?`)
            .bind(parentId, teamId, parentId, goalId, goalId, userId, teamId),
          ...sourceOrders.map((order) => db.prepare(`UPDATE goals SET sort_order = ?, updated_at = ?
            WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND team_id IS NULL AND ${moved}`)
            .bind(order.sort_order, now, order.id, userId, goalId, teamId)),
        ]);
        return results[0]!.meta.changes > 0;
      },
    },
  };
}
