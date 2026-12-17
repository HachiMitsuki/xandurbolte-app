import type { D1Database } from '@cloudflare/workers-types';
import type { Goal, GoalSummary, GoalComment, GoalBodyVersion } from '../../shared/goals';
import type { Stores } from './types';
import type { TodayTodo } from '../../shared/today';
import { filterReachableGoals } from './goal-visibility';

// この保管庫は個人の窓口用で、team_id が NULL のゴールだけを扱う。グループのゴールは作った人のものでも含めない。
// 例外は今日のToDoの一覧（todayTodos.listVisible）で、メンバーのグループのゴールを別の部分として足す。
export const summaryColumns = 'g.id, g.user_id, g.parent_id, g.title, g.status, g.due_date, g.completed_at, g.sort_order, g.created_at, g.updated_at, g.deleted_at, g.last_ai_at, g.last_ai_name, g.team_id, g.assignee_user_id, g.updated_by_user_id';

// seedSql は内部の SELECT のみ。bind は種の引数、所有者、所有者の順。
// 各種から主キーで親をたどり、根に到達した種だけを残す。UNION で循環を止める。グループのゴールは通さない。
export function visibilityFromSeeds(seedSql: string): string {
  return `WITH RECURSIVE seeds(id) AS (${seedSql}), ancestors(goal_id, id, parent_id) AS (
    SELECT s.id, g.id, g.parent_id FROM seeds s CROSS JOIN goals g
    WHERE g.id = s.id AND g.user_id = ? AND g.deleted_at IS NULL AND g.team_id IS NULL
    UNION
    SELECT a.goal_id, g.id, g.parent_id FROM ancestors a CROSS JOIN goals g
    WHERE g.id = a.parent_id AND g.user_id = ? AND g.deleted_at IS NULL AND g.team_id IS NULL
  ), visible(id) AS (SELECT goal_id FROM ancestors WHERE parent_id IS NULL)`;
}

// 今日のToDoの最後に足す。parentId を渡したときは、その親が同じ人の今日のToDoにあるときだけ足す（子の自動追加）。
// 個人のゴールとグループのゴールの作成で、ゴールの INSERT と同じbatchに入れる。
// 上限でゴールを作らなかったときに備え、ゴールが無ければ何もしない。
export function appendTodayStatement(db: D1Database, userId: string, goalId: string, now: string, parentId: string | null = null) {
  return db.prepare(`
    INSERT INTO today_todos (user_id, goal_id, sort_order, added_at)
    SELECT ?, ?, COALESCE((SELECT MAX(sort_order) FROM today_todos WHERE user_id = ?), -1) + 1, ?
    WHERE (? IS NULL OR EXISTS (SELECT 1 FROM today_todos WHERE user_id = ? AND goal_id = ?)) AND EXISTS (SELECT 1 FROM goals WHERE id = ?)
    ON CONFLICT(user_id, goal_id) DO NOTHING`)
    .bind(userId, goalId, userId, now, parentId, userId, parentId, goalId);
}

/**
 * 無料の上限で数える「その人が作った、画面から見えるゴール」。bind は本人の ID 1 つ。
 * - 個人のゴール: 本人の根（親なし）から、消していない子だけをたどった物。消した親の下の物は画面に出ず消せないので数えない。
 * - グループのゴール: 消していないグループの根から、消していない子だけをたどった物のうち、本人が作った物。
 *   グループを消しても中のゴールには印が付かないので、グループの消した印で外す。
 * 子は (user_id, parent_id) と (team_id, parent_id) の索引で探す。根から下へたどるので循環は入らない（UNION は念のため）。
 */
export const ownedLiveGoals = `WITH RECURSIVE me(id) AS (SELECT ?),
  owned_personal(id) AS (
    SELECT g.id FROM me CROSS JOIN goals g
    WHERE g.user_id = me.id AND g.parent_id IS NULL AND g.deleted_at IS NULL AND g.team_id IS NULL
    UNION
    SELECT g.id FROM owned_personal p CROSS JOIN me CROSS JOIN goals g
    WHERE g.user_id = me.id AND g.parent_id = p.id AND g.deleted_at IS NULL AND g.team_id IS NULL
  ),
  owned_teams(team_id) AS (
    SELECT DISTINCT g.team_id FROM me CROSS JOIN goals g CROSS JOIN teams t
    WHERE g.user_id = me.id AND g.team_id IS NOT NULL AND g.deleted_at IS NULL AND t.id = g.team_id AND t.deleted_at IS NULL
  ),
  team_tree(id, team_id, user_id) AS (
    SELECT g.id, g.team_id, g.user_id FROM owned_teams o CROSS JOIN goals g
    WHERE g.team_id = o.team_id AND g.parent_id IS NULL AND g.deleted_at IS NULL
    UNION
    SELECT g.id, g.team_id, g.user_id FROM team_tree p CROSS JOIN goals g
    WHERE g.team_id = p.team_id AND g.parent_id = p.id AND g.deleted_at IS NULL
  )`;
