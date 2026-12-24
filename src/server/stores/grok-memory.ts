import { MemoryAccount, removeOwned } from './account-memory';
import type { GrokQuestion } from '../../shared/grok';
import type { GrokQuestionStore } from './types';

export function createMemoryGrokQuestionStore(account = new MemoryAccount()): GrokQuestionStore {
  const rows = new Map<string, GrokQuestion>();
  account.cleanup.push(({ id }) => removeOwned(rows, id));
  return {
    async reserve(question, dayStart, dailyLimit) {
      // 確認と追加の間に await を挟まない。
      const count = [...rows.values()].filter((q) => q.user_id === question.user_id && q.created_at >= dayStart).length;
      if (count >= dailyLimit) return false;
      if (rows.has(question.id)) throw new Error('Duplicate Grok question');
      rows.set(question.id, structuredClone(question));
      return true;
    },
    async finish(userId, id, data, now) {
      const row = rows.get(id);
      if (!row || row.user_id !== userId || row.status !== 'running') return false;
      rows.set(id, { ...row, ...structuredClone(data), updated_at: now, finished_at: now });
      return true;
    },
    async find(userId, id) {
      const row = rows.get(id);
      return row?.user_id === userId ? structuredClone(row) : null;
    },
    async listRecent(userId, limit) {
      return [...rows.values()].filter((q) => q.user_id === userId)
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
        .slice(0, limit).map((q) => structuredClone(q));
    },
  };
}
