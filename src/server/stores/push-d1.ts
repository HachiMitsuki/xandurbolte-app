import type { D1Database } from '@cloudflare/workers-types';
import { pushSendingLeaseSeconds, type PushDeliveryStatus, type PushDevice, type PushInboxEvent } from '../../shared/push';
import { reminderNo, reminderWindowMinutes } from '../push-schedule';
import { vouchWaitMinutes } from '../../shared/claude-requests';
import { acceptsVouch, addMinutes, requestVisibility } from './claude-d1';
import type { PushClaim, PushStore } from './types';

const deviceFields = 'id, platform, created_at, updated_at, last_sent_at, disabled_at, disabled_reason';
const eventFields = `e.seq, e.request_id, e.goal_id, g.title AS goal_title, g.team_id, m.name AS machine_name,
  e.kind, e.summary, e.created_at, r.status AS request_status`;
const details = `LEFT JOIN goals g ON g.id = e.goal_id LEFT JOIN machines m ON m.id = e.machine_id
  LEFT JOIN claude_requests r ON r.id = e.request_id AND r.user_id = e.user_id`;
const registered = `EXISTS (SELECT 1 FROM push_devices d WHERE d.user_id = e.user_id
  AND d.disabled_at IS NULL AND d.created_at <= e.created_at)`;
const placeholders = (ids: number[]) => ids.map(() => '?').join(',');

