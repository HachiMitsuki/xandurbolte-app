import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/server/app';
import { createD1Stores } from '../src/server/stores/d1';
import { sqliteStores } from './today-sqlite';

describe('LINE notifications D1 SQL', () => {
  let fixture: ReturnType<typeof sqliteStores>;
  const now = '2026-11-21T00:00:00.000Z';
  const hourLater = '2026-11-21T01:00:00.000Z';
  beforeEach(() => {
    // The shared fixture applies every migration, including 0007.
    fixture = sqliteStores();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { fixture.close(); vi.restoreAllMocks(); });

  it('enforces the primary key, kinds, statuses, non-null fields and created_at index, with no text column', async () => {
    const store = fixture.stores.lineNotifications;
    expect(await store.reserve('event_0001', 'handoff', now)).toBe('reserved');
    expect(await store.reserve('event_0001', 'held', now)).toBe('duplicate');
    expect(() => fixture.sqlite.prepare('INSERT INTO line_notifications VALUES (?, ?, ?, ?)')
      .run('event_0001', 'held', 'sent', now)).toThrow('UNIQUE');
    for (const [column, value] of [['kind', 'other'], ['status', 'other']] as const) {
      expect(() => fixture.sqlite.prepare(`UPDATE line_notifications SET ${column} = ?`).run(value)).toThrow('CHECK');
    }
    for (const column of ['kind', 'status', 'created_at']) {
      expect(() => fixture.sqlite.prepare(`UPDATE line_notifications SET ${column} = NULL`).run()).toThrow('NOT NULL');
    }
    expect(fixture.sqlite.prepare('PRAGMA table_info(line_notifications)').all().map((row) => row.name))
      .toEqual(['event_key', 'kind', 'status', 'created_at']);
    expect(fixture.sqlite.prepare('PRAGMA index_info(idx_line_notifications_created_at)').all().map((row) => row.name)).toEqual(['created_at']);
    await store.finish('event_0001', 'sent');
    await store.finish('event_0001', 'failed');
    expect(await createD1Stores(fixture.db).lineNotifications.find('event_0001')).toEqual({
      event_key: 'event_0001', kind: 'handoff', status: 'sent', created_at: now,
    });
  });

  it('atomically shares twenty slots and one notice between store instances', async () => {
    const stores = [fixture.stores.lineNotifications, createD1Stores(fixture.db).lineNotifications];
    const duplicate = await Promise.all(stores.map((store) => store.reserve('event_same', 'handoff', now)));
    expect(duplicate.sort()).toEqual(['duplicate', 'reserved']);
    const results = await Promise.all(Array.from({ length: 24 }, (_, i) => stores[i % 2]!.reserve(`event_${i}`, 'held', now)));
    expect(results.filter((status) => status === 'reserved')).toHaveLength(19);
    expect(results.filter((status) => status === 'skipped_limit')).toHaveLength(5);
    const notices = await Promise.all(stores.map((store, i) => store.reserveLimitNotice(`limit_${i}`, now)));
    expect(notices.sort()).toEqual([false, true]);
    const notice = fixture.sqlite.prepare("SELECT * FROM line_notifications WHERE kind = 'limit_notice'").get()!;
    await stores[0]!.finish(notice.event_key as string, 'failed');
    expect(await stores[1]!.reserveLimitNotice('limit_again', now)).toBe(false);
    expect(await stores[1]!.reserveLimitNotice('limit_newhour', hourLater)).toBe(true);
  });

  it('counts only reserved/sent handoff/held in the preceding sixty minutes', async () => {
    const store = fixture.stores.lineNotifications;
    for (let i = 0; i < 20; i++) {
      await store.reserve(`event_${i}`, i % 2 ? 'handoff' : 'held', now);
      if (i % 2) await store.finish(`event_${i}`, 'sent');
    }
    expect(await store.reserve('event_limited', 'held', now)).toBe('skipped_limit');
    await store.reserveLimitNotice('limit_notice', now);
    await store.finish('limit_notice', 'sent');
    await store.finish('event_0', 'failed');
    expect(await store.reserve('event_after_failure', 'held', now)).toBe('reserved');
    expect(await store.reserve('event_still_limited', 'held', '2026-11-21T00:59:59.999Z')).toBe('skipped_limit');
    expect(await store.reserve('event_newhour', 'held', hourLater)).toBe('reserved');
    expect(await store.reserve('event_limited', 'held', hourLater)).toBe('duplicate');
  });

  it('runs the API against D1 SQL with one push per event and a single limit notice', async () => {
    const env = { LINE_NOTIFY_SHARED_SECRET: crypto.randomUUID(), LINE_DAI_CHANNEL_ACCESS_TOKEN: crypto.randomUUID(),
      LINE_NOTIFY_TO_USER_ID: `U${crypto.randomUUID().replaceAll('-', '')}` };
    const fetchLine = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
    const app = createApp({ stores: fixture.stores, now: () => new Date(now), fetch: fetchLine });
    const request = (index: number) => app.request('https://xandurbolte.example/api/notify/line', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.LINE_NOTIFY_SHARED_SECRET}` },
      body: JSON.stringify({ event_key: `event_${String(index).padStart(4, '0')}`, kind: 'held', text: ' private D1 notification ' }),
    }, env);
    fetchLine.mockResolvedValueOnce(new Response(null, { status: 500 }));
    const failed = await request(0);
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ status: 'failed', line_status: 500 });
    expect(await fixture.stores.lineNotifications.find('event_0000')).toMatchObject({ status: 'failed' });
    expect((await request(0)).status).toBe(200);
    expect(fetchLine).toHaveBeenCalledTimes(1);
    const responses = await Promise.all(Array.from({ length: 22 }, (_, i) => request(i + 1)));
    expect(responses.filter((response) => response.status === 204)).toHaveLength(20);
    expect(responses.filter((response) => response.status === 429)).toHaveLength(2);
    expect(fetchLine).toHaveBeenCalledTimes(22);
    const rows = fixture.sqlite.prepare('SELECT * FROM line_notifications').all();
    expect(rows).toHaveLength(24);
    expect(rows.filter((row) => row.kind === 'limit_notice' && row.status === 'sent')).toHaveLength(1);
    expect(rows.filter((row) => row.status === 'skipped_limit')).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toContain('private D1 notification');
    expect(JSON.stringify(fixture.queries)).not.toContain('private D1 notification');
  });
});
