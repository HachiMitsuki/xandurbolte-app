import { summarizeGoal, type Goal, type GoalComment, type GoalBodyVersion } from '../../shared/goals';
import type { Stores, TeamMemberRecord, TeamRecord } from './types';
import type { TodayTodo, TodayTodoRecord } from '../../shared/today';

/** 個人とグループの保管庫が同じゴール・コメント・本文履歴・ToDo・グループの所属を共有するための中身。 */
export interface MemoryGoalState {
  goals: Map<string, Goal>;
  comments: Map<string, GoalComment>;
  versions: Map<string, GoalBodyVersion[]>;
  todos: Map<string, Map<string, TodayTodoRecord>>;
  teams: Map<string, TeamRecord>;
  members: Map<string, Map<string, TeamMemberRecord>>;
}
export function createMemoryGoalState(): MemoryGoalState {
  return { goals: new Map(), comments: new Map(), versions: new Map(), todos: new Map(), teams: new Map(), members: new Map() };
}
/** team_id が無い（null）ゴールだけが個人のゴール。 */
export const isPersonal = (goal: Goal) => (goal.team_id ?? null) === null;

/** 削除していないグループのメンバーなら、その所属。D1版の findMembership と同じ決まり。 */
export function memoryMembership(state: MemoryGoalState, teamId: string, userId: string): TeamMemberRecord | null {
  const team = state.teams.get(teamId);
  if (!team || team.deleted_at !== null) return null;
  return state.members.get(teamId)?.get(userId) ?? null;
}
/** 本人の個人のゴールで、削除していない親だけで根までつながるか。 */
export function memoryPersonalVisible(state: MemoryGoalState, userId: string, id: string): boolean {
  const seen = new Set<string>();
  let current: string | null = id;
  while (current !== null) {
    if (seen.has(current)) return false;
    seen.add(current);
    const goal = state.goals.get(current);
    if (!goal || goal.user_id !== userId || goal.deleted_at !== null || !isPersonal(goal)) return false;
    current = goal.parent_id;
  }
  return true;
}
/** そのグループのゴールで、削除していない同じグループの親だけで根までつながるか。 */
export function memoryTeamVisible(state: MemoryGoalState, teamId: string, id: string): boolean {
  const seen = new Set<string>();
  let current: string | null = id;
  while (current !== null) {
    if (seen.has(current)) return false;
    seen.add(current);
    const goal = state.goals.get(current);
    if (!goal || goal.team_id !== teamId || goal.deleted_at !== null) return false;
    current = goal.parent_id;
  }
  return true;
}
/** 本人が扱えるグループのゴールなら、その所属。write なら書ける人以上だけ。 */
export function memoryTeamAccess(state: MemoryGoalState, userId: string, id: string, write = false): TeamMemberRecord | null {
  const goal = state.goals.get(id);
  if (!goal || goal.team_id === null || goal.deleted_at !== null) return null;
  const membership = memoryMembership(state, goal.team_id, userId);
  if (!membership || (write && membership.role === 'viewer') || !memoryTeamVisible(state, goal.team_id, id)) return null;
  return membership;
}
/** 依頼などで使う: 個人のゴールか、メンバーのグループのゴール。 */
export const memoryGoalAccessible = (state: MemoryGoalState, userId: string, id: string, write = false) =>
  memoryPersonalVisible(state, userId, id) || memoryTeamAccess(state, userId, id, write) !== null;

/**
 * 無料の上限で数える「その人が作った、画面から見えるゴール」の数（D1 版の ownedLiveGoals と同じ決まり）。
 * 個人は根までつながる物、グループは消していないグループの根までつながる物。消した親の下の物・消したグループの物は数えない。
 */
export function memoryCountOwnedLive(state: MemoryGoalState, userId: string): number {
  return [...state.goals.values()].filter((goal) => {
    if (goal.user_id !== userId || goal.deleted_at !== null) return false;
    if (isPersonal(goal)) return memoryPersonalVisible(state, userId, goal.id);
    const team = state.teams.get(goal.team_id!);
    return !!team && team.deleted_at === null && memoryTeamVisible(state, goal.team_id!, goal.id);
  }).length;
}

/** 最後に足す。登録済みなら並びを変えず false。 */
export function memoryAddToday(state: MemoryGoalState, userId: string, goalId: string, now: string): boolean {
  const rows = state.todos.get(userId) ?? new Map<string, TodayTodoRecord>();
  if (rows.has(goalId)) return false;
  const sort_order = Math.max(-1, ...[...rows.values()].map((row) => row.sort_order)) + 1;
  rows.set(goalId, { user_id: userId, goal_id: goalId, sort_order, added_at: now });
  state.todos.set(userId, rows);
  return true;
}

