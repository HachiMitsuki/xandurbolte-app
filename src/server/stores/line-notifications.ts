import type { D1Database } from '@cloudflare/workers-types';
import type { LineNotificationRecord, LineNotificationStore } from './types';

const hourlyLimit = 20;
const since = (now: string) => new Date(Date.parse(now) - 60 * 60 * 1000).toISOString();

export function createMemoryLineNotificationStore(): LineNotificationStore {
  const rows = new Map<string, LineNotificationRecord>();
  const recent = (now: string) => [...rows.values()].filter((row) => row.created_at > since(now) && row.created_at <= now);
  return {
    async find(eventKey) { const row = rows.get(eventKey); return row ? { ...row } : null; },
    async reserve(eventKey, kind, now) {
      // No await between the check and insertion, so concurrent callers cannot share a slot.
      if (rows.has(eventKey)) return 'duplicate';
      const count = recent(now).filter((row) => (row.kind === 'handoff' || row.kind === 'held')
        && (row.status === 'reserved' || row.status === 'sent')).length;
      const status = count >= hourlyLimit ? 'skipped_limit' : 'reserved';
      rows.set(eventKey, { event_key: eventKey, kind, status, created_at: now });
      return status;
    },
    async reserveLimitNotice(eventKey, now) {
      if (rows.has(eventKey) || recent(now).some((row) => row.kind === 'limit_notice')) return false;
      rows.set(eventKey, { event_key: eventKey, kind: 'limit_notice', status: 'reserved', created_at: now });
      return true;
    },
    async finish(eventKey, status) {
      const row = rows.get(eventKey);
      if (row?.status === 'reserved') row.status = status;
    },
  };
}

export function createD1LineNotificationStore(db: D1Database): LineNotificationStore {
  return {
    find: (eventKey) => db.prepare('SELECT event_key, kind, status, created_at FROM line_notifications WHERE event_key = ?')
      .bind(eventKey).first<LineNotificationRecord>(),
    async reserve(eventKey, kind, now) {
      // The count and insertion are one write statement, also across Worker instances.
      const row = await db.prepare(`INSERT INTO line_notifications (event_key, kind, status, created_at)
        VALUES (?, ?, CASE WHEN (SELECT count(*) FROM line_notifications
          WHERE created_at > ? AND created_at <= ? AND kind IN ('handoff', 'held')
          AND status IN ('reserved', 'sent')) >= ? THEN 'skipped_limit' ELSE 'reserved' END, ?)
        ON CONFLICT(event_key) DO NOTHING RETURNING status`)
        .bind(eventKey, kind, since(now), now, hourlyLimit, now).first<{ status: 'reserved' | 'skipped_limit' }>();
      return row?.status ?? 'duplicate';
    },
    async reserveLimitNotice(eventKey, now) {
      const row = await db.prepare(`INSERT INTO line_notifications (event_key, kind, status, created_at)
        SELECT ?, 'limit_notice', 'reserved', ? WHERE NOT EXISTS (SELECT 1 FROM line_notifications
          WHERE kind = 'limit_notice' AND created_at > ? AND created_at <= ?)
        ON CONFLICT(event_key) DO NOTHING RETURNING event_key`)
        .bind(eventKey, now, since(now), now).first<{ event_key: string }>();
      return row !== null;
    },
    async finish(eventKey, status) {
      await db.prepare("UPDATE line_notifications SET status = ? WHERE event_key = ? AND status = 'reserved'")
        .bind(status, eventKey).run();
    },
  };
}
