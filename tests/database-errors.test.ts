import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dailyLimitMessage, logUnexpectedError } from '../src/server/database-errors';
import { createApp } from '../src/server/app';
import { createMemoryStores } from '../src/server/stores/memory';
import { createSession } from '../src/server/session';
import type { CreatedApiKey } from '../src/shared/keys';

const readError = "D1_ERROR: Your account has exceeded D1's free tier daily row read limit. Upgrade to a paid plan or wait until tomorrow (midnight UTC) to continue.";
const readMessage = '今日のデータベースの読み取り上限に達しました。日本時間の午前9時ごろに戻ります。';
const writeMessage = '今日のデータベースの書き込み上限に達しました。日本時間の午前9時ごろに戻ります。';

describe('D1日次上限の判別と安全なエラーログ', () => {
  afterEach(() => vi.restoreAllMocks());
  it('大小文字・cause・write/writtenを判別し、無関係なLIMITや循環したcauseは誤判定しない', () => {
    expect(dailyLimitMessage(new Error(readError))).toBe(readMessage);
    expect(dailyLimitMessage(new Error('D1_ERROR: DAILY ROWS WRITTEN LIMIT'))).toBe(writeMessage);
    expect(dailyLimitMessage(new Error('free tier write limit'))).toBe(writeMessage);
    expect(dailyLimitMessage(new Error('outer', { cause: new Error(readError.toUpperCase()) }))).toBe(readMessage);
    expect(dailyLimitMessage(new Error('D1 limit', { cause: new Error('daily rows read') }))).toBe(readMessage);
    expect(dailyLimitMessage({ message: 'outer', cause: { message: 'daily rows written limit' } })).toBe(writeMessage);
    for (const error of [new Error('near "LIMIT": syntax error'), new Error('daily failure'), new Error('rate limit'), null, 'LIMIT']) {
      expect(dailyLimitMessage(error)).toBeNull();
    }
    const cyclic = new Error('failure'); cyclic.cause = cyclic;
    expect(dailyLimitMessage(cyclic)).toBeNull();
  });
  it('nameとメッセージ先頭300字だけを記録し、SQL・本文・鍵・cookie・cause・stackを含めない', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const long = new TypeError('a'.repeat(350), { cause: new Error('cause private data') });
    logUnexpectedError(long);
    expect(log).toHaveBeenLastCalledWith('TypeError', 'a'.repeat(300));
    for (const text of [
      'database failure: INSERT INTO goals (body) VALUES (private-body)',
      'bad value "private-body"', 'bad value \'private-body\'', 'failed body=private-body',
      'failed values: private-body', 'failed key_hash=private-key',
      'failed Authorization: Bearer private-key', 'failed Cookie: private-cookie',
      'failed xbk_private-key', 'failed xbm_private-key', 'failed xb_session=private-cookie',
    ]) {
      log.mockClear(); logUnexpectedError(new Error(text, { cause: new Error('private-cause') }));
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0]).toHaveLength(2);
      const logged = JSON.stringify(log.mock.calls);
      expect(logged).not.toMatch(/private-body|private-key|private-cookie|private-cause|INSERT INTO|stack/);
    }
  });
});

describe('画面APIとMCPの上限応答', () => {
  let stores: ReturnType<typeof createMemoryStores>, app: ReturnType<typeof createApp>, cookie: string, key: CreatedApiKey;
  const origin = 'https://xandurbolte.example', now = new Date('2026-11-06T00:00:00.000Z');
  beforeEach(async () => {
    stores = createMemoryStores(); app = createApp({ stores, now: () => now });
    await stores.users.create({ id: 'owner', email: 'owner@example.com', password_hash: '', password_salt: '', password_iterations: 100000, created_at: now.toISOString() });
    cookie = `xb_session=${await createSession(stores.sessions, 'owner', now)}`;
    const response = await app.request(`${origin}/api/keys`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: '試験' }) });
    expect(response.status).toBe(201); key = await response.json();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());
  it.each([
    [new Error(readError), readMessage],
    [new Error('D1_ERROR: daily rows written limit'), writeMessage],
    [new Error('outer', { cause: new Error(readError) }), readMessage],
    [new Error('outer', { cause: new Error('D1_ERROR: free tier write limit') }), writeMessage],
    [new Error('near "LIMIT": syntax error'), null],
    [new Error('unrelated database failure'), null],
  ] as const)('偽ストアの %s を各入口で変換する', async (error, limitMessage) => {
    vi.spyOn(stores.goals, 'listVisible').mockRejectedValue(error);
    vi.spyOn(stores.machines, 'listActive').mockRejectedValue(error);
    for (const [path, fallback] of [
      ['goals', '処理に失敗しました。しばらくしてからもう一度お試しください。'],
      ['machines', '処理に失敗しました。もう一度お試しください。'],
    ]) {
      const response = await app.request(`${origin}/api/${path}`, { headers: { Cookie: cookie } });
      expect(response.status).toBe(limitMessage ? 503 : 500);
      expect(await response.json()).toEqual({ error: limitMessage ?? fallback });
    }
    const response = await app.request(`${origin}/mcp`, { method: 'POST', headers: {
      Authorization: `Bearer ${key.secret}`, 'Content-Type': 'application/json',
    }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_machines', arguments: {} } }) });
    expect(response.status).toBe(200);
    const data = await response.json();
    expect(data.error).toBeUndefined();
    expect(data.result.isError).toBe(true);
    expect(JSON.parse(data.result.content[0].text)).toEqual({ error: limitMessage ?? '道具の処理に失敗しました。しばらくしてからもう一度お試しください。' });
    expect(console.error).toHaveBeenCalledTimes(3);
    for (const args of vi.mocked(console.error).mock.calls) {
      expect(args).toHaveLength(2);
      expect(args[0]).toBe('Error');
      expect(typeof args[1]).toBe('string');
      expect(args[1].length).toBeLessThanOrEqual(300);
    }
  });
});
