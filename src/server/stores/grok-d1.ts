import type { D1Database } from '@cloudflare/workers-types';
import type { GrokQuestion } from '../../shared/grok';
import type { GrokQuestionStore } from './types';

type Row = Omit<GrokQuestion, 'x_handles' | 'citations'> & { x_handles: string | null; citations: string | null };
const read = (row: Row): GrokQuestion => ({ ...row,
  x_handles: row.x_handles === null ? null : JSON.parse(row.x_handles),
  citations: row.citations === null ? [] : JSON.parse(row.citations),
});

export function createD1GrokQuestionStore(db: D1Database): GrokQuestionStore {
  return {
    async reserve(question, dayStart, dailyLimit) {
      const q = question;
      const result = await db.prepare(`INSERT INTO grok_questions
        (id, user_id, question, x_handles, from_date, to_date, model, via, requested_by, status, answer,
          citations, error, posts_fetched, cost_usd_ticks, created_at, updated_at, finished_at)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE (SELECT count(*) FROM grok_questions WHERE user_id = ? AND created_at >= ?) < ?`)
        .bind(q.id, q.user_id, q.question, q.x_handles === null ? null : JSON.stringify(q.x_handles),
          q.from_date, q.to_date, q.model, q.via, q.requested_by, q.status, q.answer, JSON.stringify(q.citations), q.error,
          q.posts_fetched, q.cost_usd_ticks, q.created_at, q.updated_at, q.finished_at, q.user_id, dayStart, dailyLimit).run();
      return result.meta.changes > 0;
    },
    async finish(userId, id, data, now) {
      const result = await db.prepare(`UPDATE grok_questions SET status = ?, answer = ?, citations = ?, error = ?,
        posts_fetched = ?, cost_usd_ticks = ?, updated_at = ?, finished_at = ?
        WHERE user_id = ? AND id = ? AND status = 'running'`)
        .bind(data.status, data.answer, JSON.stringify(data.citations), data.error, data.posts_fetched,
          data.cost_usd_ticks, now, now, userId, id).run();
      return result.meta.changes > 0;
    },
    async find(userId, id) {
      const row = await db.prepare('SELECT * FROM grok_questions WHERE user_id = ? AND id = ?').bind(userId, id).first<Row>();
      return row ? read(row) : null;
    },
    async listRecent(userId, limit) {
      const rows = await db.prepare('SELECT * FROM grok_questions WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?')
        .bind(userId, limit).all<Row>();
      return rows.results.map(read);
    },
  };
}
