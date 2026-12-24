import { removeOwned, type MemoryAccount } from './account-memory';
import { memoryPersonalVisible, type MemoryGoalState } from './goals-memory';
import type { AdminLogEntry, MachineRecord, Stores, UserRecord } from './types';

export function createMemoryAdminStores(users: Map<string, UserRecord>, state: MemoryGoalState,
  machines: Map<string, MachineRecord>, account: MemoryAccount): Pick<Stores, 'terms' | 'adminViews'> {
  const consents = new Map<string, { user_id: string; consented_at: string; via: 'signup' | 'notice' }>();
  const logs: (AdminLogEntry & { id: number })[] = [];
  const consentedAt = (id: string, version: string) => consents.get(id + ':' + version)?.consented_at ?? null;
  const personal = (id: string) => [...state.goals.values()].filter((g) => memoryPersonalVisible(state, id, g.id));
  // 退会したら同意の記録も消す。見た記録は D1 と同じく残す。
  account.cleanup.push(({ id }) => removeOwned(consents, id));
  return {
    terms: {
      async consentedAt(id, version) { return consentedAt(id, version); },
      async consent(id, version, now, via) {
        if (!users.has(id) || version.length !== 10 || (via !== 'signup' && via !== 'notice')) throw new Error('Invalid consent');
        const first = consentedAt(id, version);
        if (first !== null) return first;
        consents.set(id + ':' + version, { user_id: id, consented_at: now, via });
        return now;
      },
    },
    adminViews: {
      async listUsers({ excludeId, version, activity, limit, offset }) {
        return [...users.values()].filter((user) => user.id !== excludeId).map(({ id, email, created_at }) => {
          const consented_at = consentedAt(id, version);
          const last_goal_at = activity && consented_at !== null
            ? personal(id).reduce<string | null>((last, g) => !last || g.updated_at > last ? g.updated_at : last, null) : null;
          return { id, email, created_at, consented_at, last_goal_at };
        }).sort((a, b) => (b.last_goal_at ?? '').localeCompare(a.last_goal_at ?? '')
          || b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id)).slice(offset, offset + limit);
      },
      async findUser(id, version) {
        const user = users.get(id);
        return user ? { id, email: user.email, consented_at: consentedAt(id, version) } : null;
      },
      async listGoals(userId, limit, offset) {
        return personal(userId).sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id))
          .slice(offset, offset + limit).map(({ id, title, ideal, body, status, completed_at, created_at, updated_at }) =>
            ({ id, title, ideal, body, status, completed_at, created_at, updated_at }));
      },
      async listRequests(userId, limit, offset) {
        return [...account.requests.values()].filter((r) => r.user_id === userId && machines.get(r.machine_id)?.user_id === userId
          && memoryPersonalVisible(state, userId, r.goal_id))
          .sort((a, b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id))
          .slice(offset, offset + limit).map(({ id, goal_id, text, pending_text, result, error, status, created_at, started_at, finished_at }) =>
            ({ id, goal_title: state.goals.get(goal_id)!.title, text, pending_text, result, error, status, created_at, started_at, finished_at }));
      },
      async log(entry) { logs.push({ ...entry, id: logs.length + 1 }); },
      async listLogs(limit) {
        return logs.slice().reverse().slice(0, limit).map(({ id, target_user_id, what, item_ids, viewed_at }) =>
          ({ id, target_user_id, what, item_ids, viewed_at, target_email: target_user_id ? users.get(target_user_id)?.email ?? null : null }));
      },
    },
  };
}
