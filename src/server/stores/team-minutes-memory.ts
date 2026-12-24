import { MemoryAccount } from './account-memory';
import type { Stores, TeamMinutesRecord } from './types';

/** D1 版と同じ決まりをテスト用に再現する。 */
export function createMemoryTeamMinutesStore(liveTeam: (teamId: string) => boolean, account = new MemoryAccount()): Stores['teamMinutes'] {
  const rows = new Map<string, TeamMinutesRecord>();
  const usage = new Map<string, number>();
  account.cleanup.push(({ id, teams, goals }) => {
    for (const [key, row] of rows) {
      if (teams.has(row.team_id)) rows.delete(key);
      if (row.created_by === id) row.created_by = null;
      if (row.updated_by === id) row.updated_by = null;
      if (row.goal_id && goals.has(row.goal_id)) row.goal_id = null;
    }
    for (const key of usage.keys()) if (teams.has(key.split('\u0000')[0]!)) usage.delete(key);
  });
  const live = (teamId: string, id: string) => { const r = rows.get(id); return r && r.team_id === teamId && r.deleted_at === null ? r : null; };
  const newestFirst = (a: TeamMinutesRecord, b: TeamMinutesRecord) => b.held_on.localeCompare(a.held_on) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
  return {
    async list(teamId, before, limit) {
      return [...rows.values()].filter((r) => r.team_id === teamId && r.deleted_at === null
        && (!before || r.held_on < before.held_on || (r.held_on === before.held_on && r.id < before.id)))
        .sort(newestFirst).slice(0, limit).map(({ attendees: _a, body: _b, deleted_at: _d, ...row }) => ({ ...row }));
    },
    async find(teamId, id) { const r = live(teamId, id); return r ? { ...r } : null; },
    async create(record) {
      if (rows.has(record.id) || !liveTeam(record.team_id)) throw new Error('Invalid minutes');
      rows.set(record.id, { ...record });
    },
    async update(teamId, id, fields, version, now, userId, aiName) {
      const r = live(teamId, id);
      if (!r) return 'missing';
      if (version !== null && r.version !== version) return 'conflict';
      for (const key of ['title', 'held_on', 'attendees', 'body', 'goal_id'] as const) if (key in fields) (r as any)[key] = fields[key] ?? null;
      Object.assign(r, { updated_at: now, updated_by: userId, version: r.version + 1 }, aiName ? { last_ai_at: now, last_ai_name: aiName } : {});
      return 'ok';
    },
    async softDelete(teamId, id, now) { const r = live(teamId, id); if (!r) return false; r.deleted_at = now; return true; },
    async addTranscriptionSeconds(teamId, day, seconds, limit) {
      const key = `${teamId}\u0000${day}`, total = (usage.get(key) ?? 0) + seconds;
      if (total > limit) return false;
      usage.set(key, total);
      return true;
    },
    async transcriptionSeconds(teamId, day) { return usage.get(`${teamId}\u0000${day}`) ?? 0; },
  };
}
