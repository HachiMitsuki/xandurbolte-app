import type { AccountDeletionInfo } from '../../shared/account';
import type { ClaudeRequest } from '../../shared/claude-requests';
import type { MemoryGoalState } from './goals-memory';
import type { ApiKeyRecord, MachineRecord, PasskeyRecord, TeamMessageRecord } from './types';

type Removal = { id: string; now: string; teams: Set<string>; goals: Set<string>; next: Map<string, string> };

export function removeOwned<T extends { user_id: string }>(rows: Map<string, T>, id: string) {
  for (const [key, row] of rows) if (row.user_id === id) rows.delete(key);
}

// 各保管庫の非公開の行は、登録された処理で同期的に片付ける。
export class MemoryAccount {
  readonly requests = new Map<string, ClaudeRequest>();
  readonly passkeys = new Map<string, PasskeyRecord>();
  readonly messages = new Map<string, TeamMessageRecord>();
  readonly cleanup: ((change: Removal) => void)[] = [];

  info(id: string, state: MemoryGoalState, machines: Map<string, MachineRecord>, keys: Map<string, ApiKeyRecord>): AccountDeletionInfo {
    const mine = <T extends { user_id: string }>(rows: Map<string, T>) => [...rows.values()].filter(row => row.user_id === id);
    const requests = mine(this.requests);
    const blocking_teams: AccountDeletionInfo['blocking_teams'] = [];
    const sole_teams: AccountDeletionInfo['counts']['sole_teams'] = [];
    for (const team of state.teams.values()) {
      if (team.deleted_at) continue;
      const rows = state.members.get(team.id);
      const others = [...(rows?.values() ?? [])].filter(m => m.user_id !== id);
      const item = { id: team.id, name: team.name };
      if (!others.length && (rows?.has(id) || team.created_by === id)) sole_teams.push(item);
      if (others.length && rows?.get(id)?.role === 'admin' && !others.some(m => m.role === 'admin')) {
        blocking_teams.push({ ...item, members: others.length });
      }
    }
    return {
      blocking_teams, running_requests: requests.filter(r => ['queued', 'signing', 'running', 'waiting'].includes(r.status)).length,
      counts: {
        sole_teams, goals: mine(state.goals).filter(g => !g.team_id && !g.deleted_at).length,
        comments: mine(state.comments).filter(c => !c.deleted_at).length,
        messages: mine(this.messages).filter(m => !m.deleted_at).length,
        requests: requests.length, passkeys: mine(this.passkeys).length,
        machines: mine(machines).filter(m => !m.revoked_at).length, keys: mine(keys).filter(k => !k.revoked_at).length,
      },
    };
  }

  remove(id: string, now: string, state: MemoryGoalState) {
    const teams = new Set<string>(), goals = new Set<string>(), next = new Map<string, string>();
    for (const [key, team] of state.teams) {
      const rows = state.members.get(key);
      const member = rows?.delete(id);
      const others = [...(rows?.values() ?? [])].sort((a, b) =>
        Number(b.role === 'admin') - Number(a.role === 'admin') || a.joined_at.localeCompare(b.joined_at)
        || (a.user_id < b.user_id ? -1 : 1));
      if (!others.length && (team.created_by === id || (!team.deleted_at && member))) {
        teams.add(key);
        state.teams.delete(key);
        state.members.delete(key);
      } else {
        next.set(key, others[0]?.user_id ?? team.created_by);
        if (team.created_by === id) team.created_by = next.get(key)!;
      }
    }
    state.todos.delete(id);
    for (const [key, goal] of state.goals) {
      if (goal.team_id ? teams.has(goal.team_id) : goal.user_id === id) {
        goals.add(key);
        state.goals.delete(key);
        state.versions.delete(key);
        for (const rows of state.todos.values()) rows.delete(key);
      } else {
        if (goal.user_id === id) goal.user_id = next.get(goal.team_id!)!;
        if (goal.assignee_user_id === id) goal.assignee_user_id = null;
        if (goal.updated_by_user_id === id) goal.updated_by_user_id = null;
      }
    }
    for (const goal of state.goals.values()) if (goal.parent_id && goals.has(goal.parent_id)) goal.parent_id = null;
    for (const [key, row] of state.comments) if (row.user_id === id || goals.has(row.goal_id)) state.comments.delete(key);
    for (const clear of this.cleanup) clear({ id, now, teams, goals, next });
  }
}