export function createD1PushStore(db: D1Database): PushStore {
  return {
    async registerDevice(userId, platform, token, now) {
      // 持ち主が変わったときは前の人の送信履歴を引き継がない。登録し直した場合も以前の送信結果で止まらないよう ID を変える。
      const keep = 'push_devices.user_id = excluded.user_id AND push_devices.disabled_at IS NULL';
      return db.prepare(`INSERT INTO push_devices (id, user_id, platform, token, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(token) DO UPDATE SET
        id = CASE WHEN ${keep} THEN id ELSE excluded.id END,
        created_at = CASE WHEN ${keep} THEN created_at ELSE excluded.created_at END,
        last_sent_at = CASE WHEN ${keep} THEN last_sent_at END,
        user_id = excluded.user_id, updated_at = excluded.updated_at, disabled_at = NULL, disabled_reason = NULL
        WHERE push_devices.user_id = excluded.user_id OR push_devices.disabled_at IS NOT NULL
        RETURNING ${deviceFields}`).bind(crypto.randomUUID(), userId, platform, token, now, now).first<PushDevice>();
    },
    async removeDevice(userId, token, now) {
      await db.prepare(`UPDATE push_devices SET disabled_at = ?, disabled_reason = 'removed', updated_at = ?
        WHERE user_id = ? AND token = ? AND disabled_at IS NULL`).bind(now, now, userId, token).run();
    },
    async listDevices(userId) {
      return (await db.prepare(`SELECT ${deviceFields} FROM push_devices WHERE user_id = ? ORDER BY created_at DESC, id DESC`)
        .bind(userId).all<PushDevice>()).results;
    },
    async destinations(userId, createdBy) {
      return (await db.prepare(`SELECT id, token FROM push_devices WHERE user_id = ? AND disabled_at IS NULL
        AND (? IS NULL OR created_at <= ?)`).bind(userId, createdBy ?? null, createdBy ?? null).all<{ id: string; token: string }>()).results;
    },
    async sweepEvents(now) {
      // 同じ batch の中では途中で新しい知らせが入らない。端末のない人の分も含めて末尾まで進める。
      const results = await db.batch([
        db.prepare(`INSERT INTO push_outbox (user_id, event_seq, purpose, status, next_attempt_at, created_at)
          SELECT e.user_id, e.seq, 'event', 'pending',
            CASE WHEN e.kind = 'signing' AND ${acceptsVouch} THEN ? ELSE ? END, ?
          FROM request_events e ${details}
          WHERE e.seq > (SELECT CAST(value AS INTEGER) FROM push_state WHERE key = 'event_cursor')
          AND e.seen_at IS NULL AND ${registered} ON CONFLICT(event_seq, purpose, reminder_no) DO NOTHING`).bind(addMinutes(now, vouchWaitMinutes), now, now),
        db.prepare(`UPDATE push_state SET value = (SELECT COALESCE(MAX(seq), 0) FROM request_events)
          WHERE key = 'event_cursor' AND CAST(value AS INTEGER) < (SELECT MAX(seq) FROM request_events)`),
      ]);
      return results[0]!.meta.changes;
    },
    async scheduleReminders(now) {
      const rows = (await db.prepare(`SELECT e.seq, e.user_id, e.created_at, e.seen_at,
        (SELECT MAX(reminder_no) FROM push_outbox WHERE event_seq = e.seq AND purpose = 'reminder') AS last_no
        FROM request_events e
        JOIN claude_requests r ON r.id = e.request_id AND r.user_id = e.user_id
        WHERE e.kind = 'waiting' AND r.status = 'waiting' AND e.created_at >= ? AND ${registered}
        AND NOT EXISTS (SELECT 1 FROM request_events newer WHERE newer.request_id = e.request_id AND newer.seq > e.seq AND newer.kind = 'waiting')`)
        .bind(addMinutes(now, -reminderWindowMinutes))
        .all<{ seq: number; user_id: string; created_at: string; seen_at: string | null; last_no: number | null }>()).results;
      const due = rows.flatMap((row) => {
        const no = reminderNo(row.created_at, row.seen_at, now);
        return no === null || no === row.last_no ? [] : [[row.user_id, row.seq, no]];
      });
      if (!due.length) return 0;
      return (await db.prepare(`INSERT INTO push_outbox (user_id, event_seq, purpose, reminder_no, status, next_attempt_at, created_at)
        SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), 'reminder', json_extract(value, '$[2]'), 'pending', ?, ?
        FROM json_each(?) WHERE true ON CONFLICT(event_seq, purpose, reminder_no) DO NOTHING`)
        .bind(now, now, JSON.stringify(due)).run()).meta.changes;
    },
    async claimDue(now, limit) {
      const rows = (await db.prepare(`UPDATE push_outbox SET status = 'sending', attempts = attempts + 1, lease_until = ?
        WHERE id IN (SELECT id FROM push_outbox WHERE (status = 'pending' AND next_attempt_at <= ?)
          OR (status = 'sending' AND lease_until < ?) ORDER BY next_attempt_at, id LIMIT ?)
        RETURNING id, user_id`).bind(addMinutes(now, pushSendingLeaseSeconds / 60), now, now, limit)
        .all<{ id: number; user_id: string }>()).results;
      // 送る直前にも、グループを抜けた人や消したゴールの知らせを除く。
      const claims: PushClaim[] = [];
      for (const userId of new Set(rows.map((row) => row.user_id))) {
        const ids = rows.filter((row) => row.user_id === userId).map((row) => row.id);
        const from = `FROM push_outbox o JOIN request_events e ON e.seq = o.event_seq AND e.user_id = o.user_id`;
        const filter = 'o.id IN (SELECT value FROM json_each(?)) AND o.user_id = ?';
        const visibility = requestVisibility(`SELECT DISTINCT e.goal_id ${from} WHERE ${filter}`, false);
        const values = [JSON.stringify(ids), userId];
        const picked = await db.prepare(`${visibility} SELECT ${eventFields}, o.id, o.user_id, o.purpose, o.reminder_no,
          o.attempts, o.created_at AS queued_at, e.seen_at, EXISTS (SELECT 1 FROM allowed WHERE id = e.goal_id)
          AND (o.purpose = 'event' OR NOT EXISTS (SELECT 1 FROM request_events newer WHERE newer.request_id = e.request_id
            AND newer.seq > e.seq AND newer.kind = 'waiting')) AS visible
          ${from} ${details} WHERE ${filter}`).bind(...values, userId, userId, userId, ...values)
          .all<Omit<PushClaim, 'visible'> & { visible: number }>();
        claims.push(...picked.results.map((row) => ({ ...row, visible: row.visible === 1 })));
      }
      return claims;
    },
    async finishDelivery(id, result) {
      // 取り直されたあとに前の送り手が戻っても、結果を上書きしない。終了した行の next_attempt_at は終了時刻。
      await db.prepare(`UPDATE push_outbox SET status = ?, next_attempt_at = ?, lease_until = NULL, last_error = ?, sent_at = ?
        WHERE id = ? AND status = 'sending' AND attempts = ?`).bind(result.status, result.nextAttemptAt ?? result.now,
        result.error ?? null, result.status === 'sent' ? result.now : null, id, result.attempts).run();
    },
    async touchDevice(id, now) {
      await db.prepare('UPDATE push_devices SET last_sent_at = ? WHERE id = ? AND disabled_at IS NULL').bind(now, id).run();
    },
    async disableDevice(id, reason, now) {
      await db.prepare('UPDATE push_devices SET disabled_at = ?, disabled_reason = ?, updated_at = ? WHERE id = ? AND disabled_at IS NULL')
        .bind(now, reason, now, id).run();
    },
    async markSeen(userId, { seqs = [], requestId }, now) {
      if (!seqs.length && !requestId) return 0;
      return (await db.prepare(`UPDATE request_events SET seen_at = ? WHERE user_id = ? AND seen_at IS NULL
        AND (request_id = ? OR seq IN (${placeholders(seqs) || 'NULL'}))`).bind(now, userId, requestId ?? null, ...seqs).run()).meta.changes;
    },
    async listUnseen(userId, limit) {
      const visibility = requestVisibility('SELECT DISTINCT goal_id FROM request_events WHERE user_id = ? AND seen_at IS NULL', false);
      const events = (await db.prepare(`${visibility} SELECT ${eventFields} FROM request_events e JOIN allowed ON allowed.id = e.goal_id
        ${details} WHERE e.user_id = ? AND e.seen_at IS NULL ORDER BY e.seq DESC LIMIT ?`)
        .bind(userId, userId, userId, userId, userId, limit + 1).all<PushInboxEvent>()).results;
      return { events: events.slice(0, limit), more: events.length > limit };
    },
    async tickLease(now, seconds) {
      return (await db.prepare("UPDATE push_state SET value = ? WHERE key = 'tick_until' AND value < ?")
        .bind(addMinutes(now, seconds / 60), now).run()).meta.changes === 1;
    },
    async status(userId, now) {
      const counts = await db.prepare(`SELECT count(*) FILTER (WHERE status = 'failed' AND next_attempt_at >= ?) AS failed_24h,
        count(*) FILTER (WHERE status IN ('pending','sending')) AS pending FROM push_outbox
        WHERE user_id = ? AND status IN ('pending','sending','failed')`).bind(addMinutes(now, -1440), userId)
        .first<{ failed_24h: number; pending: number }>();
      return { devices: await this.listDevices(userId), ...counts! };
    },
    async usersWithDevices() {
      return (await db.prepare('SELECT DISTINCT user_id FROM push_devices WHERE disabled_at IS NULL').all<{ user_id: string }>()).results.map((d) => d.user_id);
    },
    async eventPushStatus(userId, seqs) {
      if (!seqs.length) return new Map();
      const rows = await db.prepare(`SELECT event_seq, status FROM push_outbox WHERE user_id = ? AND purpose = 'event'
        AND event_seq IN (${placeholders(seqs)})`).bind(userId, ...seqs).all<{ event_seq: number; status: PushDeliveryStatus }>();
      return new Map(rows.results.map((row) => [row.event_seq, row.status]));
    },
  };
}
