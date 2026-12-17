import type { ApiKeyRecord, SessionRecord, Stores, UserRecord } from './types';
import { createMemoryGrokQuestionStore } from './grok-memory';
import { createMemoryGoalState, createMemoryGoalStores } from './goals-memory';
import { createMemoryClaudeStores } from './claude-memory';
import { createMemoryLineNotificationStore } from './line-notifications';
import { createMemoryTeamStores } from './teams-memory';
import { withinSignupLimits } from './signup-limits';

/** テストごとに独立した保管庫を作る。実際の DB や外部サービスは不要。 */
export function createMemoryStores(): Stores {
  const users = new Map<string, UserRecord>();
  const sessions = new Map<string, SessionRecord>();
  const keys = new Map<string, ApiKeyRecord>();
  const goalState = createMemoryGoalState();
  const goalStores = createMemoryGoalStores(goalState);
  const copy = <T>(value: T | undefined): T | null => value ? { ...value } : null;

  return {
    grokQuestions: createMemoryGrokQuestionStore(),
    lineNotifications: createMemoryLineNotificationStore(),
    ...goalStores,
    ...createMemoryClaudeStores(goalStores, goalState),
    ...createMemoryTeamStores(goalState, users),
    apiKeys: {
      async listActive(userId) {
        return [...keys.values()].filter((key) => key.user_id === userId && key.revoked_at === null)
          .sort((a, b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id))
          .map(({ id, name, created_at, last_used_at }) => ({ id, name, created_at, last_used_at }));
      },
      async findActiveByHash(hash) { return copy([...keys.values()].find((key) => key.key_hash === hash && key.revoked_at === null)); },
      async create(key) {
        if (!users.has(key.user_id)) throw new Error('Unknown user ID');
        if (keys.has(key.id) || [...keys.values()].some((item) => item.key_hash === key.key_hash)) throw new Error('Duplicate key');
        keys.set(key.id, { ...key });
      },
      async touch(id, now) { const key = keys.get(id); if (key && key.revoked_at === null) key.last_used_at = now; },
      async revoke(userId, id, now) {
        const key = keys.get(id);
        if (!key || key.user_id !== userId || key.revoked_at !== null) return false;
        key.revoked_at = now;
        return true;
      },
    },
    users: {
      async findByEmail(email) {
        return copy([...users.values()].find((user) => user.email === email));
      },
      async findById(id) { return copy(users.get(id)); },
      async create(user, limits) {
        // 確かめと追加の間に await をはさまない（同時の申し込みでも上限を超えない。D1 版の 1 文と同じ）。
        if ([...users.values()].some((existing) => existing.email === user.email)) return false;
        if (limits && !withinSignupLimits(users.values(), limits)) return false;
        if (users.has(user.id)) throw new Error('Duplicate user ID');
        users.set(user.id, { ...user });
        return true;
      },
      // 足せるかの確かめから goals.create まで await をはさまない（同時に呼んでも 1 件。D1 版の 1 回の batch と同じ）。
      async offerConnectGoal(goal, goalLimit, mode) {
        const user = users.get(goal.user_id);
        if (!user) return 'exists';
        const current = user.connect_goal_id ? goalState.goals.get(user.connect_goal_id) : undefined;
        if (mode === 'offer' ? user.connect_goal_offered_at : current && current.deleted_at === null) return 'exists';
        const create = goalStores.goals.create(goal, goalLimit);
        if (mode === 'offer') user.connect_goal_offered_at = goal.created_at;
        return create.then((created) => {
          if (created) { user.connect_goal_id = goal.id; user.connect_goal_offered_at ??= goal.created_at; }
          return created ? 'created' : 'limited';
        });
      },
      async countAll() { return users.size; },
      async countCreatedSince(iso) { return [...users.values()].filter((user) => user.created_at >= iso).length; },
      async countCreatedSinceByIp(ipHash, iso) {
        return [...users.values()].filter((user) => user.signup_ip_hash === ipHash && user.created_at >= iso).length;
      },
    },
    sessions: {
      async findById(id) { return copy(sessions.get(id)); },
      async create(session) {
        if (!users.has(session.user_id)) throw new Error('Unknown user ID');
        if (sessions.has(session.id)) throw new Error('Duplicate session ID');
        sessions.set(session.id, { ...session });
      },
      async delete(id) { sessions.delete(id); },
    },
  };
}