/** ownedLiveGoals の後ろで使う、その数。 */
export const ownedLiveCount = `((SELECT COUNT(*) FROM owned_personal)
  + (SELECT COUNT(*) FROM team_tree CROSS JOIN me WHERE team_tree.user_id = me.id))`;

/** 個人のゴールを 1 件足す INSERT … SELECT（あとに WHERE を続けられる）。bind は personalGoalValues の順。 */
export const personalGoalInsertSql = `INSERT INTO goals (id, user_id, parent_id, title, ideal, body, status, due_date, completed_at, sort_order, created_at, updated_at, deleted_at, last_ai_at, last_ai_name)
  SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?,
    (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM goals WHERE user_id = ? AND parent_id IS ? AND deleted_at IS NULL AND team_id IS NULL),
    ?, ?, NULL, ?, ?`;
export const personalGoalValues = (goal: Goal) => [goal.id, goal.user_id, goal.parent_id, goal.title, goal.ideal, goal.body, goal.status, goal.due_date, goal.completed_at,
  goal.user_id, goal.parent_id, goal.created_at, goal.updated_at, goal.last_ai_at, goal.last_ai_name];

export function createD1GoalStores(db: D1Database): Pick<Stores, 'goals' | 'goalComments' | 'todayTodos'> {
  const appendToday = (userId: string, goalId: string, now: string, parentId: string | null = null) => appendTodayStatement(db, userId, goalId, now, parentId);
  return {
    goals: {
      async searchVisible(userId, query, includeCompleted, limit) {
        // 本文はDB内で検索し、親の表示にも同じ一覧を使う。
        const rows = (await db.prepare(`SELECT ${summaryColumns},
          ((? = 1 OR g.completed_at IS NULL) AND (instr(g.title, ?) > 0 OR instr(g.ideal, ?) > 0 OR instr(g.body, ?) > 0)) AS matches_query
          FROM goals g WHERE g.user_id = ? AND g.deleted_at IS NULL AND g.team_id IS NULL`)
          .bind(includeCompleted ? 1 : 0, query, query, query, userId).all<GoalSummary & { matches_query: number }>()).results;
        const all: GoalSummary[] = [];
        const matches: GoalSummary[] = [];
        for (const { matches_query, ...goal } of filterReachableGoals(rows)) {
          all.push(goal);
          if (matches_query && matches.length < limit) matches.push(goal);
        }
        return { matches, all };
      },
      async listVisible(userId) {
        const rows = (await db.prepare(`SELECT ${summaryColumns} FROM goals g WHERE g.user_id = ? AND g.deleted_at IS NULL AND g.team_id IS NULL`)
          .bind(userId).all<GoalSummary>()).results;
        return filterReachableGoals(rows);
      },
      // 対象から親だけを主キーで探す。UNIONで循環を止め、根に届かなければ非表示。
      findVisible: (userId, id) => db.prepare(`WITH RECURSIVE ancestors(id, parent_id) AS (
        SELECT id, parent_id FROM goals WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND team_id IS NULL
        UNION
        SELECT g.id, g.parent_id FROM ancestors a CROSS JOIN goals g
        WHERE g.id = a.parent_id AND g.user_id = ? AND g.deleted_at IS NULL AND g.team_id IS NULL
      ) SELECT g.* FROM goals g WHERE g.id = ? AND EXISTS (SELECT 1 FROM ancestors WHERE parent_id IS NULL)`)
        .bind(id, userId, userId, id).first<Goal>(),
      async listAncestors(userId, id) {
        return (await db.prepare(`${visibilityFromSeeds('SELECT ?')}
          SELECT ${summaryColumns} FROM ancestors a CROSS JOIN goals g
          WHERE g.id = a.id AND g.id <> ? AND EXISTS (SELECT 1 FROM visible)`)
          .bind(id, userId, userId, id).all<GoalSummary>()).results;
      },
      async listChildren(userId, parentId) {
        return (await db.prepare(`SELECT ${summaryColumns} FROM goals g
          WHERE g.user_id = ? AND g.parent_id = ? AND g.deleted_at IS NULL AND g.team_id IS NULL ORDER BY g.sort_order, g.id`)
          .bind(userId, parentId).all<GoalSummary>()).results;
      },
      async listSubtree(userId, id, includeCompleted, maxDepth) {
        return (await db.prepare(`WITH RECURSIVE subtree(id, depth) AS (
          SELECT id, 1 FROM goals WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND team_id IS NULL
            AND (? = 1 OR completed_at IS NULL)
          UNION ALL
          SELECT g.id, s.depth + 1 FROM subtree s CROSS JOIN goals g
          WHERE s.depth < ? AND g.user_id = ? AND g.parent_id = s.id AND g.deleted_at IS NULL AND g.team_id IS NULL
            AND (? = 1 OR g.completed_at IS NULL)
        ) SELECT ${summaryColumns} FROM subtree s CROSS JOIN goals g WHERE g.id = s.id ORDER BY g.sort_order, g.id`)
          .bind(id, userId, includeCompleted ? 1 : 0, maxDepth, userId, includeCompleted ? 1 : 0).all<GoalSummary>()).results;
      },
      async create(goal, limit = 0) {
        // 上限があるときは、数えることと作ることを 1 つの文で行う（同時に作っても上限を超えない）。
        const insert = limit > 0
          ? db.prepare(`${ownedLiveGoals} ${personalGoalInsertSql} WHERE ${ownedLiveCount} < ?`).bind(goal.user_id, ...personalGoalValues(goal), limit)
          : db.prepare(personalGoalInsertSql).bind(...personalGoalValues(goal));
        const [inserted] = await db.batch([insert, ...(goal.parent_id === null ? [] : [appendToday(goal.user_id, goal.id, goal.created_at, goal.parent_id)])]);
        return inserted!.meta.changes === 1;
      },
      async countOwnedLive(userId) {
        return (await db.prepare(`${ownedLiveGoals} SELECT ${ownedLiveCount} AS n`).bind(userId).first<{ n: number }>())?.n ?? 0;
      },
      async update(userId, id, patch, now, source) {
        const statements = [];
        if (patch.body !== undefined) {
          // Read the previous value inside the same transaction as the update.
          statements.push(db.prepare(`INSERT INTO goal_body_versions (goal_id, body, created_at, source)
            SELECT id, body, ?, ? FROM goals WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND team_id IS NULL AND (body <> ? OR ? IS NOT NULL)`)
            .bind(now, source ?? null, id, userId, patch.body, source ?? null));
          statements.push(db.prepare(`DELETE FROM goal_body_versions WHERE goal_id = ? AND id NOT IN (
            SELECT id FROM goal_body_versions WHERE goal_id = ? ORDER BY id DESC LIMIT 20)`)
            .bind(id, id));
        }
        const entries = Object.entries({ ...patch, ...(source === undefined ? {} : { last_ai_at: now, last_ai_name: source }) });
        statements.push(db.prepare(`UPDATE goals SET ${entries.map(([key]) => `${key} = ?, `).join('')}updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND team_id IS NULL`)
          .bind(...entries.map(([, value]) => value), now, id, userId));
        await db.batch(statements);
      },
      async move(userId, id, parentId, orders, now) {
        await db.batch([
          db.prepare('UPDATE goals SET parent_id = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND team_id IS NULL').bind(parentId, now, id, userId),
          ...orders.map((order) => db.prepare('UPDATE goals SET sort_order = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND team_id IS NULL')
            .bind(order.sort_order, now, order.id, userId)),
        ]);
      },
      async softDelete(userId, id, now) {
        await db.prepare('UPDATE goals SET deleted_at = ?, updated_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND team_id IS NULL')
          .bind(now, now, id, userId).run();
      },
      async listBodyVersions(goalId) {
        return (await db.prepare('SELECT goal_id, body, created_at, source FROM goal_body_versions WHERE goal_id = ? ORDER BY id DESC').bind(goalId).all<GoalBodyVersion>()).results;
      },
    },
    todayTodos: {
      async contains(userId, goalId) {
        return await db.prepare('SELECT 1 FROM today_todos WHERE user_id = ? AND goal_id = ?')
          .bind(userId, goalId).first() !== null;
      },
      async listVisible(userId) {
        // ToDoに登録された対象の親だけを確認し、無関係なゴールを読まない。
        // 個人の部分（ancestors）は今までと同じ。グループの部分（team_ancestors）は UNION ALL で足し、
        // ToDo の行のゴールから、今メンバーで削除していないグループの中だけを主キーで親へたどる（グループの木は読まない）。
        // 2つを合わせた並べ替え（ORDER BY）は、最初の SELECT の列の別名（AS）で指す。
        return (await db.prepare(`WITH RECURSIVE ancestors(goal_id, id, parent_id) AS (
          SELECT t.goal_id, g.id, g.parent_id FROM today_todos t CROSS JOIN goals g
          WHERE t.user_id = ? AND g.id = t.goal_id AND g.user_id = ? AND g.deleted_at IS NULL AND g.team_id IS NULL
          UNION
          SELECT a.goal_id, g.id, g.parent_id FROM ancestors a CROSS JOIN goals g
          WHERE g.id = a.parent_id AND g.user_id = ? AND g.deleted_at IS NULL AND g.team_id IS NULL
        ), team_ancestors(goal_id, team_id, team_name, id, parent_id) AS (
          SELECT t.goal_id, tg.team_id, tt.name, tg.id, tg.parent_id
          FROM today_todos t CROSS JOIN goals tg CROSS JOIN team_members tm CROSS JOIN teams tt
          WHERE t.user_id = ? AND tg.id = t.goal_id AND tg.team_id IS NOT NULL AND tg.deleted_at IS NULL
            AND tm.team_id = tg.team_id AND tm.user_id = t.user_id AND tt.id = tg.team_id AND tt.deleted_at IS NULL
          UNION
          SELECT a.goal_id, a.team_id, a.team_name, tg.id, tg.parent_id FROM team_ancestors a CROSS JOIN goals tg
          WHERE tg.id = a.parent_id AND tg.team_id = a.team_id AND tg.deleted_at IS NULL
        )
          SELECT t.goal_id AS goal_id, t.sort_order AS sort_order, t.added_at, g.title, g.parent_id, g.status, g.due_date, g.completed_at,
            NULL AS team_id, NULL AS team_name
          FROM ancestors a JOIN today_todos t ON t.goal_id = a.goal_id JOIN goals g ON g.id = t.goal_id
          WHERE a.parent_id IS NULL AND t.user_id = ?
          UNION ALL
          SELECT t.goal_id, t.sort_order, t.added_at, tg.title, tg.parent_id, tg.status, tg.due_date, tg.completed_at,
            a.team_id, a.team_name
          FROM team_ancestors a JOIN today_todos t ON t.goal_id = a.goal_id JOIN goals tg ON tg.id = t.goal_id
          WHERE a.parent_id IS NULL AND t.user_id = ?
          ORDER BY sort_order, goal_id`)
          .bind(userId, userId, userId, userId, userId, userId).all<TodayTodo>()).results;
      },
      async add(userId, goalId, now) { return (await appendToday(userId, goalId, now).run()).meta.changes === 1; },
      async remove(userId, goalId) {
        return (await db.prepare('DELETE FROM today_todos WHERE user_id = ? AND goal_id = ?').bind(userId, goalId).run()).meta.changes === 1;
      },
      async reorder(userId, orders) {
        await db.batch(orders.map((order) => db.prepare('UPDATE today_todos SET sort_order = ? WHERE user_id = ? AND goal_id = ?')
          .bind(order.sort_order, userId, order.goal_id)));
      },
    },
    goalComments: {
      async list(goalId) {
        return (await db.prepare(`SELECT c.*, u.email FROM goal_comments c JOIN users u ON c.user_id = u.id
          WHERE c.goal_id = ? AND c.deleted_at IS NULL ORDER BY c.created_at, c.id`).bind(goalId).all<GoalComment>()).results;
      },
      find: (id) => db.prepare('SELECT c.*, u.email FROM goal_comments c JOIN users u ON c.user_id = u.id WHERE c.id = ? AND c.deleted_at IS NULL')
        .bind(id).first<GoalComment>(),
      async create(comment) {
        await db.batch([
          db.prepare('INSERT INTO goal_comments (id, goal_id, user_id, text, created_at, deleted_at, ai_name) VALUES (?, ?, ?, ?, ?, NULL, ?)')
            .bind(comment.id, comment.goal_id, comment.user_id, comment.text, comment.created_at, comment.ai_name),
          ...(comment.ai_name === null ? [] : [db.prepare('UPDATE goals SET last_ai_at = ?, last_ai_name = ?, updated_at = ? WHERE id = ? AND user_id = ? AND team_id IS NULL')
            .bind(comment.created_at, comment.ai_name, comment.created_at, comment.goal_id, comment.user_id)]),
        ]);
      },
      async softDelete(userId, id, now) {
        await db.prepare('UPDATE goal_comments SET deleted_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL').bind(now, id, userId).run();
      },
    },
  };
}
