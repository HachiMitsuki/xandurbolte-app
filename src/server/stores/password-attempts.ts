import type { D1Database } from '@cloudflare/workers-types';
import type { PasswordAttempt, PasswordAttemptStore } from './types';

const MINUTE = 60_000;
/** 記録を残す長さ。いちばん長い上限の時間と同じ。 */
export const ATTEMPT_KEEP_MS = 60 * MINUTE;
/**
 * 続けて失敗できる回数。どれか 1 つでも達したら、その時間が過ぎるまで確かめない。
 * - 同じ相手＋同じ回線: 15 分に 5 回（ふつうの打ち間違いと、1 か所からの総当たり）
 * - 同じ回線: 1 時間に 40 回（1 か所から、たくさんのメールを試す）
 * - 同じ相手: 1 時間に 50 回（たくさんの回線から、1 人を狙う）
 */
export const ATTEMPT_RULES = [
  { columns: ['who_hash', 'ip_hash'], limit: 5, ms: 15 * MINUTE },
  { columns: ['ip_hash'], limit: 40, ms: ATTEMPT_KEEP_MS },
  { columns: ['who_hash'], limit: 50, ms: ATTEMPT_KEEP_MS },
] as const;
const ago = (now: string, ms: number) => new Date(Date.parse(now) - ms).toISOString();
const later = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString();

export function createD1PasswordAttemptStore(db: D1Database): PasswordAttemptStore {
  const where = (rule: typeof ATTEMPT_RULES[number]) => `${rule.columns.map((column) => `${column} = ? AND `).join('')}created_at > ?`;
  const values = (rule: typeof ATTEMPT_RULES[number], attempt: PasswordAttempt) =>
    [...rule.columns.map((column) => attempt[column]), ago(attempt.created_at, rule.ms)];
  return {
    async reserve(attempt) {
      // 先に古い記録を消す（上限で断るときも消える。消せなかったときは 1 回と数えない）。
      await db.prepare('DELETE FROM password_attempts WHERE created_at <= ?').bind(ago(attempt.created_at, ATTEMPT_KEEP_MS)).run();
      // 数えることと足すことを 1 つの文で行う（同時に何本送っても、上限を超えて試せない）。
      const added = await db.prepare(`INSERT INTO password_attempts (who_hash, ip_hash, created_at) SELECT ?, ?, ? WHERE ${
        ATTEMPT_RULES.map((rule) => `(SELECT COUNT(*) FROM password_attempts WHERE ${where(rule)}) < ${rule.limit}`).join(' AND ')} RETURNING id`)
        .bind(attempt.who_hash, attempt.ip_hash, attempt.created_at, ...ATTEMPT_RULES.flatMap((rule) => values(rule, attempt))).first<{ id: number }>();
      if (added) return { id: added.id };
      // 上限の数だけ前の記録が時間から外れると、また 1 回試せる。
      const waits: string[] = [];
      for (const rule of ATTEMPT_RULES) {
        const row = await db.prepare(`SELECT created_at FROM password_attempts WHERE ${where(rule)} ORDER BY created_at DESC LIMIT 1 OFFSET ${rule.limit - 1}`)
          .bind(...values(rule, attempt)).first<{ created_at: string }>();
        if (row) waits.push(later(row.created_at, rule.ms));
      }
      return { retryAt: waits.sort().at(-1) ?? attempt.created_at };
    },
    async clear(attempt, id) {
      await db.prepare('DELETE FROM password_attempts WHERE who_hash = ? AND ip_hash = ? AND id <= ?')
        .bind(attempt.who_hash, attempt.ip_hash, id).run();
    },
  };
}

export function createMemoryPasswordAttemptStore(): PasswordAttemptStore {
  let rows: (PasswordAttempt & { id: number })[] = [];
  let last = 0;
  return {
    // 数えてから足すまで await をはさまない（D1 版の 1 文と同じ）。
    async reserve(attempt) {
      rows = rows.filter((row) => row.created_at > ago(attempt.created_at, ATTEMPT_KEEP_MS));
      const waits = ATTEMPT_RULES.flatMap((rule) => {
        const times = rows.filter((row) => rule.columns.every((column) => row[column] === attempt[column]) && row.created_at > ago(attempt.created_at, rule.ms))
          .map((row) => row.created_at).sort().reverse();
        return times.length >= rule.limit ? [later(times[rule.limit - 1]!, rule.ms)] : [];
      });
      if (waits.length) return { retryAt: waits.sort().at(-1)! };
      rows.push({ ...attempt, id: ++last });
      return { id: last };
    },
    async clear(attempt, id) {
      rows = rows.filter((row) => row.who_hash !== attempt.who_hash || row.ip_hash !== attempt.ip_hash || row.id > id);
    },
  };
}
