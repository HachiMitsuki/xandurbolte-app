import { MemoryAccount, removeOwned } from './account-memory';
import type { ApiKeyRecord, MachineRecord, OAuthClientRecord, OAuthCodeRecord, OAuthTokenRecord, RecoveryCodeRecord, SessionRecord, Stores, UserRecord } from './types';
import { createMemoryAdminStores } from './admin-memory';
import { createMemoryGrokQuestionStore } from './grok-memory';
import { createMemoryGoalState, createMemoryGoalStores } from './goals-memory';
import { createMemoryClaudeStores } from './claude-memory';
import { createMemoryLineNotificationStore } from './line-notifications';
import { createMemoryTeamStores } from './teams-memory';
import { withinSignupLimits } from './signup-limits';
import { createMemoryPasskeyStore } from './passkeys-memory';
import { createMemoryPasswordAttemptStore } from './password-attempts';

/** テストごとに独立した保管庫を作る。実際の DB や外部サービスは不要。 */
export function createMemoryStores(): Stores {
  const users = new Map<string, UserRecord>();
  const codes = new Map<string, RecoveryCodeRecord>();
  const usableCode = (hash: string, now: string) => [...codes.values()].find((row) =>
    row.code_hash === hash && (row.expires_at === null || row.expires_at > now));
  const sessions = new Map<string, SessionRecord>();
  const keys = new Map<string, ApiKeyRecord>();
  const keyLimitHit = (userId: string, limit: number) => limit > 0 &&
    [...keys.values()].filter((k) => k.user_id === userId && k.revoked_at === null).length >= limit;
  const machines = new Map<string, MachineRecord>();
  const oauthClients = new Map<string, OAuthClientRecord>();
  const oauthCodes = new Map<string, OAuthCodeRecord>();
  const oauthTokens = new Map<string, OAuthTokenRecord>();
  const usedRefresh = new Map<string, { token_id: string; expires_at: string }>();
  function revokeGrant(token: OAuthTokenRecord, now: string) {
    token.revoked_at ??= now;
    const key = keys.get(token.api_key_id);
    if (key) key.revoked_at ??= now;
  }
  const account = new MemoryAccount();
  const goalState = createMemoryGoalState();
  const goalStores = createMemoryGoalStores(goalState);
  const copy = <T>(value: T | undefined): T | null => value ? { ...value } : null;

  return {
    grokQuestions: createMemoryGrokQuestionStore(account),
    passkeys: createMemoryPasskeyStore(users, account),
    passwordAttempts: createMemoryPasswordAttemptStore(),
    lineNotifications: createMemoryLineNotificationStore(),
    ...goalStores,
    ...createMemoryClaudeStores(goalStores, goalState, users, keys, machines, account),
    ...createMemoryAdminStores(users, goalState, machines, account),
    ...createMemoryTeamStores(goalState, users, account),
    oauth: {
      async createClient(client, limit) {
        if (limit.hourly > 0) {
          let count = 0;
          for (const previous of oauthClients.values()) {
            if (previous.registration_ip_hash !== null && limit.countHashes.includes(previous.registration_ip_hash)
              && previous.created_at >= limit.hourlySince) {
              if (++count >= limit.hourly) return false;
            }
          }
        }
        if (oauthClients.has(client.id)) throw new Error('Duplicate client');
        oauthClients.set(client.id, { ...client, redirect_uris: [...client.redirect_uris] });
        return true;
      },
      async deleteUnusedClients(before, now) {
        const used = new Set([...oauthTokens.values()].map((token) => token.client_id));
        for (const code of oauthCodes.values()) {
          if (code.used_at === null && code.expires_at > now) used.add(code.client_id);
        }
        const size = oauthClients.size;
        for (const [id, client] of oauthClients) {
          if (client.created_at < before && !used.has(id)) oauthClients.delete(id);
        }
        return size - oauthClients.size;
      },
      async findClient(id) { const c = oauthClients.get(id); return c ? { ...c, redirect_uris: [...c.redirect_uris] } : null; },
      async createCode(code) {
        if (!users.has(code.user_id)) throw new Error('Unknown user ID');
        if (oauthCodes.has(code.code_hash)) throw new Error('Duplicate code');
        oauthCodes.set(code.code_hash, { ...code });
      },
      async findCode(hash) { return copy(oauthCodes.get(hash)); },
      async consumeCode(hash, now, tokenId) {
        const code = oauthCodes.get(hash);
        if (!code || code.used_at !== null || !(code.expires_at > now)) return false;
        code.used_at = now;
        code.grant_token_id = tokenId;
        return true;
      },
      async revokeReusedCode(codeHash, now) {
        const code = oauthCodes.get(codeHash);
        if (!code) return;
        code.reused_at ??= now;
        const token = code.grant_token_id && oauthTokens.get(code.grant_token_id);
        if (token) revokeGrant(token, now);
      },
      async createGrant(key, token, codeHash, limit = 0) {
        if (keyLimitHit(key.user_id, limit)) return false;
        const code = oauthCodes.get(codeHash);
        if (code && code.reused_at !== null) return false;
        if (!users.has(key.user_id)) throw new Error('Unknown user ID');
        if (keys.has(key.id) || [...keys.values()].some((item) => item.key_hash === key.key_hash)) throw new Error('Duplicate key');
        if (oauthTokens.has(token.id) || [...oauthTokens.values()].some((t) => t.access_hash === token.access_hash || t.refresh_hash === token.refresh_hash)) throw new Error('Duplicate token');
        keys.set(key.id, { ...key });
        oauthTokens.set(token.id, { ...token });
        return true;
      },
      async findByAccessHash(hash, now) {
        const token = [...oauthTokens.values()].find((t) => t.access_hash === hash);
        if (!token || token.revoked_at !== null || !(token.access_expires_at > now)) return null;
        const key = keys.get(token.api_key_id);
        return key && key.revoked_at === null ? { ...key } : null;
      },
      async findByRefreshHash(hash, now) {
        const token = [...oauthTokens.values()].find((t) => t.refresh_hash === hash);
        if (!token || token.revoked_at !== null || !(token.refresh_expires_at > now)) return null;
        const key = keys.get(token.api_key_id);
        return key && key.revoked_at === null ? { ...token } : null;
      },
      async rotate(id, oldRefreshHash, next, now) {
        const token = oauthTokens.get(id);
        const matches = token !== undefined && token.revoked_at === null && token.refresh_hash === oldRefreshHash;
        if (matches) {
          usedRefresh.set(oldRefreshHash, { token_id: id, expires_at: token.refresh_expires_at });
          Object.assign(token, next);
        }
        for (const [hash, used] of usedRefresh) {
          if (used.expires_at <= now) usedRefresh.delete(hash);
        }
        return matches;
      },
      async revokeReusedRefresh(hash, now, clientId) {
        const used = usedRefresh.get(hash);
        if (!used || used.expires_at <= now) return false;
        const token = oauthTokens.get(used.token_id);
        if (!token || (clientId !== undefined && token.client_id !== clientId)) return false;
        revokeGrant(token, now);
        return true;
      },
    },
    apiKeys: {
      async listActive(userId) {
        return [...keys.values()].filter((key) => key.user_id === userId && key.revoked_at === null)
          .sort((a, b) => b.created_at.localeCompare(a.created_at) || a.id.localeCompare(b.id))
          .map(({ id, name, created_at, last_used_at, can_request, expires_at, machine_id = null }) => ({ id, name, created_at, last_used_at, can_request, expires_at, machine_id }));
      },
      async findActiveByHash(hash) { return copy([...keys.values()].find((key) => key.key_hash === hash && key.revoked_at === null)); },
      async create(key, limit = 0) {
        if (keyLimitHit(key.user_id, limit)) return false;
        const machine = key.machine_id ? machines.get(key.machine_id) : undefined;
        if (key.machine_id && (!machine || machine.user_id !== key.user_id || machine.revoked_at !== null)) return false;
        if (!users.has(key.user_id)) throw new Error('Unknown user ID');
        if (keys.has(key.id) || [...keys.values()].some((item) => item.key_hash === key.key_hash)) throw new Error('Duplicate key');
        keys.set(key.id, { ...key });
        return true;
      },
      async touch(id, now) { const key = keys.get(id); if (key && key.revoked_at === null) key.last_used_at = now; },
      async revoke(userId, id, now) {
        const key = keys.get(id);
        if (!key || key.user_id !== userId || key.revoked_at !== null) return false;
        key.revoked_at = now;
        for (const machine of machines.values()) {
          if (machine.user_id === userId && machine.created_by_key_id === id && machine.revoked_at === null) machine.revoked_at = now;
        }
        return true;
      },
    },
    users: {
      async deletionInfo(id) { return account.info(id, goalState, machines, keys); },
      async deleteAccount(id, hash, now) {
        if (users.get(id)?.password_hash !== hash) return 'conflict';
        if (account.info(id, goalState, machines, keys).blocking_teams.length) return 'blocked';
        account.remove(id, now, goalState);
        for (const [key, row] of oauthTokens) if (keys.get(row.api_key_id)?.user_id === id) oauthTokens.delete(key);
        for (const [key, row] of usedRefresh) if (!oauthTokens.has(row.token_id)) usedRefresh.delete(key);
        removeOwned(sessions, id);
        removeOwned(codes, id);
        removeOwned(keys, id);
        removeOwned(machines, id);
        removeOwned(oauthCodes, id);
        users.delete(id);
        return 'deleted';
      },
      async findByEmail(email) {
        return copy([...users.values()].find((user) => user.email === email));
      },
      async findById(id) { return copy(users.get(id)); },
      async create(user, limits) {
        // 確かめと追加の間に await をはさまない（同時の申し込みでも上限を超えない。D1 版の 1 文と同じ）。
        if ([...users.values()].some((existing) => existing.email === user.email)) return false;
        if (limits && !withinSignupLimits(users.values(), limits)) return false;
        if (users.has(user.id)) throw new Error('Duplicate user ID');
        users.set(user.id, { ...user, signing_required: 0 });
        return true;
      },
      async recoveryCreatedAt(userId) { return codes.get('self:' + userId)?.created_at ?? null; },
      async saveRecoveryCode(readHash, code) {
        if (users.get(code.user_id)?.password_hash !== readHash) return false;
        const key = code.kind + ':' + code.user_id;
        for (const [id, row] of codes) if (id !== key && row.code_hash === code.code_hash) throw new Error('Duplicate recovery code');
        codes.set(key, { ...code });
        return true;
      },
      async findByRecoveryCode(hash, now) {
        const code = usableCode(hash, now);
        return code ? copy(users.get(code.user_id)) : null;
      },
      async changePassword(readHash, next, session, code) {
        const user = users.get(session.user_id);
        if (!user || user.password_hash !== readHash) return false;
        if (code && usableCode(code.codeHash, code.now)?.user_id !== user.id) return false;
        if (sessions.has(session.id)) throw new Error('Duplicate session ID');
        Object.assign(user, { password_hash: next.hash, password_salt: next.salt, password_iterations: next.iterations });
        for (const [id, old] of sessions) if (old.user_id === user.id) sessions.delete(id);
        codes.delete('owner:' + user.id);
        codes.delete('self:' + user.id);
        sessions.set(session.id, { ...session });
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
      async saveTutorialStep(userId, step) {
        const user = users.get(userId);
        if (user?.tutorial_step) user.tutorial_step = step;
      },
      async countAll() { return users.size; },
      async countCreatedSince(iso) { return [...users.values()].filter((user) => user.created_at >= iso).length; },
      async countCreatedSinceByIp(ipHash, iso) {
        return [...users.values()].filter((user) => user.signup_ip_hash === ipHash && user.created_at >= iso).length;
      },
    },
    sessions: {
      async findById(id) { return copy(sessions.get(id)); },
      async create(session, readHash) {
        if (readHash !== undefined && users.get(session.user_id)?.password_hash !== readHash) return false;
        if (!users.has(session.user_id)) throw new Error('Unknown user ID');
        if (sessions.has(session.id)) throw new Error('Duplicate session ID');
        sessions.set(session.id, { ...session });
        return true;
      },
      async delete(id) { sessions.delete(id); },
    },
  };
}
