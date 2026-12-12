import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type Bindings } from '../src/server/app';
import { createMemoryStores } from '../src/server/stores/memory';
import type { Stores } from '../src/server/stores/types';

const origin = 'https://xandurbolte.example';
const notice = '（DAI の通知が 1 時間に 20 通を超えたので、ここから 1 時間は LINE に送りません。Discord の「公式line」を見てください）';
const event = (index = 1) => ({ event_key: `event_${String(index).padStart(4, '0')}`, kind: 'handoff', text: ' private-notification-text ' });

describe('LINE notification endpoint (memory)', () => {
  let stores: Stores, app: ReturnType<typeof createApp>, env: Partial<Bindings>, now: Date;
  const fetchLine = vi.fn<typeof fetch>();
  function request(body: unknown = event(), headers: Record<string, string> = {}, bindings = env) {
    return app.request(`${origin}/api/notify/line`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.LINE_NOTIFY_SHARED_SECRET}`, ...headers },
      body: JSON.stringify(body),
    }, bindings);
  }
  beforeEach(() => {
    stores = createMemoryStores();
    now = new Date('2026-11-21T00:00:00.000Z');
    env = { LINE_NOTIFY_SHARED_SECRET: crypto.randomUUID(), LINE_DAI_CHANNEL_ACCESS_TOKEN: crypto.randomUUID(),
      LINE_NOTIFY_TO_USER_ID: `U${crypto.randomUUID().replaceAll('-', '')}` };
    fetchLine.mockReset().mockImplementation(async () => new Response(null, { status: 200 }));
    app = createApp({ stores, now: () => now, fetch: fetchLine });
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'debug').mockImplementation(() => {});
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('requires each setting, including nonempty values, before authentication or sending', async () => {
    for (const key of ['LINE_NOTIFY_SHARED_SECRET', 'LINE_DAI_CHANNEL_ACCESS_TOKEN', 'LINE_NOTIFY_TO_USER_ID'] as const) {
      for (const value of [undefined, '', '  ']) {
        const response = await request(event(), { Authorization: '' }, { ...env, [key]: value });
        expect(response.status).toBe(503);
        expect(await response.json()).toHaveProperty('error');
      }
    }
    expect(fetchLine).not.toHaveBeenCalled();
    expect(await stores.lineNotifications.find(event().event_key)).toBeNull();
  });

  it('rejects missing, malformed and wrong Bearer values', async () => {
    const missing = await app.request(`${origin}/api/notify/line`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(event()),
    }, env);
    expect(missing.status).toBe(401);
    for (const authorization of ['', 'Basic abc', 'Bearer', 'Bearer  wrong', `Bearer ${env.LINE_NOTIFY_SHARED_SECRET} extra`,
      `Bearer ${crypto.randomUUID()}`, `Bearer ${env.LINE_NOTIFY_SHARED_SECRET}suffix`]) {
      expect((await request(event(), { Authorization: authorization })).status).toBe(401);
    }
    expect(fetchLine).not.toHaveBeenCalled();
  });

  it('validates JSON, field types, kinds, key syntax and trimmed text length', async () => {
    for (const body of [null, [], {}, { ...event(), kind: 'limit_notice' }, { ...event(), kind: 'other' },
      { ...event(), text: '' }, { ...event(), text: ' \n\t ' }, { ...event(), text: 'a'.repeat(4501) },
      { ...event(), text: 12 }, ...['short', 'a'.repeat(65), 'invalid/key', 'event_0001\n', 'event 0001', '日本語のキーです'].map((event_key) => ({ ...event(), event_key })),
      { ...event(), event_key: 12345678 }]) {
      const response = await request(body);
      expect(response.status).toBe(400);
      expect(await response.json()).toHaveProperty('error');
    }
    expect((await app.request(`${origin}/api/notify/line`, { method: 'POST', headers: {
      'Content-Type': 'application/json', Authorization: `Bearer ${env.LINE_NOTIFY_SHARED_SECRET}`,
    }, body: '{' }, env)).status).toBe(400);
    expect(fetchLine).not.toHaveBeenCalled();
  });

  it('sends exactly once without a session or Origin, trims text and ignores extra fields', async () => {
    const response = await request({ ...event(), to: 'ignored-recipient', extra: 'ignored', status: 'sent' });
    expect(response.status).toBe(204);
    expect(await response.text()).toBe('');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(fetchLine).toHaveBeenCalledTimes(1);
    const [url, init] = fetchLine.mock.calls[0]!;
    expect(url).toBe('https://api.line.me/v2/bot/message/push');
    expect(init).toMatchObject({ method: 'POST', redirect: 'manual' });
    const headers = new Headers(init!.headers);
    expect(headers.get('Authorization')).toBe(`Bearer ${env.LINE_DAI_CHANNEL_ACCESS_TOKEN}`);
    expect(headers.get('Content-Type')).toBe('application/json');
    expect(headers.get('X-Line-Retry-Key')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(JSON.parse(init!.body as string)).toEqual({ to: env.LINE_NOTIFY_TO_USER_ID,
      messages: [{ type: 'text', text: event().text.trim() }] });
    expect(await stores.lineNotifications.find(event().event_key)).toEqual({ event_key: event().event_key,
      kind: 'handoff', status: 'sent', created_at: now.toISOString() });
    const duplicate = await request({ ...event(), text: 'different text' });
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual({ status: 'duplicate' });
    expect(fetchLine).toHaveBeenCalledTimes(1);
  });

  it('accepts held, both key boundaries, and 4500 Unicode code points', async () => {
    for (const length of [8, 64]) {
      expect((await request({ event_key: 'A'.repeat(length), kind: 'held', text: ` ${'🌸'.repeat(4500)} ` })).status).toBe(204);
    }
    expect((await request({ ...event(), text: '🌸'.repeat(4501) })).status).toBe(400);
    expect(fetchLine).toHaveBeenCalledTimes(2);
  });

  it('preserves common Content-Type and Origin checks and goal session authentication', async () => {
    expect((await request(event(), { 'Content-Type': 'text/plain' })).status).toBe(415);
    expect((await request(event(), { Origin: 'https://other.example' })).status).toBe(403);
    expect((await app.request(`${origin}/api/goals`)).status).toBe(401);
    expect(fetchLine).not.toHaveBeenCalled();
    expect((await request(event(), { Origin: origin, 'Content-Type': 'application/json; charset=utf-8' })).status).toBe(204);
  });

  it.each([201, 204, 299])('treats LINE %s as success', async (status) => {
    fetchLine.mockResolvedValue(new Response(null, { status }));
    expect((await request()).status).toBe(204);
    expect(fetchLine).toHaveBeenCalledTimes(1);
  });

  it.each([302, 400, 429, 500])('marks LINE %s failed without a retry', async (status) => {
    fetchLine.mockResolvedValue(new Response('private LINE response', { status }));
    const response = await request();
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ status: 'failed', line_status: status });
    expect(await stores.lineNotifications.find(event().event_key)).toMatchObject({ status: 'failed' });
    expect((await request()).status).toBe(200);
    expect(fetchLine).toHaveBeenCalledTimes(1);
  });

  it.each([
    { error: new TypeError('private transport exception'), errorName: 'TypeError' },
    { error: 'private transport exception', errorName: 'unknown' },
  ])('logs $errorName for transport exceptions without retrying', async ({ error, errorName }) => {
    fetchLine.mockRejectedValue(error);
    const response = await request();
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ status: 'failed', line_status: null });
    expect(await stores.lineNotifications.find(event().event_key)).toMatchObject({ status: 'failed' });
    expect(fetchLine).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith({ status: 'failed', line_status: null, error_name: errorName });
  });

  it('aborts at ten seconds even if a fetch implementation never settles', async () => {
    vi.useFakeTimers();
    let started!: () => void;
    const fetching = new Promise<void>((resolve) => { started = resolve; });
    fetchLine.mockImplementation(() => { started(); return new Promise<Response>(() => {}); });
    const pending = request();
    await fetching;
    const signal = fetchLine.mock.calls[0]![1]!.signal!;
    await vi.advanceTimersByTimeAsync(9999);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const response = await pending;
    expect(signal.aborted).toBe(true);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ status: 'failed', line_status: null });
    expect(await stores.lineNotifications.find(event().event_key)).toMatchObject({ status: 'failed' });
    expect(fetchLine).toHaveBeenCalledTimes(1);
  });

  it('reserves before sending and suppresses concurrent copies of the same event', async () => {
    fetchLine.mockImplementation(async () => {
      expect(await stores.lineNotifications.find(event().event_key)).toMatchObject({ status: 'reserved' });
      return new Response(null, { status: 200 });
    });
    const responses = await Promise.all([request(), request()]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 204]);
    expect(fetchLine).toHaveBeenCalledTimes(1);
  });

  it('limits the 21st and 22nd events, sends one notice and saves no text in any row', async () => {
    const reserveNotice = vi.spyOn(stores.lineNotifications, 'reserveLimitNotice');
    for (let i = 1; i <= 20; i++) expect((await request(event(i))).status).toBe(204);
    for (const i of [21, 22]) {
      const response = await request(event(i));
      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({ status: 'limited' });
      expect(fetchLine).toHaveBeenCalledTimes(21);
      expect(await stores.lineNotifications.find(event(i).event_key)).toMatchObject({ status: 'skipped_limit' });
    }
    expect(JSON.parse(fetchLine.mock.calls[20]![1]!.body as string).messages).toEqual([{ type: 'text', text: notice }]);
    const noticeKey = reserveNotice.mock.calls[0]![0];
    expect(noticeKey).toMatch(/^limit_[A-Za-z0-9_-]+$/);
    expect(noticeKey.length).toBeLessThanOrEqual(64);
    expect(await stores.lineNotifications.find(noticeKey)).toMatchObject({ kind: 'limit_notice', status: 'sent' });
    for (const key of [noticeKey, ...Array.from({ length: 22 }, (_, i) => event(i + 1).event_key)]) {
      const row = await stores.lineNotifications.find(key);
      expect(Object.keys(row!).sort()).toEqual(['created_at', 'event_key', 'kind', 'status']);
      expect(JSON.stringify(row)).not.toContain(event().text.trim());
    }
    const duplicate = await request(event(21));
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual({ status: 'duplicate' });
    expect(fetchLine).toHaveBeenCalledTimes(21);
  });

  it('keeps one notice when it fails and many events arrive concurrently', async () => {
    const reserveNotice = vi.spyOn(stores.lineNotifications, 'reserveLimitNotice');
    fetchLine.mockImplementation(async (_url, init) => new Response(null, {
      status: JSON.parse(init!.body as string).messages[0].text === notice ? 500 : 200,
    }));
    const responses = await Promise.all(Array.from({ length: 25 }, (_, i) => request(event(i + 1))));
    expect(responses.filter((response) => response.status === 204)).toHaveLength(20);
    expect(responses.filter((response) => response.status === 429)).toHaveLength(5);
    expect(fetchLine).toHaveBeenCalledTimes(21);
    expect(await stores.lineNotifications.find(reserveNotice.mock.calls[0]![0])).toMatchObject({ kind: 'limit_notice', status: 'failed' });
    expect((await request(event(26))).status).toBe(429);
    expect(fetchLine).toHaveBeenCalledTimes(21);
  });

  it('counts reserved rows, excludes failures, and releases slots after sixty minutes', async () => {
    for (let i = 1; i <= 20; i++) await stores.lineNotifications.reserve(event(i).event_key, 'held', now.toISOString());
    expect((await request(event(21))).status).toBe(429);
    await stores.lineNotifications.finish(event(1).event_key, 'failed');
    expect((await request(event(22))).status).toBe(204);
    now = new Date(now.getTime() + 60 * 60 * 1000 - 1);
    expect((await request(event(23))).status).toBe(429);
    now = new Date(now.getTime() + 1);
    expect((await request(event(24))).status).toBe(204);
  });

  it('logs only kind, status, LINE status and error name, including exceptions and store failures', async () => {
    const privateValues = [event().text.trim(), env.LINE_NOTIFY_TO_USER_ID!, env.LINE_DAI_CHANNEL_ACCESS_TOKEN!, env.LINE_NOTIFY_SHARED_SECRET!];
    await request();
    fetchLine.mockRejectedValue(new Error(privateValues.join(' ')));
    await request(event(2));
    for (let i = 3; i <= 21; i++) await stores.lineNotifications.reserve(event(i).event_key, 'held', now.toISOString());
    await request(event(22));
    vi.spyOn(stores.lineNotifications, 'reserve').mockRejectedValue(new Error(privateValues.join(' ')));
    expect((await request(event(23))).status).toBe(503);
    const calls = [console.info, console.error, console.warn, console.log, console.debug].flatMap((logger) => vi.mocked(logger).mock.calls);
    expect(calls.length).toBeGreaterThan(0);
    for (const value of [...privateValues, 'Authorization', 'Bearer', event().event_key]) expect(JSON.stringify(calls)).not.toContain(value);
    for (const args of calls) {
      expect(args).toHaveLength(1);
      expect(Object.keys(args[0]).every((key) => ['kind', 'status', 'line_status', 'error_name'].includes(key))).toBe(true);
    }
  });
});
