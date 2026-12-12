import type { D1Database } from '@cloudflare/workers-types';
import type { Stores, TeamMinutesFields, TeamMinutesRecord, TeamMinutesRow } from './types';

const rowColumns = 'id, team_id, title, held_on, goal_id, created_by, updated_by, created_at, updated_at, version, last_ai_at, last_ai_name';
const recordColumns = `${rowColumns}, attendees, body, deleted_at`;
// 直してよい欄。SQL に欄名を埋め込むので、この一覧に無い名前は捨てる。
const writable = ['title', 'held_on', 'attendees', 'body', 'goal_id'] as const;

export function createD1TeamMinutesStore(db: D1Database): Stores['teamMinutes'] {
  return {
    // 新しい日から (team_id, held_on, id) の索引を逆にたどり、LIMIT で止める。
    async list(teamId, before, limit) {
      const statement = before
        ? db.prepare(`SELECT ${rowColumns} FROM team_minutes WHERE team_id = ? AND deleted_at IS NULL AND (held_on, id) < (?, ?)
            ORDER BY held_on DESC, id DESC LIMIT ?`).bind(teamId, before.held_on, before.id, limit)
        : db.prepare(`SELECT ${rowColumns} FROM team_minutes WHERE team_id = ? AND deleted_at IS NULL ORDER BY held_on DESC, id DESC LIMIT ?`)
          .bind(teamId, limit);
      return (await statement.all<TeamMinutesRow>()).results;
    },
    find: (teamId, id) => db.prepare(`SELECT ${recordColumns} FROM team_minutes WHERE id = ? AND team_id = ? AND deleted_at IS NULL`)
      .bind(id, teamId).first<TeamMinutesRecord>(),
    async create(r) {
      await db.prepare(`INSERT INTO team_minutes (${recordColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(r.id, r.team_id, r.title, r.held_on, r.goal_id, r.created_by, r.updated_by, r.created_at, r.updated_at, r.version,
          r.last_ai_at, r.last_ai_name, r.attendees, r.body, r.deleted_at).run();
    },
    async update(teamId, id, fields: TeamMinutesFields, version, now, userId, aiName) {
      const keys = writable.filter((key) => key in fields);
      const sets = [...keys.map((key) => `${key} = ?`), 'updated_at = ?', 'updated_by = ?', 'version = version + 1',
        ...(aiName ? ['last_ai_at = ?', 'last_ai_name = ?'] : [])];
      const values = [...keys.map((key) => fields[key] ?? null), now, userId, ...(aiName ? [now, aiName] : [])];
      const changed = (await db.prepare(`UPDATE team_minutes SET ${sets.join(', ')}
        WHERE id = ? AND team_id = ? AND deleted_at IS NULL AND (? IS NULL OR version = ?)`)
        .bind(...values, id, teamId, version, version).run()).meta.changes === 1;
      if (changed) return 'ok';
      return version !== null && await db.prepare('SELECT 1 FROM team_minutes WHERE id = ? AND team_id = ? AND deleted_at IS NULL')
        .bind(id, teamId).first() ? 'conflict' : 'missing';
    },
    async softDelete(teamId, id, now) {
      return (await db.prepare('UPDATE team_minutes SET deleted_at = ? WHERE id = ? AND team_id = ? AND deleted_at IS NULL')
        .bind(now, id, teamId).run()).meta.changes === 1;
    },
    async addTranscriptionSeconds(teamId, day, seconds, limit) {
      // 主キーの 1 行だけを読み書きする。上限を超えるときは足さない（0 件）。
      const result = await db.prepare(`INSERT INTO team_transcription_usage (team_id, day, seconds) SELECT ?, ?, ? WHERE ? <= ?
        ON CONFLICT (team_id, day) DO UPDATE SET seconds = seconds + excluded.seconds WHERE seconds + excluded.seconds <= ?`)
        .bind(teamId, day, seconds, seconds, limit, limit).run();
      return result.meta.changes === 1;
    },
    async transcriptionSeconds(teamId, day) {
      return (await db.prepare('SELECT seconds FROM team_transcription_usage WHERE team_id = ? AND day = ?').bind(teamId, day)
        .first<{ seconds: number }>())?.seconds ?? 0;
    },
  };
}
