import { MemoryAccount } from './account-memory';
import { summarizeGoal, type Goal } from '../../shared/goals';
import type { TeamComment, TeamGoal } from '../../shared/teams';
import type { MemberChange, Stores, TeamInvitationRecord, TeamMemberRecord, UserRecord } from './types';
import { createMemoryTeamMinutesStore } from './team-minutes-memory';
import { compareGoalOrder, filterReachableGoals } from './goal-visibility';
import { isPersonal, memoryAddToday, memoryCountOwnedLive, memoryMembership, memoryTeamVisible, type MemoryGoalState } from './goals-memory';
import { withinSignupLimits } from './signup-limits';

const writableColumns = new Set(['title', 'ideal', 'body', 'status', 'due_date', 'completed_at', 'assignee_user_id']);

/** D1版と同じ決まりをテスト用に再現する。確認から書き込みまでの間に await を挟まない。 */
export function createMemoryTeamStores(state: MemoryGoalState, users: Map<string, UserRecord>, account = new MemoryAccount()): Pick<Stores, 'teams' | 'teamGoals' | 'teamMessages' | 'teamMinutes'> {
  const { goals, comments, versions, teams, members } = state;
  const invitations = new Map<string, TeamInvitationRecord>();
  // チャット。D1 の teams.last_message_seq・team_members.last_read_seq・team_messages に当たる。
  const lastSeq = new Map<string, number>(), lastRead = new Map<string, number>();
  const { messages } = account;
  const readKey = (teamId: string, userId: string) => `${teamId}\u0000${userId}`;
  account.cleanup.push(({ id, teams: removed, next, now }) => {
    for (const [key, row] of invitations) {
      if (removed.has(row.team_id)) invitations.delete(key);
      if (row.used_by === id) row.used_by = null;
      if (row.created_by === id && !removed.has(row.team_id)) {
        row.created_by = next.get(row.team_id)!;
        if (!row.used_at) row.revoked_at ??= now;
      }
    }
    for (const [key, row] of messages) if (removed.has(row.team_id) || row.user_id === id) messages.delete(key);
    for (const key of removed) lastSeq.delete(key);
    for (const key of lastRead.keys()) {
      const [team, user] = key.split('\u0000');
      if (removed.has(team!) || user === id) lastRead.delete(key);
    }
  });
  const teamMessages = (teamId: string) => [...messages.values()].filter((m) => m.team_id === teamId).sort((a, b) => a.seq - b.seq);
  const liveTeam = (teamId: string) => { const team = teams.get(teamId); return team && team.deleted_at === null ? team : null; };
  const member = (teamId: string, userId: string | null) => userId === null ? null : members.get(teamId)?.get(userId) ?? null;
  const adminCount = (teamId: string) => [...(members.get(teamId)?.values() ?? [])].filter((m) => m.role === 'admin').length;
  const addMember = (record: TeamMemberRecord) => {
    const rows = members.get(record.team_id) ?? new Map<string, TeamMemberRecord>();
    if (rows.has(record.user_id)) throw new Error('Duplicate team member');
    rows.set(record.user_id, { ...record });
    members.set(record.team_id, rows);
  };
  const usable = (tokenHash: string, now: string) => {
    const invitation = [...invitations.values()].find((item) => item.token_hash === tokenHash);
    return invitation && invitation.used_at === null && invitation.revoked_at === null && invitation.expires_at > now
      && liveTeam(invitation.team_id) ? invitation : null;
  };
  const teamVisible = (teamId: string, id: string) => memoryTeamVisible(state, teamId, id);
  const findMembership = (teamId: string, userId: string) => {
    const team = liveTeam(teamId), row = member(teamId, userId);
    return team && row ? { ...row, team_name: team.name, team_created_at: team.created_at,
      team_last_message_seq: lastSeq.get(teamId) ?? 0, last_read_seq: lastRead.get(readKey(teamId, userId)) ?? 0 } : null;
  };
  const withNames = (goal: Goal): TeamGoal => ({ ...goal,
    updated_by_name: member(goal.team_id!, goal.updated_by_user_id)?.display_name ?? null,
    assignee_name: member(goal.team_id!, goal.assignee_user_id)?.display_name ?? null,
  });
  const nextOrder = (teamId: string, parentId: string | null, exceptId?: string) => Math.max(-1, ...[...goals.values()]
    .filter((item) => item.team_id === teamId && item.parent_id === parentId && item.deleted_at === null && item.id !== exceptId)
    .map((item) => item.sort_order)) + 1;
  const memberChange = (teamId: string, userId: string, keep: boolean, change: () => void): MemberChange => {
    const target = member(teamId, userId);
    if (!target) return 'missing';
    if (!keep && target.role === 'admin' && adminCount(teamId) <= 1) return 'last_admin';
    change();
    return 'ok';
  };
  const reachable = (teamId: string) => filterReachableGoals([...goals.values()].filter((goal) => goal.team_id === teamId && goal.deleted_at === null));
  return {
    teams: {
      async listForUser(userId) {
        return [...members.entries()].flatMap(([teamId, rows]) => {
          const team = liveTeam(teamId), row = rows.get(userId);
          return team && row ? [{ id: team.id, name: team.name, role: row.role, display_name: row.display_name, created_at: team.created_at,
            last_message_seq: lastSeq.get(teamId) ?? 0, last_read_seq: lastRead.get(readKey(teamId, userId)) ?? 0 }] : [];
        }).sort((a, b) => a.created_at.localeCompare(b.created_at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      },
      async findMembership(teamId, userId) { return findMembership(teamId, userId); },
      async findMembershipForGoal(userId, goalId) {
        const goal = goals.get(goalId);
        if (!goal || goal.team_id === null || goal.deleted_at !== null || !memoryMembership(state, goal.team_id, userId)) return null;
        return findMembership(goal.team_id, userId);
      },
      async create(team, admin, limit = 0) {
        if (teams.has(team.id) || !users.has(team.created_by) || !users.has(admin.user_id)) throw new Error('Invalid team');
        if (limit > 0 && [...teams.values()].filter((item) => item.created_by === team.created_by && item.deleted_at === null).length >= limit) return false;
        teams.set(team.id, { ...team });
        addMember(admin);
        return true;
      },
      async countCreatedLive(userId) { return [...teams.values()].filter((team) => team.created_by === userId && team.deleted_at === null).length; },
      async rename(teamId, name) { const team = liveTeam(teamId); if (!team) return false; team.name = name; return true; },
      async softDelete(teamId, now) { const team = liveTeam(teamId); if (!team) return false; team.deleted_at = now; return true; },
      async listMembers(teamId, withEmail) {
        return [...(members.get(teamId)?.values() ?? [])]
          .sort((a, b) => a.joined_at.localeCompare(b.joined_at) || (a.user_id < b.user_id ? -1 : a.user_id > b.user_id ? 1 : 0))
          .map(({ user_id, display_name, role, joined_at }) => ({ user_id, display_name, role, joined_at,
            ...(withEmail ? { email: users.get(user_id)!.email } : {}) }));
      },
      async setRole(teamId, userId, role) {
        return memberChange(teamId, userId, role === 'admin', () => { member(teamId, userId)!.role = role; });
      },
      async removeMember(teamId, userId) {
        return memberChange(teamId, userId, false, () => { members.get(teamId)!.delete(userId); lastRead.delete(readKey(teamId, userId)); });
      },
      async setDisplayName(teamId, userId, displayName) {
        const row = member(teamId, userId);
        if (!row) return false;
        row.display_name = displayName;
        return true;
      },
      async listInvitations(teamId) {
        return [...invitations.values()].filter((item) => item.team_id === teamId)
          .sort((a, b) => b.created_at.localeCompare(a.created_at) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
          .map(({ id, role, created_at, expires_at, used_at, used_by, revoked_at }) => ({
            id, role, created_at, expires_at, used_at, used_by_name: member(teamId, used_by)?.display_name ?? null, revoked_at,
          }));
      },
      async createInvitation(invitation) {
        if (!teams.has(invitation.team_id) || invitations.has(invitation.id)
          || [...invitations.values()].some((item) => item.token_hash === invitation.token_hash)) throw new Error('Invalid invitation');
        invitations.set(invitation.id, { ...invitation });
      },
      async revokeInvitation(teamId, id, now) {
        const invitation = invitations.get(id);
        if (!invitation || invitation.team_id !== teamId || invitation.revoked_at !== null || invitation.used_at !== null) return false;
        invitation.revoked_at = now;
        return true;
      },
      async findUsableInvitation(tokenHash, now) {
        const invitation = usable(tokenHash, now);
        return invitation ? { id: invitation.id, team_id: invitation.team_id, team_name: teams.get(invitation.team_id)!.name,
          role: invitation.role, expires_at: invitation.expires_at } : null;
      },
      async acceptInvitation(tokenHash, userId, displayName, now) {
        const invitation = usable(tokenHash, now);
        if (!invitation || member(invitation.team_id, userId)) return false;
        addMember({ team_id: invitation.team_id, user_id: userId, role: invitation.role, display_name: displayName, joined_at: now, invitation_id: invitation.id });
        Object.assign(invitation, { used_at: now, used_by: userId });
        return true;
      },
      async registerWithInvitation(user, tokenHash, displayName, now, limits) {
        if ([...users.values()].some((existing) => existing.email === user.email)) return 'duplicate';
        const invitation = usable(tokenHash, now);
        // 上限に達していても 'invalid'（D1 版と同じく、上限が理由かは呼び出し側が数えて決める）。
        if (!invitation || (limits && !withinSignupLimits(users.values(), limits))) return 'invalid';
        if (users.has(user.id)) throw new Error('Duplicate user ID');
        users.set(user.id, { ...user });
        addMember({ team_id: invitation.team_id, user_id: user.id, role: invitation.role, display_name: displayName, joined_at: now, invitation_id: invitation.id });
        Object.assign(invitation, { used_at: now, used_by: user.id });
        return 'created';
      },
    },
    teamGoals: {
      async listGoals(teamId) { return reachable(teamId).map(summarizeGoal); },
      async findGoal(teamId, id) { return teamVisible(teamId, id) ? withNames({ ...goals.get(id)! }) : null; },
      async listAncestors(teamId, id) {
        if (!teamVisible(teamId, id)) return [];
        const ancestors: Goal[] = [];
        let parentId = goals.get(id)!.parent_id;
        while (parentId !== null) {
          const parent = goals.get(parentId)!;
          ancestors.push(parent);
          parentId = parent.parent_id;
        }
        return ancestors.map(summarizeGoal);
      },
      async listChildren(teamId, parentId) {
        return [...goals.values()].filter((goal) => goal.team_id === teamId && goal.parent_id === parentId && goal.deleted_at === null)
          .sort(compareGoalOrder).map(summarizeGoal);
      },
      async listSubtree(teamId, id, includeCompleted, maxDepth) {
        const result: Goal[] = [];
        const visit = (goalId: string, depth: number) => {
          const goal = goals.get(goalId);
          if (!goal || goal.team_id !== teamId || goal.deleted_at !== null || (!includeCompleted && goal.completed_at !== null)) return;
          result.push(goal);
          if (depth < maxDepth) for (const child of goals.values()) if (child.parent_id === goalId) visit(child.id, depth + 1);
        };
        visit(id, 1);
        return result.sort(compareGoalOrder).map(summarizeGoal);
      },
      async search(teamId, query, includeCompleted, limit) {
        const all = reachable(teamId);
        const matches = all.filter((goal) => (includeCompleted || !goal.completed_at)
          && [goal.title, goal.ideal, goal.body].some((text) => text.includes(query))).slice(0, limit);
        return { matches: matches.map(summarizeGoal), all: all.map(summarizeGoal) };
      },
      async create(goal, limit = 0) {
        // 個人と同じく、数えてから作るまでに await をはさまない。
        if (limit > 0 && memoryCountOwnedLive(state, goal.user_id) >= limit) return false;
        goals.set(goal.id, { ...goal, sort_order: nextOrder(goal.team_id!, goal.parent_id) });
        if (goal.parent_id !== null && state.todos.get(goal.user_id)?.has(goal.parent_id)) memoryAddToday(state, goal.user_id, goal.id, goal.created_at);
        return true;
      },
      async update(teamId, id, patch, now, userId, source) {
        if (!teamVisible(teamId, id)) return;
        const goal = goals.get(id)!;
        if (patch.body !== undefined && (patch.body !== goal.body || source !== undefined)) {
          const history = versions.get(id) ?? [];
          history.unshift({ goal_id: id, body: goal.body, created_at: now, source: source ?? null });
          versions.set(id, history.slice(0, 20));
        }
        const fields = Object.fromEntries(Object.entries(patch).filter(([key, value]) => writableColumns.has(key) && value !== undefined));
        goals.set(id, { ...goal, ...fields, ...(source === undefined ? {} : { last_ai_at: now, last_ai_name: source }), updated_by_user_id: userId, updated_at: now });
      },
      async move(teamId, id, parentId, orders, now, userId) {
        if (!teamVisible(teamId, id)) return;
        Object.assign(goals.get(id)!, { parent_id: parentId, updated_by_user_id: userId, updated_at: now });
        for (const order of orders) {
          const goal = goals.get(order.id);
          if (goal?.team_id === teamId && goal.deleted_at === null) Object.assign(goal, { sort_order: order.sort_order, updated_at: now });
        }
      },
      async softDelete(teamId, id, now, userId) {
        const goal = goals.get(id);
        if (goal?.team_id === teamId && goal.deleted_at === null) Object.assign(goal, { deleted_at: now, updated_by_user_id: userId, updated_at: now });
      },
      async listComments(teamId, goalId) {
        return [...comments.values()].filter((comment) => comment.goal_id === goalId && !comment.deleted_at)
          .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
          .map(({ id, goal_id, user_id, text, created_at, ai_name }): TeamComment => ({
            id, goal_id, user_id, display_name: member(teamId, user_id)?.display_name ?? null, text, created_at, ai_name,
          }));
      },
      async findComment(id) {
        const comment = comments.get(id);
        return comment && !comment.deleted_at ? { id: comment.id, goal_id: comment.goal_id, user_id: comment.user_id } : null;
      },
      async createComment(comment) {
        const user = users.get(comment.user_id), goal = goals.get(comment.goal_id);
        if (!user || !goal) throw new Error('Invalid comment');
        comments.set(comment.id, { ...comment, email: user.email, deleted_at: null });
        // AI のコメントは AI の印だけを付ける（最後に直した人・更新時刻は変えない）。
        if (comment.ai_name !== null && goal.team_id !== null) Object.assign(goal, { last_ai_at: comment.created_at, last_ai_name: comment.ai_name });
      },
      async softDeleteComment(userId, id, now) {
        const comment = comments.get(id);
        if (comment?.user_id === userId && !comment.deleted_at) comment.deleted_at = now;
      },
      async moveFromPersonal(userId, goalId, teamId, parentId, sourceOrders, now) {
        const root = goals.get(goalId), mover = member(teamId, userId);
        const parent = parentId === null ? null : goals.get(parentId);
        if (!root || root.user_id !== userId || root.deleted_at !== null || !isPersonal(root) || !liveTeam(teamId)
          || !mover || mover.role === 'viewer' || (parentId !== null && (parent?.team_id !== teamId || parent.deleted_at !== null))) return false;
        const subtree = [root];
        for (let i = 0; i < subtree.length; i++) {
          for (const child of goals.values()) if (child.parent_id === subtree[i]!.id && child.user_id === userId
            && child.deleted_at === null && isPersonal(child) && !subtree.includes(child)) subtree.push(child);
        }
        for (const goal of subtree) Object.assign(goal, { team_id: teamId, updated_by_user_id: userId, updated_at: now });
        Object.assign(root, { parent_id: parentId, sort_order: nextOrder(teamId, parentId, root.id) });
        for (const order of sourceOrders) {
          const goal = goals.get(order.id);
          if (goal?.user_id === userId && goal.deleted_at === null && isPersonal(goal)) Object.assign(goal, { sort_order: order.sort_order, updated_at: now });
        }
        return true;
      },
    },
    teamMinutes: createMemoryTeamMinutesStore((teamId) => liveTeam(teamId) !== null, account),
    teamMessages: {
      async latest(teamId, limit) { return teamMessages(teamId).slice(-limit).map((m) => ({ ...m })); },
      async after(teamId, seq, limit) { return teamMessages(teamId).filter((m) => m.seq > seq).slice(0, limit).map((m) => ({ ...m })); },
      async before(teamId, seq, limit) { return teamMessages(teamId).filter((m) => m.seq < seq).slice(-limit).map((m) => ({ ...m })); },
      async find(teamId, id) { const m = messages.get(id); return m && m.team_id === teamId ? { ...m } : null; },
      async create(message) {
        if (!liveTeam(message.team_id) || !users.has(message.user_id) || messages.has(message.id)) return null;
        const seq = (lastSeq.get(message.team_id) ?? 0) + 1;
        lastSeq.set(message.team_id, seq);
        messages.set(message.id, { ...message, seq, deleted_at: null });
        if (member(message.team_id, message.user_id)) lastRead.set(readKey(message.team_id, message.user_id), seq);
        return seq;
      },
      async softDelete(teamId, id, now) {
        const m = messages.get(id);
        if (!m || m.team_id !== teamId || m.deleted_at !== null) return false;
        m.deleted_at = now;
        return true;
      },
      async markRead(teamId, userId, seq) {
        const key = readKey(teamId, userId);
        if (member(teamId, userId) && (lastRead.get(key) ?? 0) < seq) lastRead.set(key, seq);
      },
    },
  };
}