// この保管庫は個人の窓口用で、グループのゴールは作った人のものでも扱わない。
// 例外は今日のToDoの一覧で、メンバーのグループのゴールも（個人の行とは別に確かめて）含める。
export function createMemoryGoalStores(state: MemoryGoalState = createMemoryGoalState()): Pick<Stores, 'goals' | 'goalComments' | 'todayTodos'> {
  const { goals, comments, versions, todos } = state;
  const visible = (userId: string, id: string) => memoryPersonalVisible(state, userId, id);
  return {
    goals: {
      async searchVisible(userId, query, includeCompleted, limit) {
        const all = [...goals.values()].filter((goal) => visible(userId, goal.id))
          .sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id));
        const matches = all.filter((goal) => (includeCompleted || !goal.completed_at)
          && [goal.title, goal.ideal, goal.body].some((text) => text.includes(query))).slice(0, limit);
        return { matches: matches.map(summarizeGoal), all: all.map(summarizeGoal) };
      },
      async listVisible(userId) {
        return [...goals.values()].filter((goal) => visible(userId, goal.id))
          .sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id)).map(summarizeGoal);
      },
      async findVisible(userId, id) { return visible(userId, id) ? { ...goals.get(id)! } : null; },
      async listAncestors(userId, id) {
        if (!visible(userId, id)) return [];
        const ancestors: Goal[] = [];
        let parentId = goals.get(id)!.parent_id;
        while (parentId !== null) {
          const parent = goals.get(parentId)!;
          ancestors.push(parent);
          parentId = parent.parent_id;
        }
        return ancestors.map(summarizeGoal);
      },
      async listChildren(userId, parentId) {
        return [...goals.values()].filter((goal) => goal.user_id === userId && goal.parent_id === parentId && goal.deleted_at === null && isPersonal(goal))
          .sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id)).map(summarizeGoal);
      },
      async listSubtree(userId, id, includeCompleted, maxDepth) {
        const result: Goal[] = [];
        const visit = (goalId: string, depth: number) => {
          const goal = goals.get(goalId);
          if (!goal || goal.user_id !== userId || goal.deleted_at !== null || !isPersonal(goal)
            || (!includeCompleted && goal.completed_at !== null)) return;
          result.push(goal);
          if (depth < maxDepth) for (const child of goals.values()) if (child.parent_id === goalId) visit(child.id, depth + 1);
        };
        visit(id, 1);
        return result.sort((a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id)).map(summarizeGoal);
      },
      async create(goal, limit = 0) {
        // 数えてから作るまでに await をはさまない（同時に作っても上限を超えない。D1 版の 1 文と同じ）。
        if (limit > 0 && memoryCountOwnedLive(state, goal.user_id) >= limit) return false;
        const siblings = [...goals.values()].filter((item) => item.user_id === goal.user_id && item.parent_id === goal.parent_id
          && !item.deleted_at && isPersonal(item));
        goals.set(goal.id, { ...goal, team_id: null, sort_order: Math.max(-1, ...siblings.map((item) => item.sort_order)) + 1 });
        if (goal.parent_id !== null && todos.get(goal.user_id)?.has(goal.parent_id)) memoryAddToday(state, goal.user_id, goal.id, goal.created_at);
        return true;
      },
      async countOwnedLive(userId) { return memoryCountOwnedLive(state, userId); },
      async update(userId, id, patch, now, source) {
        if (!visible(userId, id)) return;
        const goal = goals.get(id)!;
        if (patch.body !== undefined && (patch.body !== goal.body || source !== undefined)) {
          const history = versions.get(id) ?? [];
          history.unshift({ goal_id: id, body: goal.body, created_at: now, source: source ?? null });
          versions.set(id, history.slice(0, 20));
        }
        goals.set(id, { ...goal, ...patch, updated_at: now, ...(source === undefined ? {} : { last_ai_at: now, last_ai_name: source }) });
      },
      async move(userId, id, parentId, orders, now) {
        if (!visible(userId, id)) return;
        goals.get(id)!.parent_id = parentId;
        for (const order of orders) {
          const goal = goals.get(order.id);
          if (goal?.user_id === userId && isPersonal(goal)) Object.assign(goal, { sort_order: order.sort_order, updated_at: now });
        }
      },
      async softDelete(userId, id, now) {
        if (visible(userId, id)) Object.assign(goals.get(id)!, { deleted_at: now, updated_at: now });
      },
      async listBodyVersions(goalId) { return (versions.get(goalId) ?? []).map((version) => ({ ...version })); },
    },
    todayTodos: {
      async contains(userId, goalId) { return todos.get(userId)?.has(goalId) ?? false; },
      async listVisible(userId) {
        return [...(todos.get(userId)?.values() ?? [])]
          .sort((a, b) => a.sort_order - b.sort_order || a.goal_id.localeCompare(b.goal_id))
          .flatMap(({ user_id: _userId, ...row }): TodayTodo[] => {
            const goal = goals.get(row.goal_id);
            if (!goal) return [];
            const { title, parent_id, status, due_date, completed_at } = goal;
            if (visible(userId, row.goal_id)) return [{ ...row, title, parent_id, status, due_date, completed_at, team_id: null, team_name: null }];
            // グループのゴールは、今メンバーで、グループの根までつながるときだけ（抜けたら出ない）。
            if (!memoryTeamAccess(state, userId, row.goal_id)) return [];
            return [{ ...row, title, parent_id, status, due_date, completed_at, team_id: goal.team_id, team_name: state.teams.get(goal.team_id!)!.name }];
          });
      },
      async add(userId, goalId, now) { return memoryAddToday(state, userId, goalId, now); },
      async remove(userId, goalId) { return todos.get(userId)?.delete(goalId) ?? false; },
      async reorder(userId, orders) {
        for (const order of orders) {
          const row = todos.get(userId)?.get(order.goal_id);
          if (row) row.sort_order = order.sort_order;
        }
      },
    },
    goalComments: {
      async list(goalId) {
        return [...comments.values()].filter((comment) => comment.goal_id === goalId && !comment.deleted_at)
          .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)).map((comment) => ({ ...comment }));
      },
      async find(id) { const comment = comments.get(id); return comment && !comment.deleted_at ? { ...comment } : null; },
      async create(comment) {
        comments.set(comment.id, { ...comment });
        const goal = goals.get(comment.goal_id)!;
        if (comment.ai_name !== null && goal.user_id === comment.user_id && isPersonal(goal)) Object.assign(goal, {
          last_ai_at: comment.created_at, last_ai_name: comment.ai_name, updated_at: comment.created_at,
        });
      },
      async softDelete(userId, id, now) {
        const comment = comments.get(id);
        if (comment?.user_id === userId) comment.deleted_at = now;
      },
    },
  };
}
